/* TDmap – control room-interface (vanilla JS + Leaflet) */
(() => {
  'use strict';

  const TYPES = {
    camera: { label: "Camera's", one: 'Camera', color: 'var(--t-camera)', icon: '<path d="M4 7h3l2-2h6l2 2h3v12H4z" fill="none" stroke="currentColor" stroke-width="2.2"/><circle cx="12" cy="13" r="3.5" fill="none" stroke="currentColor" stroke-width="2.2"/>' },
    ap: { label: "AP's", one: 'Access point', color: 'var(--t-ap)', icon: '<path d="M5 9a10 10 0 0 1 14 0M8 12.5a5.5 5.5 0 0 1 8 0" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><circle cx="12" cy="17" r="2.2" fill="currentColor"/>' },
    switch: { label: 'Racks & switches', one: 'Switch', color: 'var(--t-switch)', icon: '<rect x="3" y="8" width="18" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M7 12h.01M11 12h.01M15 12h.01" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"/>' },
    shelly: { label: 'Shelly', one: 'Shelly', color: 'var(--t-shelly)', icon: '<path d="M13 3 5 14h6l-1 7 8-11h-6z" fill="currentColor"/>' },
    loxone: { label: 'Loxone', one: 'Loxone', color: 'var(--t-loxone)', icon: '<path d="M4 11 12 4l8 7v9H4z" fill="none" stroke="currentColor" stroke-width="2.2"/><rect x="10" y="14" width="4" height="6" fill="currentColor"/>' },
    modbus: { label: 'Modbus', one: 'Modbus-toestel', color: 'var(--t-modbus)', icon: '<path d="M4 18a8 8 0 1 1 16 0" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M12 18l4-6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>' },
    sma: { label: 'SMA', one: 'SMA-omvormer', color: 'var(--t-sma)', icon: '<circle cx="12" cy="12" r="4" fill="currentColor"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>' },
    overig: { label: 'Overig', one: 'Toestel', color: 'var(--t-overig)', icon: '<circle cx="12" cy="12" r="5" fill="currentColor"/>' },
  };
  const STATUS = { online: 'Online', offline: 'Offline', warning: 'Waarschuwing', unknown: 'Onbekend', ignored: 'Genegeerd' };
  // effectieve status: offline/onbekend maar bewust genegeerd → 'ignored'
  const effSt = (d) => (d?.ignored && d.status !== 'online' ? 'ignored' : d?.status in STATUS ? d.status : 'unknown');
  const FIELDS = [
    ['ip', 'IP-adres'], ['mac', 'MAC'], ['serial', 'Serienummer'], ['merk', 'Merk'], ['model', 'Model'], ['protocol', 'Protocol'],
    ['functie', 'Functie'], ['gebouw', 'Gebouw'], ['locatie', 'Locatie (Excel)'], ['room_code', 'Lokaal op kaart'],
    ['rack', 'Rack'], ['switch_name', 'Switch'], ['switch_port', 'Switchpoort'],
  ];

  // ---------- API ----------
  async function api(method, url, body) {
    const opt = { method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
    if (method !== 'GET') opt.headers['X-TDmap'] = '1';
    if (body instanceof FormData) opt.body = body;
    else if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    const r = await fetch(url, opt);
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && !['/api/me', '/api/login', '/api/login/master'].includes(url)) { location.reload(); throw new Error('Niet aangemeld'); }
    if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { status: r.status });
    return j;
  }

  // ---------- state & helpers ----------
  const state = {
    me: null, floors: [], floor: null, devices: [], markers: new Map(), layers: {},
    visible: new Set(Object.keys(TYPES)), statusFilter: new Set(Object.keys(STATUS)),
    editing: false, selected: null, traffic: { devices: {}, top: [] }, fw: { devices: {} }, showTraffic: true, showClients: true, showLabels: false, showLinks: true, links: [], hiddenNets: new Set(), clientsFor: null, openClient: null, vlanRoles: new Map(), rank: new Map(),
  };
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const svg = (type) => `<svg viewBox="0 0 24 24" aria-hidden="true">${(TYPES[type] || TYPES.overig).icon}</svg>`;
  const tColor = (type) => (TYPES[type] || TYPES.overig).color;
  const badge = (type) => `<span class="tbadge" style="background:${tColor(type)}">${svg(type)}</span>`;
  const stDot = (s) => `<span class="dot st-${esc(s || 'unknown')}"></span>`;
  const isAdmin = () => state.me?.role === 'admin';
  const fmtTime = (t) => (t ? new Date(String(t).includes('T') ? t : t.replace(' ', 'T') + 'Z').toLocaleString('nl-BE') : '-');
  const fmtRate = (bps) => (bps >= 1e9 ? (bps / 1e9).toFixed(2) + ' Gb/s' : bps >= 1e6 ? (bps / 1e6).toFixed(bps >= 1e8 ? 0 : 1) + ' Mb/s' : bps >= 1e3 ? Math.round(bps / 1e3) + ' kb/s' : Math.round(bps || 0) + ' b/s');
  const rateColor = (bps) => (bps >= 50e6 ? 'var(--bad)' : bps >= 10e6 ? 'var(--warn)' : 'var(--ok)');
  function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 3200); }
  function show(id) { for (const x of ['login', 'setup', 'app']) $(x).classList.toggle('hidden', x !== id); }
  function setAppName(n) { document.title = n; document.querySelectorAll('.appName').forEach((e) => { e.textContent = n; }); }
  const floorName = (id) => (state.floors.find((f) => f.id === id) || {}).name || id;

  // ---------- opstart, setup, login ----------
  async function boot() {
    const s = await api('GET', '/api/setup').catch(() => ({}));
    if (s.appName) setAppName(s.appName);
    if (s.needsSetup) return show('setup');
    try { state.me = await api('GET', '/api/me'); } catch { return show('login'); }
    setAppName(state.me.appName || 'TDmap');
    show('app');
    $('accountBtn').textContent = state.me.username;
    if (isAdmin()) { $('editBtn').classList.remove('hidden'); $('settingsBtn').classList.remove('hidden'); }
    else $('unplacedHint').textContent = 'Een beheerder kan deze toestellen op de kaart plaatsen.';
    [state.floors, state.devices] = await Promise.all([api('GET', '/api/floors'), api('GET', '/api/devices')]);
    $('floorTabs').innerHTML = state.floors.map((f) => `<button data-f="${esc(f.id)}">${esc(f.name)}</button>`).join('');
    $('floorTabs').querySelectorAll('button').forEach((b) => { b.onclick = () => showFloor(b.dataset.f); });
    initMap();
    await loadLinks();
    showFloor(state.floors[0].id);
    refreshTraffic();
    setInterval(refreshDevices, 30e3);
    setInterval(refreshTraffic, 5e3);
    refreshFirewall();
    setInterval(refreshFirewall, 10e3);
  }

  $('setupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    if (f.password !== f.password2) { $('setupError').textContent = 'Wachtwoorden komen niet overeen'; return; }
    $('setupError').textContent = 'Controleren…';
    try { await api('POST', '/api/setup', { master: f.master, username: f.username, password: f.password }); location.reload(); }
    catch (err) { $('setupError').textContent = err.message; }
  });
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try { await api('POST', '/api/login', { username: f.get('username'), password: f.get('password') }); location.reload(); }
    catch (err) { $('loginError').textContent = err.message; }
  });
  $('showMaster').onclick = () => { $('loginForm').classList.add('hidden'); $('masterForm').classList.remove('hidden'); };
  $('showLogin').onclick = () => { $('masterForm').classList.add('hidden'); $('loginForm').classList.remove('hidden'); };
  $('masterForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('masterError').textContent = 'Controleren…';
    try { await api('POST', '/api/login/master', { password: new FormData(e.target).get('password') }); location.reload(); }
    catch (err) { $('masterError').textContent = err.message; }
  });
  $('logoutBtn').onclick = async () => { await api('POST', '/api/logout'); location.reload(); };

  function startLive(d) {
    stopLive();
    state.liveCam = d.id;
    $('snapWrap').innerHTML = `<div class="live"><img id="liveImg" alt="Livebeeld van ${esc(d.name)}"><span class="livebadge">LIVE</span>
      <div class="liveinfo muted small" id="liveInfo">Verbinden…</div><button class="ghost small" id="liveFull" title="Volledig scherm">⛶</button></div>
      <p class="muted small">Livebeeld stopt vanzelf na 15 minuten of als je het paneel sluit. Elke opvraging wordt gelogd.</p>`;
    $('aLive').textContent = 'Stop livebeeld';
    const img = $('liveImg');
    img.onload = () => { if ($('liveInfo')) $('liveInfo').textContent = ''; };
    img.onerror = async () => {
      if (state.liveCam !== d.id) return;
      // foutmelding van de server ophalen
      let msg = 'Geen livebeeld beschikbaar';
      try { const r = await fetch(`/api/devices/${d.id}/live?probe=1`, { credentials: 'same-origin', signal: AbortSignal.timeout(4000) }); if (!r.ok) msg = (await r.json()).error || msg; } catch { /* stil */ }
      stopLive(); $('snapWrap').innerHTML = `<p class="error small">${esc(msg)}</p>`; if ($('aLive')) $('aLive').textContent = 'Livebeeld';
    };
    img.src = `/api/devices/${d.id}/live?fps=4&t=${Date.now()}`;
    $('liveFull').onclick = () => img.requestFullscreen?.();
  }

  async function refreshDevices() {
    if (state.editing || document.hidden) return;
    try {
      state.devices = await api('GET', '/api/devices');
      await loadLinks();
      renderAll();
      const d = state.devices.find((x) => x.id === state.selected);
      if (d && !$('detail').classList.contains('hidden') && !$('detailBody').querySelector('form') && state.liveCam !== d.id) showDevice(d, true);
    } catch { /* stil */ }
  }

  async function refreshTraffic() {
    if (document.hidden) return;
    try { state.traffic = await api('GET', '/api/traffic'); } catch { return; }
    const t = state.traffic;
    $('kpiNet').textContent = t.updated ? fmtRate(t.total_bps) : '–';
    $('kpiNet').style.color = t.updated ? rateColor(t.total_bps / 10) : '';
    const totalClients = t.clients_total || state.devices.reduce((a, d) => a + (Number(d.metrics?.clients) || 0), 0);
    $('kpiClients').textContent = totalClients || '–';
    renderHeat();
    for (const [id, m] of state.markers) {
      const d = state.devices.find((x) => x.id === id);
      if (d && inRackOnMap(d)) { const r = state.rackOf.get(d.id); m.setIcon(rackIcon(r)); m.setTooltipContent(rackTip(r)); }
      else if (d && ['ap', 'switch'].includes(d.type)) m.setIcon(markerIcon(d));
    }
    const sel = state.devices.find((x) => x.id === state.selected);
    if (sel && ['ap', 'switch'].includes(sel.type) && $('liveWrap')) $('liveWrap').innerHTML = liveBlock(sel);
  }

  async function refreshFirewall() {
    if (document.hidden) return;
    try { state.fw = await api('GET', '/api/firewall'); } catch { return; }
    const f = state.fw;
    $('kpiWanBox').classList.toggle('hidden', !f.wan);
    if (f.wan) $('kpiWan').textContent = `${fmtRate(f.wan.in_bps)} / ${fmtRate(f.wan.out_bps)}`;
  }
  const KIND = { blocked: 'Geblokkeerd', threat: 'Dreiging', malware: 'Malware' };
  const evRow = (e) => `<div class="evt"><span class="k k-${esc(e.kind)}">${KIND[e.kind] || esc(e.kind)}</span><span>${esc(e.client)} → ${esc(e.remote || '')}${e.port ? ':' + esc(e.port) : ''}<span class="sub"> ${esc([e.service, e.rule, e.info].filter(Boolean).join(' · '))}</span></span><span class="sub">${new Date(e.t).toLocaleTimeString('nl-BE')}</span></div>`;
  $('kpiWanBox').onclick = () => {
    const f = state.fw;
    openModal(`<h2>Firewall</h2>
      ${f.wan ? `<div class="bigrate"><span class="v">${fmtRate(f.wan.in_bps)}</span><span class="muted">download, ${fmtRate(f.wan.out_bps)} upload via ${esc(f.wan.interfaces.join(', '))}</span></div>` : ''}
      ${f.cpu != null ? `<p class="muted">CPU-belasting: ${f.cpu}%</p>` : ''}
      ${f.interfaces?.length ? `<h2 class="sub">Interfaces</h2><table class="mini"><tr><th>Naam</th><th>Status</th><th class="num">In</th><th class="num">Uit</th></tr>${f.interfaces.map((i) => `<tr><td>${esc(i.name)}${i.alias ? `<span class="sub"> ${esc(i.alias)}</span>` : ''}</td><td>${i.up ? 'up' : 'down'}</td><td class="num">${i.in_bps == null ? '–' : fmtRate(i.in_bps)}</td><td class="num">${i.out_bps == null ? '–' : fmtRate(i.out_bps)}</td></tr>`).join('')}</table>` : ''}
      ${f.syslog ? `<h2 class="sub">Beveiliging, laatste 15 min: ${f.threats} dreigingen, ${f.blocked} geblokkeerd</h2>${(f.recent || []).slice(0, 40).map(evRow).join('') || '<p class="muted">Geen meldingen.</p>'}` : ''}`);
  };

  // ---------- kaart ----------
  let map, overlay, roomLayer, heatLayer, linkLayer;
  let addMode = false;
  const toLL = (x, y) => L.latLng(-y, x);
  const fromLL = (ll) => ({ x: ll.lng, y: -ll.lat });

  function initMap() {
    map = L.map('map', { crs: L.CRS.Simple, minZoom: -4, maxZoom: 1.5, zoomSnap: 0.25, zoomDelta: 0.5, attributionControl: false, zoomControl: false });
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    for (const t of Object.keys(TYPES)) state.layers[t] = L.layerGroup().addTo(map);
    roomLayer = L.layerGroup().addTo(map);
    heatLayer = L.layerGroup().addTo(map);
    map.createPane('links').style.zIndex = 450;
    linkLayer = L.layerGroup().addTo(map);
    map.on('click', (e) => { if (state.editing && addMode) return addAt(fromLL(e.latlng)); closeDetail(); });
    const el = map.getContainer();
    el.addEventListener('dragover', (e) => { if (state.editing) e.preventDefault(); });
    el.addEventListener('drop', async (e) => {
      e.preventDefault();
      const data = e.dataTransfer.getData('text/plain');
      if (!state.editing) return;
      if (data.startsWith('rack:')) return moveRack(data.slice(5), fromLL(map.mouseEventToLatLng(e)));
      const id = Number(data);
      if (id) await moveDevice(id, fromLL(map.mouseEventToLatLng(e)));
    });
  }

  function showFloor(id) {
    state.floor = state.floors.find((f) => f.id === id);
    $('floorTabs').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.f === id));
    const f = state.floor, b = L.latLngBounds(toLL(0, f.height), toLL(f.width, 0));
    if (overlay) overlay.remove();
    overlay = L.imageOverlay(f.image, b).addTo(map);
    overlay.bringToBack();
    map.setMaxBounds(b.pad(0.3));
    map.fitBounds(b, { paddingTopLeft: [290, 80], paddingBottomRight: [20, 20] });
    drawRooms();
    renderAll();
  }

  function drawRooms() {
    roomLayer.clearLayers();
    for (const r of state.floor.rooms) {
      const c = L.circle(toLL(r.x, r.y + 20), { radius: 70, stroke: false, fillOpacity: 0, interactive: true });
      c.bindTooltip(`<b>${esc(r.code)}</b> · ${esc(r.naam || '')}${r.opp ? ' · ' + esc(r.opp) : ''}`, { direction: 'top' });
      c.on('mouseover', () => c.setStyle({ fillOpacity: 0.18, fillColor: '#39c5e0' }));
      c.on('mouseout', () => c.setStyle({ fillOpacity: 0 }));
      c.on('click', (e) => { L.DomEvent.stop(e); if (state.editing && addMode) return addAt({ x: r.x, y: r.y + 60 }); showRoom(r); });
      c.addTo(roomLayer);
    }
  }

  // Grootverbruikers: cirkels op de kaart, grootte = aandeel in het verkeer van deze verdieping
  function renderHeat() {
    if (!heatLayer) return;
    heatLayer.clearLayers();
    state.rank = new Map();
    const t = state.traffic.devices || {};
    const here = state.devices.filter((d) => posOf(d)?.floor_id === state.floor?.id && t[d.id]?.bps > 0 && state.visible.has(d.type))
      .map((d) => ({ d, bps: t[d.id].bps })).sort((a, b) => b.bps - a.bps);
    here.slice(0, 8).forEach((r, i) => state.rank.set(r.d.id, i + 1));
    $('heatLegend').classList.toggle('hidden', !state.traffic.updated);
    if (!state.showTraffic || !here.length) return;
    const max = here[0].bps;
    for (const { d, bps } of here) {
      const share = Math.sqrt(bps / max);
      const col = getComputedStyle(document.documentElement).getPropertyValue(bps >= 50e6 ? '--bad' : bps >= 10e6 ? '--warn' : '--ok').trim();
      const p = posOf(d);
      L.circle(toLL(p.x, p.y), { radius: 70 + 380 * share, stroke: false, fillColor: col, fillOpacity: 0.10 + 0.14 * share, interactive: false }).addTo(heatLayer);
      L.circle(toLL(p.x, p.y), { radius: 30 + 150 * share, stroke: false, fillColor: col, fillOpacity: 0.18 + 0.2 * share, interactive: false }).addTo(heatLayer);
    }
  }

  function markerIcon(d) {
    const tr = state.showTraffic ? state.traffic.devices?.[d.id] : null;
    const bps = tr?.bps || 0;
    const cls = ['dev', d.extra?.netwerk ? 'net2' : '', d.auto_placed ? 'auto' : '', state.selected === d.id ? 'sel' : '', effSt(d) === 'offline' ? 'offline' : '', effSt(d) === 'ignored' ? 'ignored' : ''].join(' ');
    const rank = state.rank.get(d.id);
    const rate = rank && bps >= 1e5 ? `<span class="rate" style="--c:${rateColor(bps)}"><b>#${rank}</b>${fmtRate(bps)}</span>` : '';
    const lbl = state.showLabels ? `<span class="lbl">${esc(d.name)}</span>` : '';
    const n = clientCount(d);
    const cnt = state.showClients && n ? `<span class="cnt" title="${n} verbonden clients">${n > 999 ? '999+' : n}</span>` : '';
    return L.divIcon({ className: '', iconSize: [30, 30], iconAnchor: [15, 15],
      html: `<div class="${cls}"><span class="core" style="background:${tColor(d.type)}">${svg(d.type)}</span><span class="st st-${esc(effSt(d))}"></span>${cnt}${rate}${lbl}</div>` });
  }

  function clientCount(d) {
    if (!['ap', 'switch'].includes(d.type)) return 0;
    return Math.max(Number(d.metrics?.clients) || 0, state.traffic.clients_per_device?.[d.id] || 0);
  }


  // ---------- rollen (kleuren zoals in de netwerk-Excel) ----------
  const ROLES = {
    ap: { label: 'AP', color: '#e53935' },
    camera: { label: 'Camera', color: '#8e44ad' },
    uplink: { label: 'Uplink / switch', color: '#1e88e5' },
    gebouw: { label: 'Gebouwbeheer', color: '#7cb342' },
    overig: { label: 'Ander toestel', color: '#78909c' },
    ongekend: { label: 'Ongekend', color: '#fb8c00' },
  };
  const ROLE_ALIAS = { ap: 'ap', aps: 'ap', wifi: 'ap', camera: 'camera', cam: 'camera', cams: 'camera', uplink: 'uplink', switch: 'uplink', sw: 'uplink', gebouw: 'gebouw', gbs: 'gebouw', shelly: 'gebouw', loxone: 'gebouw', overig: 'overig', ongekend: 'ongekend' };
  const typeRole = (t) => (t === 'ap' ? 'ap' : t === 'camera' ? 'camera' : t === 'switch' ? 'uplink' : ['shelly', 'loxone', 'modbus', 'sma'].includes(t) ? 'gebouw' : t ? 'overig' : null);
  const labelRole = (l) => {
    const s = String(l || '').trim();
    if (!s) return null;
    if (/^ap\b|^ap\d|_ap_/i.test(s)) return 'ap';
    if (/^cam|camera/i.test(s)) return 'camera';
    if (/^(sw|switch|uplink|blok|vtiz|vtid|vtie|vtib)|sw\d/i.test(s)) return 'uplink';
    if (/meter|shelly|loxone|knx|hvac|zonne|sma/i.test(s)) return 'gebouw';
    return 'overig';
  };
  const norm = (s) => String(s || '').trim().toLowerCase();
  function deviceByName(n) {
    const k = norm(n);
    if (!k) return null;
    return state.devices.find((d) => norm(d.name) === k || norm(d.extra?.excel_naam) === k || norm(d.extra?.aruba_naam) === k || d.ip === n) || null;
  }
  // rol van een poort zonder VLAN-kennis
  function directRole({ lab, dev, live }) {
    if (dev) return typeRole(dev.type);
    if (live?.buur) { const t = deviceByName(live.buur); return t ? typeRole(t.type) : labelRole(live.buur); }
    return labelRole(lab?.label);
  }
  function portRole(p) {
    const vlan = p.live?.vlan != null ? String(p.live.vlan).split(',')[0].trim() : '';
    const r = directRole(p) || (vlan && state.vlanRoles.get(vlan)) || (p.live && /up/i.test(p.live.status) ? 'ongekend' : null);
    return r;
  }
  // VLAN → rol: eerst de instelling, anders aangeleerd uit poorten waarvan de rol vaststaat
  function learnVlans(setting) {
    const m = new Map();
    const votes = new Map();
    for (const s of state.devices.filter((d) => d.type === 'switch')) {
      for (const p of switchPorts(s)) {
        const v = p.live?.vlan != null ? String(p.live.vlan).split(',')[0].trim() : '';
        const r = v && directRole(p);
        if (!r || r === 'overig') continue;
        const c = votes.get(v) || {}; c[r] = (c[r] || 0) + 1; votes.set(v, c);
      }
    }
    for (const [v, c] of votes) {
      const [best, n] = Object.entries(c).sort((a, b) => b[1] - a[1])[0];
      if (n >= 2 && best !== 'uplink') m.set(v, best);
    }
    for (const part of String(setting || '').split(/[,;\n]/)) {
      const [v, r] = part.split('=').map((x) => x.trim());
      if (v && ROLE_ALIAS[norm(r)]) m.set(v, ROLE_ALIAS[norm(r)]);
    }
    state.vlanRoles = m;
  }
  const vlanOf = (role) => [...state.vlanRoles].filter(([, r]) => r === role).map(([v]) => v);
  function roleLegend() {
    return `<div class="legend-row">${Object.entries(ROLES).map(([k, r]) => `<span><i style="background:${r.color}"></i>${r.label}${vlanOf(k).length ? ` · VLAN ${vlanOf(k).join(', ')}` : ''}</span>`).join('')}
      <span><i style="background:#eef1f4;border-style:dashed"></i>Vrij</span><span><i style="background:#fff;box-shadow:inset 0 -3px 0 var(--ok)"></i>Link up</span></div>`;
  }

  // ---------- verbindingen ----------
  async function loadLinks() {
    try { const r = await api('GET', '/api/links'); state.links = r.links || []; learnVlans(r.vlanRollen); } catch { state.links = []; }
    await loadRackMap();
  }
  const byId = (id) => state.devices.find((d) => d.id === id);
  function renderLinks() {
    if (!linkLayer) return;
    linkLayer.clearLayers();
    if (!state.showLinks) return;
    const sel = state.selected;
    for (const l of state.links) {
      const a = byId(l.from), b = byId(l.to);
      const pa = a && posOf(a), pb = b && posOf(b);
      if (!pa || !pb || pa.floor_id !== state.floor.id || pb.floor_id !== state.floor.id) continue;
      if (Math.abs(pa.x - pb.x) < 1 && Math.abs(pa.y - pb.y) < 1) continue; // twee switches in hetzelfde rack
      if (!state.visible.has(a.type) || !state.visible.has(b.type) || state.hiddenNets.has(netOf(a)) || state.hiddenNets.has(netOf(b))) continue;
      const selRackIds = state.selRack ? new Set(state.rackMap.find((r) => r.rack === state.selRack)?.switches || []) : null;
      const hit = sel ? (sel === a.id || sel === b.id) : selRackIds ? selRackIds.has(a.id) || selRackIds.has(b.id) : false;
      const role = l.kind === 'uplink' ? 'uplink' : typeRole(l.kind);
      const color = (ROLES[role] || ROLES.overig).color;
      L.polyline([toLL(pa.x, pa.y), toLL(pb.x, pb.y)], {
        pane: 'links', color, weight: hit ? 4 : role === 'uplink' ? 3 : 2, opacity: sel || state.selRack ? (hit ? 0.95 : 0.12) : 0.55,
        dashArray: l.via.includes('live') ? null : '6 5', interactive: true,
      }).bindTooltip(`${esc(a.name)}${l.port ? ' poort ' + esc(l.port) : ''} → ${esc(b.name)}${l.via.includes('live') ? ' (live)' : ' (Excel)'}`, { sticky: true })
        .on('click', (e) => { L.DomEvent.stop(e); select(b.id === sel ? a.id : b.id); }).addTo(linkLayer);
    }
  }
  function linksOf(id) {
    return state.links.filter((l) => l.from === id || l.to === id).map((l) => ({ ...l, other: byId(l.from === id ? l.to : l.from) })).filter((l) => l.other);
  }


  // ---------- netwerken (schoolnetwerk / IoT via UniFi) ----------
  const netOf = (d) => d.extra?.netwerk || 'Schoolnetwerk';
  function renderNets() {
    const counts = {};
    for (const d of state.devices) counts[netOf(d)] = (counts[netOf(d)] || 0) + 1;
    const nets = Object.keys(counts);
    $('netSection').classList.toggle('hidden', nets.length < 2);
    $('nets').innerHTML = nets.map((n) => `<button class="chip ${state.hiddenNets.has(n) ? '' : 'on'}" data-n="${esc(n)}"><span class="sw ${n === 'Schoolnetwerk' ? 'net1' : 'net2'}"></span>${esc(n)} <span class="n">${counts[n]}</span></button>`).join('');
    $('nets').querySelectorAll('[data-n]').forEach((b) => { b.onclick = () => { const n = b.dataset.n; if (state.hiddenNets.has(n)) state.hiddenNets.delete(n); else state.hiddenNets.add(n); renderAll(); }; });
  }

  // ---------- clients van een AP ----------
  const fmtBytes = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : b >= 1e3 ? Math.round(b / 1e3) + ' kB' : (b || 0) + ' B');
  const ago = (t) => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)} min` : s < 172800 ? `${Math.round(s / 3600)} u` : `${Math.round(s / 86400)} d`; };
  const initials = (n) => String(n).replace(/^\d+-/, '').split(/[\s._-]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
  async function loadClients(d) {
    state.clientsFor = d.id; state.openClient = null;
    try {
      const r = await api('GET', `/api/devices/${d.id}/clients`);
      if (state.selected !== d.id || !$('clientsWrap')) return;
      if (!r.clients) { $('clientsWrap').innerHTML = `<h2 class="sub">Clients</h2><p class="muted">${r.count} verbonden. Details zijn enkel zichtbaar voor beheerders.</p>`; return; }
      const owners = r.clients.filter((c) => c.entra?.owner).length;
      $('clientsWrap').innerHTML = `
        ${!r.entra?.at ? `<div class="hint">Eigenaars uit Entra zijn nog niet ingelezen. <button class="linkbtn" id="goEntra">Entra-export inlezen</button></div>`
          : r.entra.age_days >= 7 ? `<div class="hint">De Entra-export is ${r.entra.age_days} dagen oud. <button class="linkbtn" id="goEntra">Nieuwe export inlezen</button></div>` : ''}
        ${r.clients.length > 8 ? '<input class="cfilter" id="cFilter" placeholder="Zoek client, eigenaar, IP…">' : ''}
        ${r.clients.length ? `<div class="clist">${r.clients.map((c) => `<div class="crow" data-ip="${esc(c.ip)}" data-q="${esc([c.entra?.owner, c.name, c.ip, c.entra?.model, c.ssid].filter(Boolean).join(' ').toLowerCase())}">
          <span class="cav ${c.entra?.owner ? 'has' : ''}">${esc(initials(c.entra?.owner || c.name || '?'))}</span>
          <div class="cmain"><b>${esc(c.entra?.owner || c.name || c.ip)}${c.entra && c.entra.compliant === 0 ? ' <span class="ncbadge" title="Niet compliant in Intune">niet compliant</span>' : ''}</b>
            <span class="muted small">${esc([c.entra?.owner ? c.name : null, c.ip, c.ssid].filter(Boolean).join(' · '))}</span></div>
          <div class="cside">${c.bps ? `<b style="color:${rateColor(c.bps)}">${fmtRate(c.bps)}</b>` : ''}${c.blocks ? `<span class="bbadge" title="geblokkeerd laatste 15 min">${c.blocks} ⛔</span>` : ''}</div>
          </div>`).join('')}</div>
          <p class="muted small">${r.count} clients${r.entra?.at ? ` · ${owners} met eigenaar` : ''} · klik voor details, verkeer en blokkeringen.</p>` : '<p class="muted small">Geen clients bekend (synchroniseer Aruba/UniFi).</p>'}`;
      if ($('goEntra')) $('goEntra').onclick = () => openSettings('data', 'entra');
      if ($('cFilter')) $('cFilter').oninput = (e) => { const q = e.target.value.trim().toLowerCase(); $('clientsWrap').querySelectorAll('.crow').forEach((row) => { const hide = q && !row.dataset.q.includes(q); row.classList.toggle('hidden', hide); }); };
      bindClients(d);
      if (state.pendingClient) { const ip = state.pendingClient; state.pendingClient = null; $('clientsWrap').querySelector(`.crow[data-ip="${CSS.escape(ip)}"]`)?.scrollIntoView({ block: 'center' }); openClient(ip); }
    } catch (e) { if ($('clientsWrap')) $('clientsWrap').innerHTML = `<p class="error small">${esc(e.message)}</p>`; }
  }
  function bindClients() {
    $('clientsWrap')?.querySelectorAll('.crow').forEach((row) => { row.onclick = (e) => { state.clientTab = e.target.closest('.bbadge') ? 'blokkeringen' : 'overzicht'; openClient(row.dataset.ip); }; });
  }
  // Details van één client in een eigen venster (tabbladen: overzicht, verkeer, verbindingen, blokkeringen)
  async function openClient(ip) {
    state.openClient = ip;
    openModal(`<div class="cpop"><p class="muted">Gegevens van ${esc(ip)} ophalen…</p></div>`);
    $('modal').classList.add('client');
    let r;
    try { r = await api('GET', `/api/clients/${encodeURIComponent(ip)}`); } catch (e) { $('modalBody').innerHTML = `<p class="error">${esc(e.message)}</p>`; return; }
    if (state.openClient !== ip || $('modal').classList.contains('hidden')) return;
    const c = r.client, en = c.entra;
    const dest = (x) => `<span title="${esc(x.remote)}">${esc(x.host || x.remote)}</span>${x.host ? `<div class="sub">${esc(x.remote)}</div>` : ''}`;
    const svc = (x) => esc([x.service, x.port && ':' + x.port].filter(Boolean).join(' ').replace(' :', ':'));
    const when = (t) => `<span title="${new Date(t).toLocaleString('nl-BE')}">${ago(t)}</span>`;
    // blokkeringen per regel
    const groups = new Map();
    for (const b of r.blocks) {
      const key = `${b.rule || '(geen regel)'}|${b.kind}`;
      const g = groups.get(key) || { rule: b.rule, kind: b.kind, n: 0, last: 0, reasons: new Map(), dests: new Map() };
      g.n++; g.last = Math.max(g.last, b.t);
      const why = b.info || (b.kind === 'threat' ? 'Bedreiging' : b.kind === 'malware' ? 'Malware' : 'Geblokkeerd');
      g.reasons.set(why, (g.reasons.get(why) || 0) + 1);
      const dk = `${b.host || b.remote}${b.port ? ':' + b.port : ''}`;
      g.dests.set(dk, (g.dests.get(dk) || 0) + 1);
      groups.set(key, g);
    }
    const ruleList = [...groups.values()].sort((a, b) => b.n - a.n);
    const KIND = { blocked: ['Geblokkeerd', '#e53935'], threat: ['Bedreiging', '#c62828'], malware: ['Malware', '#8e0000'] };
    const tabs = [['overzicht', 'Overzicht'], ['verkeer', `Verkeer${r.destinations.length ? ` <span class="n">${r.destinations.length}</span>` : ''}`],
      ['verbindingen', `Verbindingen${r.connections.length ? ` <span class="n">${r.connections.length}</span>` : ''}`], ['blokkeringen', `Blokkeringen${r.blocks.length ? ` <span class="n bad">${r.blocks.length}</span>` : ''}`]];
    const row = (k, v) => (v == null || v === '' ? '' : `<dt>${k}</dt><dd>${v}</dd>`);
    $('modalBody').innerHTML = `<div class="cpop">
      <div class="cpop-head">
        <span class="cav big ${en?.owner ? 'has' : ''}">${esc(initials(en?.owner || c.name || ip))}</span>
        <div><h2>${esc(en?.owner || c.name || ip)}</h2>
          <div class="muted">${esc([en?.owner ? c.name : null, ip, en?.model].filter(Boolean).join(' · '))}</div></div>
        <div class="cpop-stats">
          <div class="dkpi"><span class="k">Nu</span><b style="color:${r.bps ? rateColor(r.bps) : 'var(--muted)'}">${r.bps ? fmtRate(r.bps) : '0'}</b></div>
          <div class="dkpi"><span class="k">Geblokkeerd</span><b style="color:${r.blocks.length ? '#e53935' : 'var(--muted)'}">${r.blocks.length}</b></div>
        </div>
      </div>
      <div class="dtabs">${tabs.map(([k, l], i) => `<button data-t="${k}" class="${i === (r.blocks.length && state.clientTab === 'blokkeringen' ? 3 : 0) ? 'on' : ''}">${l}</button>`).join('')}</div>

      <div class="dpane" data-p="overzicht"><div class="cpop-cols">
        <section><h4>Gebruiker en toestel</h4>${en ? `<dl>${row('Eigenaar', esc(en.owner || '–'))}${row('Toestel', esc(en.toestel))}${row('Model', esc(en.model))}${row('Systeem', esc(en.os))}
          ${row('Beheer', en.managed ? esc(en.mdm || 'MDM') : 'Niet beheerd')}${row('Compliance', en.compliant === 1 ? '<span class="ok">compliant</span>' : en.compliant === 0 ? '<span class="ncbadge">niet compliant</span>' : 'onbekend')}
          ${row('Laatst aangemeld', en.laatst ? esc(new Date(en.laatst).toLocaleDateString('nl-BE')) : '')}</dl>` : '<p class="muted small">Niet gevonden in de Entra-export.</p>'}</section>
        <section><h4>Netwerk</h4><dl>${row('IP-adres', esc(ip))}${row('Hostnaam', esc(c.name))}${row('MAC', esc(c.mac))}${row('Access point', c.ap ? `<button class="linkbtn" id="cpAp">${esc(c.ap.name)}</button>${c.ap.room_code ? ' · ' + esc(c.ap.room_code) : ''}` : '')}
          ${row('SSID', esc(c.ssid))}${row('VLAN', esc(c.vlan))}${row('Signaal', c.signaal != null ? esc(c.signaal) + ' dB' : '')}${row('Netwerk', esc(c.netwerk))}${row('Bron', esc(c.bron))}</dl></section>
      </div>
      ${ruleList.length ? `<h4>Blokkeringen per regel</h4>${ruleTable(ruleList.slice(0, 3))}${ruleList.length > 3 ? '<p class="muted small">Meer bij Blokkeringen.</p>' : ''}` : ''}</div>

      <div class="dpane hidden" data-p="verkeer">
        ${r.destinations.length ? `<table class="mini wide"><tr><th>Bestemming</th><th>Toepassing</th><th>Poort</th><th class="num">Data</th></tr>${r.destinations.map((x) => `<tr><td>${dest(x)}</td><td class="small">${esc(x.app || '')}</td><td>${esc(x.port ?? '')}</td><td class="num">${fmtBytes(x.bytes)}</td></tr>`).join('')}</table>
          <p class="muted small">Bestemmingen van de laatste minuten volgens IPFIX van de Barracuda, meeste data eerst.</p>`
          : `<p class="muted">${r.ipfix ? 'Geen internetverkeer in de laatste minuten.' : 'Geen IPFIX van de Barracuda ontvangen (nodig voor verkeer per bestemming).'}</p>`}
      </div>

      <div class="dpane hidden" data-p="verbindingen">
        ${r.connections.length ? `<table class="mini wide"><tr><th>Wanneer</th><th>Bestemming</th><th>Dienst</th><th>Toegelaten door regel</th></tr>${r.connections.map((x) => `<tr><td class="muted small">${when(x.t)}</td><td>${dest(x)}</td><td>${svc(x)}</td><td><span class="rule ok">${esc(x.rule || '–')}</span></td></tr>`).join('')}</table>`
          : `<p class="muted">${r.syslog ? 'Geen toegelaten verbindingen gelogd (laatste 30 min).' : 'Geen syslog van de Barracuda ontvangen.'}</p>`}
      </div>

      <div class="dpane hidden" data-p="blokkeringen">
        ${ruleList.length ? `<h4>Per regel</h4>${ruleTable(ruleList)}
          <h4>Alle blokkeringen</h4><table class="mini wide"><tr><th>Wanneer</th><th>Bestemming</th><th>Dienst</th><th>Regel</th><th>Reden</th></tr>${r.blocks.map((x) => `<tr class="k-${esc(x.kind)}"><td class="muted small">${when(x.t)}</td><td>${dest(x)}</td><td>${svc(x)}</td>
            <td><span class="rule">${esc(x.rule || '–')}</span></td><td class="small">${esc([x.kind !== 'blocked' ? KIND[x.kind]?.[0] : null, x.info].filter(Boolean).join(' · '))}${x.code ? ` <span class="muted">(${x.code})</span>` : ''}</td></tr>`).join('')}</table>`
          : `<p class="muted">${r.syslog ? 'Geen blokkeringen voor deze client.' : 'Geen syslog van de Barracuda ontvangen.'}</p>`}
      </div>
      <p class="muted small cpop-foot">Opvragen wordt gelogd. Gegevens blijven max. 30 minuten in het geheugen.</p>
    </div>`;
    function ruleTable(list) {
      return `<div class="rules">${list.map((g) => `<div class="rulecard" style="--c:${(KIND[g.kind] || KIND.blocked)[1]}">
        <div class="rc-head"><span class="rule">${esc(g.rule || '(geen regel)')}</span><b>${g.n}×</b><span class="muted small">laatst ${ago(g.last)}</span></div>
        <div class="small">${[...g.reasons].map(([w, n]) => `${esc(w)}${g.reasons.size > 1 ? ` (${n})` : ''}`).join(' · ')}</div>
        <div class="muted small">${[...g.dests].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([d, n]) => `${esc(d)}${n > 1 ? ` ×${n}` : ''}`).join(' · ')}${g.dests.size > 4 ? ` · +${g.dests.size - 4}` : ''}</div></div>`).join('')}</div>`;
    }
    const pop = $('modalBody');
    const show = (t) => { state.clientTab = t; pop.querySelectorAll('.dtabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === t)); pop.querySelectorAll('.dpane').forEach((p) => p.classList.toggle('hidden', p.dataset.p !== t)); };
    pop.querySelectorAll('.dtabs button').forEach((b) => { b.onclick = () => show(b.dataset.t); });
    show(r.blocks.length && state.clientTab === 'blokkeringen' ? 'blokkeringen' : 'overzicht');
    if ($('cpAp')) $('cpAp').onclick = () => { closeModal(); select(c.ap.id); };
  }


  // ---------- monitoring (PRTG / SmokePing) ----------
  const MSTATE = { up: ['In orde', '#2e9e57'], warning: ['Waarschuwing', '#f0a020'], down: ['Niet bereikbaar', '#e53935'], ignored: ['Genegeerd', '#8d99a6'], paused: ['Gepauzeerd', '#9aa5b1'], unknown: ['Onbekend', '#c3ccd5'] };
  const sensorName = (s) => (s.kind === 'ping' ? 'Ping' : s.kind === 'tcp' ? `Poort ${s.target}` : s.target.replace(/^https?:\/\//, ''));
  const fmtMs = (v) => (v == null ? "–" : v < 1 ? `${v.toFixed(2)} ms` : v < 10 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`);
  const fmtPct = (v) => (v == null ? '–' : `${v >= 99.95 ? 100 : v.toFixed(v >= 99 ? 2 : 1)} %`);
  const lossColor = (p) => (p <= 0 ? '#2e9e57' : p <= 5 ? '#00a3d9' : p <= 10 ? '#1e5bd6' : p <= 20 ? '#8e44ad' : p < 100 ? '#e67e22' : '#e53935');
  const sinceTxt = (t) => (t ? ago(t * 1000) : '–');
  const mDot = (st) => `<span class="mdot" style="background:${(MSTATE[st] || MSTATE.unknown)[1]}"></span>`;

  // SmokePing-grafiek: rook = spreiding (min–max, p10–p90, p25–p75), streepje = mediaan gekleurd volgens verlies
  function drawSmoke(cv, hist) {
    const dpr = window.devicePixelRatio || 1;
    const W = cv.clientWidth, H = cv.clientHeight;
    cv.width = W * dpr; cv.height = H * dpr;
    const g = cv.getContext('2d'); g.scale(dpr, dpr);
    g.clearRect(0, 0, W, H);
    const L = 44, R = 8, T = 8, B = 20, w = W - L - R, h = H - T - B;
    const pts = hist.points || [];
    const vals = pts.filter((p) => p.p90 != null).map((p) => p.p90).sort((a, b) => a - b);
    let ymax = vals.length ? vals[Math.floor(vals.length * 0.95)] * 1.6 : 1;
    ymax = Math.max(ymax, Math.max(0, ...pts.map((p) => p.p50 || 0)) * 1.15, 0.5);
    const nice = [0.5, 1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
    const step = nice.find((s) => ymax / s <= 5) || 5000;
    ymax = Math.ceil(ymax / step) * step;
    const X = (t) => L + ((t - hist.from) / (hist.to - hist.from)) * w;
    const Y = (v) => T + h - (Math.min(v, ymax) / ymax) * h;
    g.font = '10px system-ui, sans-serif'; g.fillStyle = '#7b8794'; g.strokeStyle = '#e6ebf0'; g.lineWidth = 1;
    for (let v = 0; v <= ymax + 1e-9; v += step) {
      g.beginPath(); g.moveTo(L, Math.round(Y(v)) + 0.5); g.lineTo(L + w, Math.round(Y(v)) + 0.5); g.stroke();
      g.textAlign = 'right'; g.fillText(v < 10 ? `${v} ms` : `${Math.round(v)} ms`, L - 4, Y(v) + 3);
    }
    const span = hist.to - hist.from;
    g.textAlign = 'center';
    for (let i = 0; i <= 5; i++) {
      const t = hist.from + (span * i) / 5;
      const dt = new Date(t * 1000);
      const lbl = span <= 86400 ? dt.toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' }) : dt.toLocaleDateString('nl-BE', { day: '2-digit', month: '2-digit' });
      g.fillText(lbl, Math.min(L + w - 14, Math.max(L + 14, X(t))), H - 5);
    }
    const bw = Math.max(1, (hist.bucket / span) * w);
    for (const p of pts) {
      const x = X(p.t), loss = p.n ? (p.lost / p.n) * 100 : 100;
      if (p.p50 == null) { g.fillStyle = 'rgba(229,57,53,.18)'; g.fillRect(x, T, bw, h); continue; }
      g.fillStyle = 'rgba(40,52,64,.10)'; g.fillRect(x, Y(p.max), bw, Math.max(1, Y(p.min) - Y(p.max)));
      g.fillStyle = 'rgba(40,52,64,.16)'; g.fillRect(x, Y(p.p90), bw, Math.max(1, Y(p.p10) - Y(p.p90)));
      g.fillStyle = 'rgba(40,52,64,.26)'; g.fillRect(x, Y(p.p75), bw, Math.max(1, Y(p.p25) - Y(p.p75)));
      g.fillStyle = lossColor(loss); g.fillRect(x, Y(p.p50) - 1, Math.max(bw, 2), 2.5);
      if (loss > 0) { g.fillRect(x, T + h - 3, Math.max(bw, 2), 3); }
    }
    g.strokeStyle = '#c3ccd5'; g.strokeRect(L + 0.5, T + 0.5, w, h);
    cv._hit = { pts, X, L, w, bw };
  }
  function smokeHover(cv, tip) {
    cv.onmousemove = (e) => {
      const hit = cv._hit; if (!hit) return;
      const r = cv.getBoundingClientRect(), x = e.clientX - r.left;
      const p = hit.pts.reduce((best, q) => (Math.abs(hit.X(q.t) + hit.bw / 2 - x) < Math.abs(hit.X(best?.t ?? 0) + hit.bw / 2 - x) ? q : best), null);
      if (!p || x < hit.L) { tip.classList.add('hidden'); return; }
      const loss = p.n ? Math.round((p.lost / p.n) * 100) : 100;
      tip.innerHTML = `<b>${new Date(p.t * 1000).toLocaleString('nl-BE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</b><br>mediaan ${fmtMs(p.p50)} · min ${fmtMs(p.min)} · max ${fmtMs(p.max)}<br><span style="color:${lossColor(loss)}">verlies ${loss} %</span>`;
      tip.style.left = `${Math.min(r.width - 170, Math.max(0, x + 10))}px`; tip.classList.remove('hidden');
    };
    cv.onmouseleave = () => tip.classList.add('hidden');
  }
  function drawSpark(cv, pts) {
    const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
    cv.width = W * dpr; cv.height = H * dpr;
    const g = cv.getContext('2d'); g.scale(dpr, dpr);
    const vals = pts.map((p) => p.p50).filter((v) => v != null);
    const max = Math.max(1, ...vals) * 1.2;
    const bw = W / Math.max(pts.length, 1);
    pts.forEach((p, i) => {
      const loss = p.n ? (p.lost / p.n) * 100 : 100;
      if (p.p50 == null) { g.fillStyle = '#e53935'; g.fillRect(i * bw, 0, Math.max(1, bw - 1), H); return; }
      const y = H - (p.p50 / max) * (H - 2);
      g.fillStyle = loss > 0 ? lossColor(loss) : '#9fb3c8';
      g.fillRect(i * bw, y, Math.max(1, bw - 1), H - y);
    });
  }

  // --- in het detailpaneel ---
  async function loadMon(d, sel) {
    state.mon = { id: d.id, sensors: null, sel: sel ?? state.mon?.sel, range: state.mon?.id === d.id ? state.mon.range : '24h', hist: null };
    try {
      state.mon.sensors = await api('GET', `/api/devices/${d.id}/sensors`);
      if (!state.mon.sensors.some((s) => s.id === state.mon.sel)) state.mon.sel = (state.mon.sensors.find((s) => s.kind === 'ping') || state.mon.sensors[0])?.id;
      if (state.mon.sel) state.mon.hist = await api('GET', `/api/monitor/sensors/${state.mon.sel}/history?range=${state.mon.range}`);
    } catch (e) { state.mon.error = e.message; }
    if (state.selected === d.id) renderMon();
  }
  function renderMon() {
    const m = state.mon, box = $('monWrap');
    if (!box || !m) return;
    const adm = isAdmin();
    if (m.error) { box.innerHTML = `<p class="error small">${esc(m.error)}</p>`; return; }
    if (!m.sensors) { box.innerHTML = "<p class=\"muted small\">Laden…</p>"; return; }
    const sel = m.sensors.find((s) => s.id === m.sel);
    box.innerHTML = `
      ${m.sensors.length ? `<div class="sensors">${m.sensors.map((s) => `<button class="sensor ${s.id === m.sel ? 'on' : ''}" data-s="${s.id}">${mDot(s.state)}<span class="sn">${esc(sensorName(s))}</span>
        <span class="sv">${s.kind === 'http' || s.kind === 'tcp' || s.kind === 'ping' ? fmtMs(s.value) : ''}</span><span class="su" title="uptime 24 u">${fmtPct(s.uptime24)}</span></button>`).join('')}</div>` : `<p class="muted small">Dit toestel wordt niet bewaakt.</p>`}
      ${sel ? `<div class="smoke-head"><span>${mDot(sel.state)}<b>${esc((MSTATE[sel.state] || MSTATE.unknown)[0])}</b> <span class="muted small">${esc(sel.message || '')} · sinds ${sinceTxt(sel.state_since)}${sel.method ? ` · ${esc(sel.method)}` : ''}</span></span>
        <span class="chips small">${['3h', '24h', '7d', '30d', '1y'].map((r) => `<button class="chip ${m.range === r ? 'on' : ''}" data-r="${r}">${r.replace('h', ' u').replace('d', ' d').replace('1y', '1 jaar')}</button>`).join('')}</span></div>
        <div class="smoke"><canvas id="smokeCv"></canvas><div class="smoke-tip hidden" id="smokeTip"></div></div>
        <div class="smoke-legend"><span>Uptime 24 u <b>${fmtPct(sel.uptime24)}</b></span><span>30 d <b>${fmtPct(sel.uptime30)}</b></span>
          <span class="muted">verlies:</span>${[[0, '0'], [5, '≤5'], [10, '≤10'], [20, '≤20'], [50, '<100'], [100, '100']].map(([p, l]) => `<i style="background:${lossColor(p)}"></i>${l}`).join(' ')}%</div>
        ${adm ? `<div class="row sensor-tools"><button class="ghost small" id="sNow">Nu meten</button><button class="ghost small" id="sPause">${sel.enabled ? 'Pauzeren' : 'Hervatten'}</button>
          <button class="ghost small" id="sLimits">Drempels</button><button class="ghost small danger-text" id="sDel">${sel.origin === 'auto' ? 'Niet bewaken' : 'Verwijderen'}</button></div>` : ''}` : ''}
      ${adm ? `<details class="addsensor"><summary>+ Sensor toevoegen</summary>
        <form id="sAdd" class="row"><select name="kind"><option value="ping">Ping (SmokePing)</option><option value="tcp">TCP-poort</option><option value="http">HTTP(S)</option></select>
        <input name="target" placeholder="poort of https://…" style="flex:1"><button class="primary small">Toevoegen</button></form></details>` : ''}`;
    box.querySelectorAll('[data-s]').forEach((b) => { b.onclick = async () => { m.sel = Number(b.dataset.s); m.hist = null; renderMon(); m.hist = await api('GET', `/api/monitor/sensors/${m.sel}/history?range=${m.range}`); renderMon(); }; });
    box.querySelectorAll('[data-r]').forEach((b) => { b.onclick = async () => { m.range = b.dataset.r; m.hist = await api('GET', `/api/monitor/sensors/${m.sel}/history?range=${m.range}`); renderMon(); }; });
    if ($('smokeCv')) {
      if (m.hist) { drawSmoke($('smokeCv'), m.hist); smokeHover($('smokeCv'), $('smokeTip')); }
      if (m.hist && !m.hist.points.length) $('smokeTip').outerHTML = '<div class="smoke-empty muted small">Nog geen metingen in deze periode.</div>';
    }
    const reload = (list) => { m.sensors = list; loadMon({ id: m.id }, m.sel); };
    if ($('sNow')) $('sNow').onclick = async () => { $('sNow').textContent = 'Meten…'; try { await api('POST', `/api/monitor/sensors/${m.sel}/check`); } catch (e) { toast(e.message); } loadMon({ id: m.id }, m.sel); };
    if ($('sPause')) $('sPause').onclick = async () => reload(await api('PATCH', `/api/monitor/sensors/${m.sel}`, { enabled: !sel.enabled }));
    if ($('sDel')) $('sDel').onclick = async () => { if (!confirm(sel.origin === 'auto' ? 'Dit toestel niet meer bewaken?' : 'Sensor en zijn geschiedenis verwijderen?')) return; reload(await api('DELETE', `/api/monitor/sensors/${m.sel}`)); };
    if ($('sLimits')) $('sLimits').onclick = async () => {
      const ms = prompt('Waarschuwing vanaf mediaan (ms). Leeg = algemene instelling.', sel.warn_ms ?? ''); if (ms === null) return;
      const loss = prompt('Waarschuwing vanaf pakketverlies (%). Leeg = algemene instelling.', sel.warn_loss ?? ''); if (loss === null) return;
      reload(await api('PATCH', `/api/monitor/sensors/${m.sel}`, { warn_ms: ms, warn_loss: loss }));
    };
    if ($('sAdd')) $('sAdd').onsubmit = async (e) => {
      e.preventDefault();
      const b = Object.fromEntries(new FormData(e.target));
      try { const list = await api('POST', `/api/devices/${m.id}/sensors`, b); m.sel = list[list.length - 1]?.id; reload(list); } catch (err) { toast(err.message); }
    };
  }
  setInterval(() => { if (state.mon && state.selected === state.mon.id && !$('detail').classList.contains('hidden') && !document.hidden) loadMon({ id: state.mon.id }, state.mon.sel); }, 60e3);

  // --- overzicht ---
  let monTimer = null, monData = null;
  const monFilter = { q: '', states: new Set(['down', 'warning', 'unknown', 'up', 'ignored', 'paused']) };
  async function openMonitor() {
    $('monitor').classList.remove('hidden');
    await refreshMonitor();
    clearInterval(monTimer);
    monTimer = setInterval(() => { if (!$('monitor').classList.contains('hidden') && !document.hidden) refreshMonitor(); }, 15e3);
  }
  async function refreshMonitor() {
    try { monData = await api('GET', '/api/monitor'); } catch (e) { $('monTable').innerHTML = `<tr><td class="error">${esc(e.message)}</td></tr>`; return; }
    updateMonBadge(monData.counts);
    const c = monData.counts;
    $('monTiles').innerHTML = ['down', 'warning', 'up', 'ignored', 'paused', 'unknown'].map((k) => `<button class="mtile ${monFilter.states.size === 1 && monFilter.states.has(k) ? 'on' : ''}" data-st="${k}" style="--c:${MSTATE[k][1]}"><b>${c[k] || 0}</b><span>${MSTATE[k][0]}</span></button>`).join('')
      + `<span class="muted small mon-meta">${monData.enabled ? `elke ${monData.interval} s` : 'monitoring staat uit (Instellingen)'}${monData.icmp === false ? ' · ICMP niet toegestaan, TCP-ping gebruikt' : ''}</span>`;
    $('monTiles').querySelectorAll('[data-st]').forEach((b) => { b.onclick = () => { const k = b.dataset.st; monFilter.states = monFilter.states.size === 1 && monFilter.states.has(k) ? new Set(Object.keys(MSTATE)) : new Set([k]); refreshMonitorView(); }; });
    $('monSearch').oninput = (e) => { monFilter.q = e.target.value.trim().toLowerCase(); refreshMonitorView(); };
    refreshMonitorView();
    $('monEvents').innerHTML = monData.events.map((e) => `<li data-dev="${e.device_id}">${mDot(e.state)}<div><b>${esc(e.device_name || '?')}</b> <span class="muted small">${esc(e.kind ? sensorName(e) : '')}</span><br>
      <span class="small">${esc((MSTATE[e.state] || MSTATE.unknown)[0])}${e.message ? ' · ' + esc(e.message) : ''}</span> <span class="muted small">${new Date(e.t * 1000).toLocaleString('nl-BE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</span></div></li>`).join('') || '<li class="muted small">Nog geen gebeurtenissen.</li>';
    $('monEvents').querySelectorAll('[data-dev]').forEach((li) => { li.onclick = () => { $('monitor').classList.add('hidden'); select(Number(li.dataset.dev)); }; });
  }
  function refreshMonitorView() {
    if (!monData) return;
    $('monTiles').querySelectorAll('[data-st]').forEach((b) => b.classList.toggle('on', monFilter.states.size === 1 && monFilter.states.has(b.dataset.st)));
    const list = monData.sensors.filter((s) => monFilter.states.has(s.state) && (!monFilter.q || `${s.device_name} ${s.room_code || ''} ${s.ip || ''} ${s.gebouw || ''} ${sensorName(s)}`.toLowerCase().includes(monFilter.q)));
    $('monTable').innerHTML = `<tr><th></th><th>Toestel</th><th>Sensor</th><th>Waarde</th><th>Verlies</th><th>Uptime 24 u</th><th>Laatste metingen</th><th>Sinds</th></tr>`
      + list.map((s) => `<tr data-dev="${s.device_id}" class="mrow-${s.state}"><td>${mDot(s.state)}</td><td><b>${esc(s.device_name)}</b><br><span class="muted small">${esc([TYPES[s.device_type]?.one, s.room_code, s.ip].filter(Boolean).join(' · '))}</span></td>
        <td>${esc(sensorName(s))}<br><span class="muted small">${esc(s.message || (MSTATE[s.state] || MSTATE.unknown)[0])}</span></td><td>${fmtMs(s.value)}</td>
        <td style="color:${s.loss ? lossColor(s.loss) : 'inherit'}">${s.loss == null ? '–' : Math.round(s.loss) + ' %'}</td><td>${fmtPct(s.uptime24)}</td>
        <td><canvas class="spark" data-sp="${s.id}"></canvas></td><td class="muted small">${sinceTxt(s.state_since)}</td></tr>`).join('')
      + (list.length ? '' : '<tr><td colspan="8" class="muted">Geen sensoren voor deze filter. Sensoren komen automatisch voor de types in Instellingen › Algemeen, of voeg ze toe bij een toestel.</td></tr>');
    const byId = new Map(monData.sensors.map((s) => [s.id, s]));
    $('monTable').querySelectorAll('canvas[data-sp]').forEach((cv) => drawSpark(cv, byId.get(Number(cv.dataset.sp)).spark));
    $('monTable').querySelectorAll('tr[data-dev]').forEach((tr) => { tr.onclick = () => { $('monitor').classList.add('hidden'); clearInterval(monTimer); select(Number(tr.dataset.dev)); }; });
  }
  function updateMonBadge(c) {
    const n = (c.down || 0), w = (c.warning || 0);
    $('monBadge').textContent = n || w || '';
    $('monBadge').className = `mbadge ${n ? 'down' : w ? 'warn' : 'hidden'}`;
  }
  async function pollMonBadge() { try { if (!document.hidden) updateMonBadge((await api('GET', '/api/monitor')).counts); } catch { /* stil */ } }
  setInterval(pollMonBadge, 60e3); setTimeout(pollMonBadge, 3000);


  // ---------- personen zoeken (Entra) ----------
  let peopleTimer = null;
  function searchPeople(q) {
    clearTimeout(peopleTimer);
    peopleTimer = setTimeout(async () => {
      let hits = [];
      try { hits = await api('GET', `/api/entra/search?q=${encodeURIComponent(q)}`); } catch { return; }
      const box = $('searchResults');
      if ($('search').value.trim().toLowerCase() !== q) return;
      box.querySelectorAll('.people, li.muted').forEach((x) => x.remove());
      if (!hits.length) { if (!box.querySelector('li')) box.innerHTML = '<li class="muted">Niets gevonden</li>'; return; }
      box.insertAdjacentHTML('beforeend', `<li class="people head muted small">Personen en laptops (Entra)</li>` + hits.map((h, i) => `<li class="people" data-p="${i}">
        <span class="tbadge" style="background:${h.verbonden ? '#2e9e57' : '#9aa5b1'}">👤</span><div><div>${esc(h.owner || '(geen eigenaar)')}</div>
        <div class="sub">${esc([h.name, h.model].filter(Boolean).join(' · '))} · ${h.verbonden ? `verbonden${h.verbonden.device ? ' op ' + esc(h.verbonden.device.name) + (h.verbonden.device.room_code ? ' (' + esc(h.verbonden.device.room_code) + ')' : '') : ''}` : 'nu niet verbonden'}</div></div></li>`).join(''));
      box.querySelectorAll('li[data-p]').forEach((li) => { li.onclick = () => {
        const h = hits[Number(li.dataset.p)];
        box.classList.add('hidden'); $('search').value = '';
        if (h.verbonden?.device) { state.pendingClient = h.verbonden.ip; select(h.verbonden.device.id); }
        else toast(h.verbonden ? `${h.name} is verbonden (${h.verbonden.ip}), maar het AP is niet bekend` : `${h.name} is nu niet verbonden met het netwerk`);
      }; });
    }, 350);
  }
  async function checkEntraAge() {
    if (!isAdmin()) return;
    try { const s = await api('GET', '/api/entra/status'); if (s.at && s.age_days >= 7) toast(`De Entra-export is ${s.age_days} dagen oud. Lees een nieuwe in via Instellingen › Gegevens.`); } catch { /* stil */ }
  }
  setTimeout(checkEntraAge, 4000);

  // ---------- racks op de kaart ----------
  async function loadRackMap() {
    try { state.rackMap = await api('GET', '/api/racks/map'); } catch { state.rackMap = []; }
    state.rackOf = new Map();
    for (const r of state.rackMap) for (const id of r.switches) state.rackOf.set(id, r);
  }
  // switch die in een geplaatst rack zit: niet zelf tekenen, het rack staat op de kaart
  const inRackOnMap = (d) => d.type === 'switch' && !!state.rackOf?.get(d.id)?.pos;
  // positie voor lijnen/verkeer: rack i.p.v. switch
  function posOf(d) {
    if (inRackOnMap(d)) { const p = state.rackOf.get(d.id).pos; return { floor_id: p.floor_id, x: p.x, y: p.y }; }
    return d.x == null ? null : { floor_id: d.floor_id, x: d.x, y: d.y };
  }
  const RACK_SVG = '<svg viewBox="0 0 24 24" width="15" height="15"><rect x="5" y="2.5" width="14" height="19" rx="1.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 7h8M8 11h8M8 15h8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  function rackState(r) {
    const sws = r.switches.map(byId).filter(Boolean);
    const es = sws.map(effSt);
    const st = es.includes('offline') ? 'offline' : es.includes('warning') ? 'warning' : es.includes('online') ? 'online' : es.includes('ignored') ? 'ignored' : 'unknown';
    return { sws, st };
  }
  function rackIcon(r) {
    const { sws, st } = rackState(r);
    const bps = sws.reduce((a, s) => a + (state.traffic.devices?.[s.id]?.bps || 0), 0);
    const sel = sws.some((s) => s.id === state.selected) || state.selRack === r.rack;
    const lbl = state.showLabels ? `<span class="lbl">${esc(r.rack)}</span>` : '';
    return L.divIcon({ className: '', iconSize: [34, 34], iconAnchor: [17, 17],
      html: `<div class="dev rackm ${sel ? 'sel' : ''} ${st === 'offline' ? 'offline' : ''} ${r.pos.placed ? '' : 'auto'}"><span class="core">${RACK_SVG}</span><span class="st st-${st}"></span>
        <span class="cnt rk" title="${sws.length} switches">${sws.length}</span>${state.showTraffic && bps >= 1e5 ? `<span class="rate" style="--c:${rateColor(bps)}">${fmtRate(bps)}</span>` : ''}${lbl}</div>` });
  }
  function rackTip(r) {
    const { sws } = rackState(r);
    const rows = sws.map((s) => {
      const live = s.extra?.live_ports || [];
      const up = live.filter((p) => /up/i.test(p.status)).length;
      const tot = live.length || s.extra?.poort_aantal || '';
      const bps = state.traffic.devices?.[s.id]?.bps || 0;
      return `<tr><td>${stDot(s.status)}</td><td><b>${esc(s.name)}</b><div class="sub">${esc([s.ip, s.model].filter(Boolean).join(' · '))}</div></td>
        <td class="num">${tot ? `${up}/${tot}` : '–'}</td><td class="num">${clientCount(s) || ''}</td><td class="num">${bps ? fmtRate(bps) : ''}</td></tr>`;
    }).join('');
    return `<div class="rtip"><div class="rtip-h">${RACK_SVG}<b>${esc(r.rack)}</b><span>${esc([r.room_code && 'lokaal ' + r.room_code, r.note].filter(Boolean).join(' · '))}</span></div>
      ${sws.length ? `<table><tr><th></th><th>Switch</th><th class="num">Poorten up</th><th class="num">Clients</th><th class="num">Verkeer</th></tr>${rows}</table>` : '<p>Geen switches</p>'}
      <div class="rtip-f">${r.patch ? `${r.patch} patchpane${r.patch === 1 ? 'el' : 'len'} · ${r.patch_used}/${r.patch_ports} poorten gelabeld` : 'Geen patchpanelen'}${r.pos.placed ? '' : ' · plaats afgeleid'}</div>
      <div class="rtip-f muted">Klik om het rack te openen</div></div>`;
  }
  function renderRacks() {
    if (!state.rackMap) return;
    for (const r of state.rackMap) {
      if (!r.pos || r.pos.floor_id !== state.floor.id) continue;
      const { sws, st } = rackState(r);
      if (sws.length && !sws.some((s) => state.statusFilter.has(effSt(s)))) continue;
      if (!sws.length && !state.statusFilter.has(st)) continue;
      const m = L.marker(toLL(r.pos.x, r.pos.y), { icon: rackIcon(r), draggable: state.editing, riseOnHover: true, title: '' });
      m.bindTooltip(rackTip(r), { direction: 'top', offset: [0, -18], className: 'rack-tt', opacity: 1 });
      m.on('click', (e) => { L.DomEvent.stop(e); state.selRack = r.rack; openRacks(r.rack); });
      m.on('dragend', () => moveRack(r.rack, fromLL(m.getLatLng())));
      m.addTo(state.layers.switch);
      for (const s of sws) state.markers.set(s.id, m);
      r._marker = m;
    }
  }
  async function moveRack(name, p) {
    try {
      await api('PUT', `/api/racks/${encodeURIComponent(name)}/position`, p ? { floor_id: state.floor.id, x: Math.round(p.x), y: Math.round(p.y) } : { x: null });
      await loadRackMap(); renderAll();
      toast(p ? `Rack ${name} geplaatst` : `Rack ${name} van de kaart gehaald`);
    } catch (e) { toast(e.message); renderAll(); }
  }

  // ---------- negeren, samenvoegen, verwijderen ----------
  const fmtDate = (s) => (s ? new Date(String(s).replace(' ', 'T') + (String(s).endsWith('Z') ? '' : 'Z')).toLocaleString('nl-BE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
  function statusPill(d) {
    const st = effSt(d);
    const ig = st === 'ignored';
    return `<span class="pill ${ig ? 'ign' : ''}">${stDot(st)}${ig ? `Genegeerd tot ${esc(fmtDate(d.ignore_until))}` : esc(STATUS[d.status] || 'Onbekend')}${!ig && d.status_detail && !/^online$/i.test(d.status_detail) ? ' · ' + esc(d.status_detail) : ''}${ig ? ` · ${esc(STATUS[d.status] || 'onbekend').toLowerCase()}${d.ignore_reason ? ' · ' + esc(d.ignore_reason) : ''}` : ''}</span>
      ${isAdmin() ? (d.ignored ? `<button class="linkbtn small" data-ign="off">Opheffen</button>` : d.status !== 'online' ? `<button class="linkbtn small" data-ign="on">Negeren…</button>` : '') : ''}`;
  }
  function bindIgnore(d) {
    $('detailBody').querySelectorAll('[data-ign]').forEach((b) => { b.onclick = async () => {
      if (b.dataset.ign === 'off') { replaceDevice(await api('POST', `/api/devices/${d.id}/ignore`, { until: null })); toast(`${d.name} wordt weer bewaakt`); return; }
      ignoreForm(d);
    }; });
  }
  function ignoreForm(d) {
    const opts = [['1d', '1 dag'], ['7d', '1 week'], ['30d', '1 maand'], ['90d', '3 maanden'], ['365d', '1 jaar']];
    const def = new Date(Date.now() + 7 * 86400e3); def.setMinutes(0, 0, 0);
    const local = (dt) => new Date(dt.getTime() - dt.getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
    openModal(`<h2>${esc(d.name)} negeren</h2>
      <p class="muted">Het toestel telt niet mee bij offline, monitoring en meldingen tot de gekozen datum. Daarna wordt het weer gewoon bewaakt.</p>
      <form id="ignF" class="form" style="max-width:460px">
        <div class="chips">${opts.map(([k, l], i) => `<button type="button" class="chip ${i === 1 ? 'on' : ''}" data-d="${k}">${l}</button>`).join('')}</div>
        <label>Tot<input type="datetime-local" name="until" required value="${local(def)}"></label>
        <label>Reden (optioneel)<input name="reason" maxlength="200" placeholder="bv. defect, wacht op vervanging"></label>
        <div class="row"><button class="primary">Negeren</button></div><p class="result" id="ignMsg"></p>
      </form>`);
    $('ignF').querySelectorAll('[data-d]').forEach((b) => { b.onclick = () => {
      $('ignF').querySelectorAll('[data-d]').forEach((x) => x.classList.toggle('on', x === b));
      const dt = new Date(Date.now() + parseInt(b.dataset.d, 10) * 86400e3); dt.setMinutes(0, 0, 0);
      $('ignF').until.value = local(dt);
    }; });
    $('ignF').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const upd = await api('POST', `/api/devices/${d.id}/ignore`, { until: new Date(e.target.until.value).toISOString(), reason: e.target.reason.value });
        closeModal(); replaceDevice(upd); toast(`${d.name} genegeerd tot ${fmtDate(upd.ignore_until)}`);
      } catch (err) { $('ignMsg').className = 'result err'; $('ignMsg').textContent = err.message; }
    };
  }

  async function mergeForm(d) {
    openModal(`<h2>${esc(d.name)} samenvoegen</h2><p class="muted">Kies het toestel dat hetzelfde is. Alles komt samen in één toestel; latere imports en synchronisaties van beide bronnen werken dat ene toestel bij.</p><div id="mgBody"><p class="muted small">Zoeken…</p></div>`);
    let sugg = [];
    try { sugg = (await api('GET', '/api/admin/duplicates')).filter((p) => p.a.id === d.id || p.b.id === d.id).map((p) => ({ dev: p.a.id === d.id ? p.b : p.a, score: p.score, why: p.why })); } catch { /* */ }
    const card = (o, s) => `<button class="row-btn" data-id="${o.id}">${badge(o.type)}<div style="flex:1"><b>${esc(o.name)}</b><div class="muted small">${esc([TYPES[o.type]?.one, o.ip, o.locatie, o.room_code && 'lokaal ' + o.room_code, o.merk].filter(Boolean).join(' · '))}</div></div>${s ? `<span class="score" title="${esc(s.why.join(', '))}">${s.score}%</span>` : ''}</button>`;
    const draw = (q = '') => {
      const others = state.devices.filter((o) => o.id !== d.id && (o.type === d.type || o.type === 'overig' || d.type === 'overig') && (!q || `${o.name} ${o.ip || ''} ${o.locatie || ''} ${o.room_code || ''}`.toLowerCase().includes(q)))
        .sort((a, b) => a.name.localeCompare(b.name, 'nl', { numeric: true })).slice(0, 40);
      $('mgBody').innerHTML = `${sugg.length ? `<h4 class="set-sub">Voorstellen</h4>${sugg.map((s) => card(s.dev, s)).join('')}` : ''}
        <h4 class="set-sub">Alle ${esc(TYPES[d.type]?.label.toLowerCase() || 'toestellen')}</h4><input id="mgQ" placeholder="Zoek op naam, IP, locatie…" value="${esc(q)}" style="width:100%;margin-bottom:8px">
        <div class="mg-list">${others.map((o) => card(o)).join('') || '<p class="muted small">Niets gevonden.</p>'}</div>`;
      $('mgQ').oninput = (e) => { const v = e.target.value; draw(v.toLowerCase()); $('mgQ').focus(); $('mgQ').setSelectionRange(v.length, v.length); };
      $('mgBody').querySelectorAll('[data-id]').forEach((b) => { b.onclick = () => confirmMerge(d, state.devices.find((o) => o.id === Number(b.dataset.id))); });
    };
    draw();
  }
  function confirmMerge(d, o) {
    if (!o) return;
    const srcTxt = (x) => esc(String(x.source_key || 'handmatig').split(':')[0].replace(/^syno$/, 'Surveillance Station').replace(/^(port|gb|sw)$/, 'Excel'));
    openModal(`<h2>Samenvoegen</h2>
      <div class="merge-pair">
        ${[d, o].map((x) => `<div class="mp"><div class="muted small">${srcTxt(x)}</div><b>${esc(x.name)}</b><div class="small">${esc([x.ip, x.mac, x.model, x.locatie, x.room_code && 'lokaal ' + x.room_code].filter(Boolean).join(' · ') || '–')}</div><div class="small">${x.x != null ? 'op de kaart' : 'niet geplaatst'}</div></div>`).join('<span class="mp-plus">+</span>')}
      </div>
      <form id="mgF" class="form"><label>Naam die blijft</label>
        <label class="chk"><input type="radio" name="name" value="${esc(d.name)}" ${o.source_key && !/^(port|gb|sw):/.test(o.source_key) ? '' : 'checked'}> ${esc(d.name)}</label>
        <label class="chk"><input type="radio" name="name" value="${esc(o.name)}" ${o.source_key && !/^(port|gb|sw):/.test(o.source_key) ? 'checked' : ''}> ${esc(o.name)}</label>
        <p class="muted small">Lege velden worden aangevuld, de plaats op de kaart en de monitoring blijven behouden. De andere naam blijft bewaard als alias.</p>
        <div class="row"><button class="primary">Samenvoegen</button><button type="button" class="ghost" id="mgBack">Terug</button></div><p class="result" id="mgMsg"></p></form>`);
    $('mgBack').onclick = () => mergeForm(d);
    $('mgF').onsubmit = async (e) => {
      e.preventDefault();
      // het toestel met een plaats op de kaart behouden; anders het geopende
      const keep = d.x == null && o.x != null ? o : d, drop = keep === d ? o : d;
      try {
        const upd = await api('POST', `/api/devices/${keep.id}/merge`, { drop: drop.id, name: new FormData(e.target).get('name') });
        state.devices = state.devices.filter((x) => x.id !== drop.id);
        closeModal(); replaceDevice(upd); await loadLinks(); renderAll(); select(upd.id);
        toast(`Samengevoegd tot ${upd.name}`);
      } catch (err) { $('mgMsg').className = 'result err'; $('mgMsg').textContent = err.message; }
    };
  }
  async function deleteDevice(d) {
    if (!confirm(`${d.name} verwijderen?\n\nHet toestel komt niet terug bij een volgende import of synchronisatie. Terugzetten kan via Instellingen › Opschonen.`)) return;
    try {
      await api('DELETE', `/api/devices/${d.id}`);
      state.devices = state.devices.filter((x) => x.id !== d.id);
      closeDetail(); await loadLinks(); renderAll(); toast(`${d.name} verwijderd`);
    } catch (e) { toast(e.message); }
  }

  function renderAll() {
    renderHeat();
    renderLinks();
    for (const lg of Object.values(state.layers)) lg.clearLayers();
    state.markers.clear();
    for (const d of state.devices) {
      if (d.x == null || d.floor_id !== state.floor.id) continue;
      if (!state.statusFilter.has(effSt(d))) continue;
      if (state.hiddenNets.has(netOf(d))) continue;
      if (inRackOnMap(d)) continue;
      const m = L.marker(toLL(d.x, d.y), { icon: markerIcon(d), draggable: state.editing, riseOnHover: true, title: d.name });
      m.bindTooltip(`${esc(d.name)} · ${esc(STATUS[effSt(d)] || 'Onbekend')}`, { direction: 'top', offset: [0, -16] });
      m.on('click', (e) => { L.DomEvent.stop(e); select(d.id); });
      m.on('dragend', () => moveDevice(d.id, fromLL(m.getLatLng())));
      m.addTo(state.layers[d.type] || state.layers.overig);
      state.markers.set(d.id, m);
    }
    renderRacks();
    for (const t of Object.keys(TYPES)) {
      if (state.visible.has(t)) map.addLayer(state.layers[t]); else map.removeLayer(state.layers[t]);
    }
    renderLayers(); renderStatus(); renderUnplaced(); renderNets();
  }

  function renderLayers() {
    const counts = {};
    for (const d of state.devices) counts[d.type] = (counts[d.type] || 0) + 1;
    $('layers').innerHTML = Object.entries(TYPES).filter(([t]) => counts[t]).map(([t, v]) =>
      `<button class="chip ${state.visible.has(t) ? 'on' : ''}" data-t="${t}" aria-pressed="${state.visible.has(t)}"><span class="sw" style="background:${v.color}"></span>${esc(v.label)} <span class="n">${counts[t]}</span></button>`).join('');
    $('layers').querySelectorAll('.chip').forEach((b) => { b.onclick = () => {
      const t = b.dataset.t;
      if (state.visible.has(t)) state.visible.delete(t); else state.visible.add(t);
      renderAll();
    }; });
  }

  function renderStatus() {
    const c = { online: 0, offline: 0, warning: 0, unknown: 0, ignored: 0 };
    for (const d of state.devices) c[effSt(d)]++;
    $('kpiOn').textContent = c.online; $('kpiOff').textContent = c.offline;
    $('statusFilter').innerHTML = Object.entries(STATUS).map(([k, l]) =>
      `<button class="chip ${state.statusFilter.has(k) ? 'on' : ''}" data-s="${k}">${stDot(k)}${l} <span class="n">${c[k]}</span></button>`).join('');
    $('statusFilter').querySelectorAll('.chip').forEach((b) => { b.onclick = () => {
      const k = b.dataset.s;
      if (state.statusFilter.has(k)) state.statusFilter.delete(k); else state.statusFilter.add(k);
      renderAll();
    }; });
  }

  function renderUnplaced() {
    const list = state.devices.filter((d) => d.x == null && !(d.type === 'switch' && state.rackOf?.get(d.id)));
    const racks = (state.rackMap || []).filter((r) => !r.pos);
    $('unplacedCount').textContent = list.length + racks.length;
    $('unplacedSection').classList.toggle('hidden', !list.length && !racks.length);
    $('unplaced').innerHTML = racks.map((r) => `<li draggable="${state.editing}" data-rack="${esc(r.rack)}"><span class="tbadge" style="background:var(--t-switch)">${RACK_SVG}</span><div><div>Rack ${esc(r.rack)}</div><div class="sub">${r.switches.length} switches · ${r.patch} patchpanelen</div></div></li>`).join('') + list.map((d) => `<li draggable="${state.editing}" data-id="${d.id}">${badge(d.type)}<div><div>${esc(d.name)}</div><div class="sub">${esc([d.gebouw && 'Blok ' + d.gebouw, d.locatie, d.switch_name && d.switch_name + ' p' + d.switch_port].filter(Boolean).join(' · '))}</div></div></li>`).join('');
    $('unplaced').querySelectorAll('li').forEach((li) => {
      li.onclick = () => (li.dataset.rack ? openRacks(li.dataset.rack) : select(Number(li.dataset.id)));
      li.ondragstart = (e) => { e.dataTransfer.setData('text/plain', li.dataset.rack ? 'rack:' + li.dataset.rack : li.dataset.id); li.classList.add('dragging'); };
      li.ondragend = () => li.classList.remove('dragging');
    });
  }

  function toggleBtn(id, key) {
    $(id).onclick = () => { state[key] = !state[key]; $(id).classList.toggle('on', state[key]); $(id).setAttribute('aria-pressed', state[key]); renderAll(); };
  }
  toggleBtn('tTraffic', 'showTraffic');
  toggleBtn('tLabels', 'showLabels');
  toggleBtn('tClients', 'showClients');
  toggleBtn('tLinks', 'showLinks');

  async function moveDevice(id, p) {
    try {
      const upd = await api('PATCH', `/api/devices/${id}`, { x: Math.round(p.x), y: Math.round(p.y), floor_id: state.floor.id });
      replaceDevice(upd);
      toast(`${upd.name} geplaatst${upd.room_code ? ' in ' + upd.room_code : ''}`);
      return upd;
    } catch (e) { toast(e.message); renderAll(); return null; }
  }
  function replaceDevice(upd) {
    const i = state.devices.findIndex((d) => d.id === upd.id);
    if (i >= 0) state.devices[i] = upd; else state.devices.push(upd);
    renderAll();
    if (state.selected === upd.id) showDevice(upd);
  }

  // ---------- bewerken + nieuw toestel ----------
  $('editBtn').onclick = () => {
    state.editing = !state.editing;
    $('editBtn').setAttribute('aria-pressed', state.editing);
    document.body.classList.toggle('editing', state.editing);
    renderAll();
    if (state.editing) { toast('Bewerken aan: sleep toestellen of voeg er een toe'); openAddPanel(); }
    else { addMode = false; map.getContainer().style.cursor = ''; closeDetail(); }
  };
  function openAddPanel() {
    state.selected = null;
    $('detailBody').innerHTML = `<h3>Bewerken</h3>
      <p class="muted">Sleep toestellen op de kaart of uit "Nog te plaatsen". Nieuw toestel toevoegen:</p>
      <form id="addForm" class="form">
        <label>Type<select name="type">${Object.entries(TYPES).map(([t, v]) => `<option value="${t}" ${t === 'switch' ? 'selected' : ''}>${esc(v.one)}</option>`).join('')}</select></label>
        <label>Naam<input name="name" required></label>
        <label>IP-adres<input name="ip"></label>
        <label>Model<input name="model"></label>
        <label>Rack (voor switches)<input name="rack" placeholder="bv. B012"></label>
        <button type="submit" class="primary">Verder: klik op de kaart</button>
      </form>
      <p class="muted small">Switches uit Aruba Central komen automatisch bij "Nog te plaatsen".</p>`;
    $('detail').classList.remove('hidden');
    $('addForm').onsubmit = (e) => {
      e.preventDefault();
      addMode = Object.fromEntries(new FormData(e.target));
      toast(`Klik op de kaart waar "${addMode.name}" moet komen`);
      map.getContainer().style.cursor = 'crosshair';
    };
  }
  async function addAt(p) {
    const data = addMode; addMode = false; map.getContainer().style.cursor = '';
    try {
      const d = await api('POST', '/api/devices', data);
      state.devices.push(d);
      const placed = await moveDevice(d.id, p);
      if (placed) select(placed.id);
    } catch (e) { toast(e.message); }
  }

  // ---------- detailpaneel ----------
  function select(id) {
    if (state.liveCam && state.liveCam !== id) stopLive();
    state.selected = id;
    const d = state.devices.find((x) => x.id === id);
    if (!d) return;
    state.selRack = null;
    const p = posOf(d);
    if (p && p.floor_id && p.floor_id !== state.floor.id) showFloor(p.floor_id); else renderAll();
    showDevice(d);
    if (p && p.floor_id === state.floor.id) {
      if (!state.visible.has(d.type)) { state.visible.add(d.type); renderAll(); }
      map.flyTo(toLL(p.x, p.y), Math.max(map.getZoom(), -0.5), { duration: 0.5 });
    }
  }

  function fmtMetric(k, v) {
    if (k === 'uptime_s') { const s = Number(v); return ['Uptime', s >= 86400 ? `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} u` : s >= 3600 ? `${Math.floor(s / 3600)} u ${Math.floor((s % 3600) / 60)} min` : `${Math.round(s / 60)} min`]; }
    if (/_pct$/.test(k)) return [k.replace(/_pct$/, '').replace(/_/g, ' ').replace(/^cpu$/, 'CPU').replace(/^./, (c) => c.toUpperCase()), `${Math.round(Number(v) * 10) / 10} %`];
    if (/_w$/.test(k)) return [k.replace(/_w$/, '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()), `${v} W`];
    return [k.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()), v];
  }

  // Kerncijfers bovenaan (verkeer en clients van AP's/switches)
  function liveBlock(d) {
    const tr = state.traffic.devices?.[d.id];
    const n = clientCount(d) || (Array.isArray(tr?.clients) ? tr.clients.length : tr?.clients) || 0;
    return `<div class="dkpi"><span class="k">Internet</span><b style="color:${tr?.bps ? rateColor(tr.bps) : 'var(--muted)'}">${tr?.bps ? fmtRate(tr.bps) : '0'}</b></div>
      <div class="dkpi"><span class="k">Clients</span><b>${n}</b></div>`;
  }

  function dtabsFor(d, hasOverview) {
    const t = [];
    if (d.type === 'camera') t.push(['beeld', 'Livebeeld']);
    else if (d.type === 'ap') t.push(['clients', 'Clients']);
    else if (hasOverview || !d.ip) t.push(['overzicht', 'Overzicht']);
    if (d.ip) t.push(['monitoring', 'Monitoring']);
    t.push(['gegevens', 'Gegevens']);
    return t;
  }

  function showDevice(d, keepExtras = false) {
    if (d.type === 'switch') return showSwitch(d, keepExtras);
    $('detail').classList.remove('wide');
    const hasOverview = Object.values(d.metrics || {}).some((v) => v != null && v !== '') || linksOf(d.id).length || d.notes;
    const tabs = dtabsFor(d, hasOverview);
    state.dtabs = state.dtabs || {};
    let tab = state.dtabs[d.type];
    if (!tabs.some(([k]) => k === tab)) tab = tabs[0][0];
    const rows = FIELDS.filter(([k]) => d[k]).map(([k, l]) => `<dt>${l}</dt><dd>${esc(d[k])}</dd>`).join('');
    const extra = Object.entries(d.extra || {}).filter(([k, v]) => v != null && v !== '' && typeof v !== 'object' && !['syno_id', 'tabblad', 'unifi_id', 'site_id', 'live_at', 'poort_aantal', 'aruba_naam', 'rack_volgorde'].includes(k))
      .map(([k, v]) => `<dt>${esc(k.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()))}</dt><dd>${esc(v)}</dd>`).join('');
    const metrics = Object.entries(d.metrics || {}).filter(([, v]) => v != null && v !== '')
      .map(([k, v]) => { const [l, val] = fmtMetric(k, v); return `<dt>${esc(l)}</dt><dd>${esc(val)}</dd>`; }).join('');
    const isSynoCam = d.type === 'camera' && d.extra?.syno_id;
    const canLive = d.type === 'camera' && state.me.can_view_cameras && (isSynoCam || d.ip);
    const link = d.ip && ['shelly', 'loxone', 'sma', 'modbus', 'ap'].includes(d.type) ? `<a class="weblink" href="http://${esc(d.ip)}" target="_blank" rel="noopener noreferrer">Webinterface openen ↗</a>` : '';
    const prev = keepExtras ? { snap: $('snapWrap')?.innerHTML, ports: $('portsWrap')?.innerHTML } : {};
    const keepClients = keepExtras && state.clientsFor === d.id ? $('clientsWrap')?.innerHTML : null;
    const links = linksOf(d.id);
    const linksHtml = links.length ? `<h2 class="sub">Verbonden met</h2><ul class="links">${links.map((l) => `<li data-dev="${l.other.id}">${stDot(l.other.status)}<span class="rdot" style="background:${(ROLES[l.kind === 'uplink' ? 'uplink' : typeRole(l.other.type)] || ROLES.overig).color}"></span>${esc(l.other.name)}${l.port ? ` <span class="muted small">poort ${esc(l.port)}</span>` : ''}${l.via.includes('live') ? '' : ' <span class="muted small">(Excel)</span>'}</li>`).join('')}</ul>` : '';
    const pane = (k, html) => `<div class="dpane ${k === tab ? '' : 'hidden'}" data-p="${k}">${html}</div>`;
    $('detailBody').innerHTML = `
      <div class="dhead">
        <h3>${badge(d.type)}${esc(d.name)}</h3>
        <div class="muted small">${esc((TYPES[d.type] || TYPES.overig).one)}${d.room_code ? ' · lokaal ' + esc(d.room_code) : (d.x != null ? '' : ' · nog niet geplaatst')}${d.floor_id ? ' · ' + esc(floorName(d.floor_id)) : ''}${d.ip ? ' · ' + esc(d.ip) : ''}</div>
        <div class="row">${statusPill(d)}
          ${d.status_source ? `<span class="muted small">via ${esc(d.status_source)}${d.last_seen ? ' · ' + esc(fmtTime(d.last_seen)) : ''}</span>` : ''}</div>
        ${['ap', 'switch'].includes(d.type) ? `<div class="dkpis" id="liveWrap">${liveBlock(d)}</div>` : ''}
      </div>
      <div class="dtabs">${tabs.map(([k, l]) => `<button data-t="${k}" class="${k === tab ? 'on' : ''}">${l}</button>`).join('')}</div>
      ${d.type === 'camera' ? pane('beeld', `
        <div class="row">${canLive ? '<button class="primary" id="aLive">Livebeeld</button>' : ''}${isSynoCam && state.me.can_view_cameras ? '<button class="ghost" id="aSnap">Snapshot</button>' : ''}</div>
        ${!state.me.can_view_cameras ? '<p class="muted small">Je hebt geen rechten om camerabeelden te zien.</p>' : ''}
        <div id="snapWrap">${prev.snap || ''}</div>`) : ''}
      ${d.type === 'ap' ? pane('clients', `<div id="clientsWrap">${keepClients || '<p class="muted small">Clients laden…</p>'}</div>`) : ''}
      ${tabs.some(([k]) => k === 'overzicht') ? pane('overzicht', `
        ${metrics ? `<h2 class="sub">Live waarden</h2><dl>${metrics}</dl>` : ''}
        ${linksHtml}
        ${d.notes ? `<div class="note">${esc(d.notes)}</div>` : ''}
        ${link}
        ${!metrics && !linksHtml && !d.notes && !link ? '<p class="muted small">Geen live waarden. Zie Monitoring of Gegevens.</p>' : ''}`) : ''}
      ${d.ip ? pane('monitoring', '<div id="monWrap"></div>') : ''}
      ${pane('gegevens', `
        ${d.auto_placed ? `<div class="note">Automatisch geplaatst op basis van de locatie in Excel. Klopt de plek?${isAdmin() ? ' Bevestig of versleep in Bewerken.' : ''}</div>` : ''}
        <dl>${rows}${extra}</dl>
        ${['camera', 'ap'].includes(d.type) ? `${metrics ? `<h2 class="sub">Live waarden</h2><dl>${metrics}</dl>` : ''}${linksHtml}${d.notes ? `<div class="note">${esc(d.notes)}</div>` : ''}${link}` : !tabs.some(([k]) => k === 'overzicht') ? link : ''}
        <div id="portsWrap">${prev.ports || ''}</div>
        ${isAdmin() ? `<div class="row">
          ${d.auto_placed ? '<button class="primary" id="aConfirm">Plaats bevestigen</button>' : ''}
          <button class="ghost" id="aEdit">Bewerken</button>
          <button class="ghost" id="aMerge">Samenvoegen…</button>
          ${d.x != null ? '<button class="ghost" id="aUnplace">Van kaart halen</button>' : ''}
          <button class="ghost danger-text" id="aDelete">Verwijderen</button>
        </div>` : ''}
        ${d.extra?.aliassen?.length ? `<p class="muted small">Ook bekend als: ${d.extra.aliassen.map(esc).join(', ')}</p>` : ''}`)}`;
    $('detail').classList.remove('hidden');
    $('detailBody').querySelectorAll('.dtabs button').forEach((b) => { b.onclick = () => {
      state.dtabs[d.type] = b.dataset.t;
      $('detailBody').querySelectorAll('.dtabs button').forEach((x) => x.classList.toggle('on', x === b));
      $('detailBody').querySelectorAll('.dpane').forEach((p) => p.classList.toggle('hidden', p.dataset.p !== b.dataset.t));
      if (b.dataset.t === 'monitoring') renderMon();
    }; });
    $('detailBody').querySelectorAll('ul.links [data-dev]').forEach((c) => { c.onclick = () => select(Number(c.dataset.dev)); });
    bindIgnore(d);
    if ($('aMerge')) $('aMerge').onclick = () => mergeForm(d);
    if ($('aDelete')) $('aDelete').onclick = () => deleteDevice(d);
    if (d.type === 'ap') { if (keepClients) bindClients(d); else loadClients(d); }
    if (d.ip) { if (keepExtras && state.mon?.id === d.id) renderMon(); else loadMon(d); }
    if ($('aLive')) {
      $('aLive').onclick = () => (state.liveCam === d.id ? stopLive() || ($('aLive').textContent = 'Livebeeld') : startLive(d));
      if (!keepExtras && tab === 'beeld') startLive(d);
    }
    if ($('aSnap')) $('aSnap').onclick = async () => {
      $('snapWrap').innerHTML = '<p class="muted small">Beeld ophalen…</p>';
      try {
        const r = await fetch(`/api/devices/${d.id}/snapshot`, { credentials: 'same-origin' });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Mislukt');
        const url = URL.createObjectURL(await r.blob());
        $('snapWrap').innerHTML = `<img class="snapshot" alt="Snapshot van ${esc(d.name)}" src="${url}"><p class="muted small">Opgevraagd ${new Date().toLocaleTimeString('nl-BE')}; deze opvraging wordt gelogd.</p>`;
      } catch (e) { $('snapWrap').innerHTML = `<p class="error small">${esc(e.message)}</p>`; }
    };
    if (!isAdmin()) return;
    if ($('aConfirm')) $('aConfirm').onclick = async () => replaceDevice(await api('PATCH', `/api/devices/${d.id}`, { confirm: true }));
    if ($('aUnplace')) $('aUnplace').onclick = async () => replaceDevice(await api('PATCH', `/api/devices/${d.id}`, { x: null }));
    $('aEdit').onclick = () => editDevice(d);
  }

  let modbusPresets = null;
  async function editDevice(d) {
    const f = (k, l) => `<label>${l}<input name="${k}" value="${esc(d[k])}"></label>`;
    const isModbus = ['modbus', 'sma'].includes(d.type);
    if (isModbus && !modbusPresets) {
      try { modbusPresets = (await api('GET', '/api/admin/integrations')).find((i) => i.id === 'modbus')?.presets || {}; } catch { modbusPresets = {}; }
    }
    $('detailBody').innerHTML = `<h3>${badge(d.type)}Bewerken</h3>
      <form id="editForm" class="form">
        ${f('name', 'Naam')}
        <label>Type<select name="type">${Object.entries(TYPES).map(([t, v]) => `<option value="${t}" ${t === d.type ? 'selected' : ''}>${esc(v.one)}</option>`).join('')}</select></label>
        ${f('ip', 'IP-adres (eventueel ip:poort)')}${f('model', 'Model')}${f('locatie', 'Locatie')}${f('rack', 'Rack')}${f('switch_name', 'Switch')}${f('switch_port', 'Switchpoort')}
        <label>Notities<textarea name="notes" rows="3">${esc(d.notes)}</textarea></label>
        ${isModbus ? `<label>Modbus-registers (JSON)
          <textarea name="modbus" class="code" rows="8" placeholder='[{"name":"Vermogen","address":30775,"type":"holding","datatype":"int32","unit":"W","unitId":3}]'>${esc(d.extra?.modbus ? JSON.stringify(d.extra.modbus, null, 1) : '')}</textarea></label>
          <label>Sjabloon invoegen<select id="preset"><option value="">Kies…</option>${Object.entries(modbusPresets).map(([k, p]) => `<option value="${esc(k)}">${esc(p.label)}</option>`).join('')}</select></label>` : ''}
        <div class="row"><button type="submit" class="primary">Opslaan</button><button type="button" class="ghost" id="eCancel">Annuleren</button>
          <button type="button" class="danger" id="eDelete">Verwijderen</button></div>
      </form>`;
    $('eCancel').onclick = () => showDevice(d);
    if ($('preset')) $('preset').onchange = (e) => { const p = modbusPresets[e.target.value]; if (p) e.target.form.modbus.value = JSON.stringify(p.registers, null, 1); };
    $('eDelete').onclick = async () => {
      if ($('eDelete').dataset.sure !== '1') { $('eDelete').dataset.sure = '1'; $('eDelete').textContent = 'Zeker? Klik opnieuw'; return; }
      await api('DELETE', `/api/devices/${d.id}`);
      state.devices = state.devices.filter((x) => x.id !== d.id); closeDetail(); renderAll(); toast('Verwijderd');
    };
    $('editForm').onsubmit = async (e) => {
      e.preventDefault();
      const body = Object.fromEntries(new FormData(e.target));
      if (isModbus) {
        const txt = body.modbus.trim();
        try { body.modbus = txt ? JSON.parse(txt) : null; } catch { toast('Registerlijst is geen geldige JSON'); return; }
      } else delete body.modbus;
      try { replaceDevice(await api('PATCH', `/api/devices/${d.id}`, body)); toast('Opgeslagen'); } catch (err) { toast(err.message); }
    };
  }

  function showRoom(r) {
    state.selected = null;
    const here = state.devices.filter((d) => d.room_code === r.code && d.floor_id === state.floor.id);
    const bps = here.reduce((a, d) => a + (state.traffic.devices?.[d.id]?.bps || 0), 0);
    $('detailBody').innerHTML = `<h3>${esc(r.code)}</h3>
      <div class="muted small">${esc(r.naam || '')}${r.opp ? ' · ' + esc(r.opp) : ''} · blok ${esc(r.gebouw)} · ${esc(state.floor.name)}</div>
      ${state.traffic.updated ? `<div class="bigrate"><span class="v" style="color:${rateColor(bps)}">${fmtRate(bps)}</span><span class="muted">internetverkeer in dit lokaal</span></div>` : ''}
      <h2 class="sub">Toestellen (${here.length})</h2>
      <ul class="list">${here.map((d) => `<li data-id="${d.id}">${stDot(d.status)}${badge(d.type)}${esc(d.name)}</li>`).join('') || '<li class="muted">Geen</li>'}</ul>`;
    $('detailBody').querySelectorAll('li[data-id]').forEach((li) => { li.onclick = () => select(Number(li.dataset.id)); });
    $('detail').classList.remove('hidden');
    renderAll();
  }

  function stopLive() { const i = $('liveImg'); if (i) { i.removeAttribute('src'); i.remove(); } state.liveCam = null; }
  function closeDetail() { stopLive(); $('detail').classList.add('hidden'); $('detail').classList.remove('wide'); if (state.selected != null) { state.selected = null; renderAll(); } }
  $('detailClose').onclick = closeDetail;

  // ---------- zoeken ----------
  $('search').addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    const box = $('searchResults');
    if (!q) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    const hay = (d) => [d.name, d.ip, d.mac, d.serial, d.locatie, d.room_code, d.switch_name, d.rack, d.merk, d.model, d.functie].join(' ').toLowerCase();
    const score = (d) => (d.name.toLowerCase() === q ? 0 : d.name.toLowerCase().includes(q) ? 1 : 2);
    const devs = state.devices.filter((d) => hay(d).includes(q)).sort((x, y) => score(x) - score(y)).slice(0, 25);
    const rooms = state.floors.flatMap((f) => f.rooms.map((r) => ({ ...r, floor: f.id }))).filter((r) => `${r.code} ${r.naam}`.toLowerCase().includes(q)).slice(0, 8);
    box.innerHTML = devs.map((d) => `<li data-id="${d.id}">${stDot(d.status)}${badge(d.type)}<div><div>${esc(d.name)}</div><div class="sub">${esc([d.ip, d.room_code || (d.x != null ? floorName(d.floor_id) : 'niet geplaatst')].filter(Boolean).join(' · '))}</div></div></li>`).join('')
      + rooms.map((r) => `<li data-room="${esc(r.code)}" data-floor="${esc(r.floor)}"><span class="tbadge" style="background:#8b98a9">⌂</span><div><div>${esc(r.code)}</div><div class="sub">${esc([r.naam, floorName(r.floor)].filter(Boolean).join(' · '))}</div></div></li>`).join('')
      || (isAdmin() && q.length >= 3 ? '' : '<li class="muted">Niets gevonden</li>');
    box.classList.remove('hidden');
    if (isAdmin() && q.length >= 3) searchPeople(q);
    box.querySelectorAll('li[data-id], li[data-room]').forEach((li) => { li.onclick = () => {
      box.classList.add('hidden'); $('search').value = '';
      if (li.dataset.id) return select(Number(li.dataset.id));
      if (li.dataset.floor !== state.floor.id) showFloor(li.dataset.floor);
      const r = state.floor.rooms.find((x) => x.code === li.dataset.room);
      map.flyTo(toLL(r.x, r.y), Math.max(map.getZoom(), -0.75), { duration: 0.5 });
      showRoom(r);
    }; });
  });
  document.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') { e.preventDefault(); $('search').focus(); }
    if (e.key === 'Escape') {
      if (!$('modal').classList.contains('hidden')) closeModal();
      else if (!$('racks').classList.contains('hidden')) $('racks').classList.add('hidden');
      else { $('searchResults').classList.add('hidden'); closeDetail(); }
    }
  });

  // ---------- switches en patchkasten ----------
  const portKind = (label) => (/^ap/i.test(label || '') ? 't-ap' : /^cam/i.test(label || '') ? 't-camera' : /^(sw|blok|switch|uplink)/i.test(label || '') ? 't-switch' : '');
  const portCount = (s, live) => {
    const liveMax = Math.max(0, ...((live || []).map((p) => parseInt(String(p.port).split('/').pop(), 10)).filter((x) => Number.isFinite(x) && x <= 96)));
    if (liveMax || s.extra?.poort_aantal) return Math.max(liveMax, Number(s.extra?.poort_aantal) || 0);
    const m = /\b(8|12|16|24|48)\s*(?:p|g|port)/i.exec(`${s.model || ''}`);
    const fromModel = m ? Number(m[1]) : 0;
    const maxLabel = Math.max(0, ...((s.extra?.poorten || []).map((p) => parseInt(p.poort, 10)).filter(Number.isFinite)));
    const n = Math.max(fromModel, maxLabel);
    return !n ? 24 : n <= 12 ? 12 : n <= 24 ? 24 : 48;
  };
  const portNr = (p) => String(parseInt(String(p).split('/').pop(), 10));

  // Alle poorten van een switch samen: label en locatie uit Excel, gekoppeld toestel, live status uit Aruba
  function switchPorts(s, live) {
    live = live || s.extra?.live_ports;
    const n = portCount(s, live);
    const labels = new Map((s.extra?.poorten || []).map((p) => [portNr(p.poort), p]));
    const names = [s.name, s.extra?.excel_naam].filter(Boolean);
    const devs = new Map(state.devices.filter((d) => names.includes(d.switch_name) && d.switch_port).map((d) => [portNr(d.switch_port), d]));
    const liveMap = new Map((live || []).map((p) => [portNr(p.port), p]));
    return Array.from({ length: n }, (_, i) => {
      const nr = String(i + 1);
      const lv = liveMap.get(nr);
      return { nr, lab: labels.get(nr), dev: devs.get(nr) || (lv?.buur ? deviceByName(lv.buur) : null), live: lv };
    });
  }

  function cellHtml(p) {
    const { nr, lab, dev, live } = p;
    const role = portRole(p);
    const up = live && /up/i.test(live.status);
    const cls = ['cell', !lab && !dev && !up ? 'empty' : '', role ? 'role' : '', dev ? 'has-dev' : '', live ? (up ? 'up' : 'down') : ''].join(' ');
    const tip = [`Poort ${nr}`, role && ROLES[role].label, lab && `${lab.label}${lab.locatie ? ' · ' + lab.locatie : ''}`, dev && `${dev.name} (${STATUS[dev.status] || 'onbekend'})`,
      live && `Live: ${live.status}${live.vlan ? ' · VLAN ' + live.vlan : ''}${live.poe ? ' · PoE ' + live.poe + ' W' : ''}${live.buur ? ' · ' + live.buur : ''}`].filter(Boolean).join('\n');
    const l1 = lab?.label || dev?.name || (live?.buur ? String(live.buur).replace(/^VTIKOBA_/i, '') : '');
    return `<div class="${cls}" ${role ? `style="--rc:${ROLES[role].color}"` : ''} ${dev ? `data-dev="${dev.id}"` : ''} title="${esc(tip)}"><span class="nr">${nr}${live?.vlan ? `<em class="vl">${esc(String(live.vlan).split(',')[0])}</em>` : ''}${dev ? stDot(dev.status) : ''}</span>
      <span class="l1">${esc(l1)}</span><span class="l2">${esc(lab?.locatie || dev?.room_code || '')}</span></div>`;
  }

  // Frontpaneel zoals in de Excel: oneven poorten boven, even poorten onder
  function switchFront(s, live) {
    const ports = switchPorts(s, live);
    return `<div class="swp" style="--cols:${Math.ceil(ports.length / 2)}">${ports.map(cellHtml).join('')}</div>`;
  }

  function patchFront(p) {
    const ports = p.ports || [];
    return `<div class="pp" style="--cols:${Math.max(12, ports.length)}">${ports.map((x) => `<div class="cell ${!x.label && !x.label2 ? 'empty' : 'role'}" ${labelRole(x.label) ? `style="--rc:${ROLES[labelRole(x.label)].color}"` : ''} title="${esc(`Poort ${x.poort}${x.label ? ' · ' + x.label : ''}${x.label2 ? ' · ' + x.label2 : ''}`)}">
      <span class="nr">${x.poort}</span><span class="l1">${esc(x.label || '')}</span><span class="l2">${esc(x.label2 || '')}</span></div>`).join('')}</div>`;
  }

  function bindCells(root) {
    root.querySelectorAll('[data-dev]').forEach((c) => { c.onclick = () => { $('racks').classList.add('hidden'); select(Number(c.dataset.dev)); }; });
  }

  // Uitgebreid detailpaneel voor een switch
  async function showSwitch(d, keep) {
    $('detail').classList.add('wide');
    const ports = switchPorts(d);
    const used = ports.filter((p) => p.dev || (p.live ? /up/i.test(p.live.status) : p.lab)).length;
    const aps = ports.filter((p) => portRole(p) === 'ap').length;
    const cams = ports.filter((p) => portRole(p) === 'camera').length;
    const tr = state.traffic.devices?.[d.id];
    const m = d.metrics || {};
    const fields = [['IP-adres', d.ip], ['Model', d.model], ['Serienummer', d.serial], ['MAC', d.mac], ['Firmware', d.extra?.firmware], ['Rack', d.rack],
      ['Lokaal', d.room_code], ['Uptime', m.uptime_s ? `${Math.floor(m.uptime_s / 86400)} d ${Math.floor((m.uptime_s % 86400) / 3600)} u` : null], ['PoE-verbruik', m.poe_w != null ? `${m.poe_w} W` : null],
      ['Site', d.extra?.site], ['Groep', d.extra?.groep]].filter(([, v]) => v);
    $('detailBody').innerHTML = `
      <h3>${badge('switch')}${esc(d.name)}</h3>
      <div class="row" style="margin-top:4px">${statusPill(d)}
        ${d.status_source ? `<span class="muted small">via ${esc(d.status_source)}${d.last_seen ? ', gezien ' + esc(fmtTime(d.last_seen)) : ''}</span>` : ''}</div>
      <div class="stats">
        <div class="stat"><b>${used}/${ports.length}</b><span>poorten in gebruik</span></div>
        <div class="stat"><b>${aps}</b><span>access points</span></div>
        <div class="stat"><b>${clientCount(d) || '–'}</b><span>clients</span></div>
        <div class="stat"><b style="color:${tr ? rateColor(tr.bps) : 'inherit'}">${tr ? fmtRate(tr.bps) : '–'}</b><span>internetverkeer${cams ? ` · ${cams} camera's` : ''}</span></div>
      </div>
      <h2 class="sub">Frontpaneel ${d.serial ? '<span id="liveState" class="muted small">live status ophalen…</span>' : '<span class="muted small">(live status na synchronisatie met Aruba)</span>'}</h2>
      <div id="swFront">${switchFront(d)}</div>${roleLegend()}
      <dl>${fields.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
      <h2 class="sub">Poorten</h2>
      <div style="max-height:300px;overflow:auto"><table class="mini" id="swTable"></table></div>
      <div class="row"><button class="ghost" id="aRack">In patchkast tonen</button>
        ${d.ip ? `<a href="http://${esc(d.ip)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">Webinterface openen</a>` : ''}</div>
      ${isAdmin() ? `<div class="row">${d.auto_placed ? '<button class="primary" id="aConfirm">Plaats bevestigen</button>' : ''}<button class="ghost" id="aEdit">Bewerken</button>
        <button class="ghost" id="aMerge">Samenvoegen…</button>${d.x != null ? '<button class="ghost" id="aUnplace">Van kaart halen</button>' : ''}<button class="ghost danger-text" id="aDelete">Verwijderen</button></div>` : ''}`;
    const table = (live) => {
      const rows = switchPorts(d, live).filter((p) => p.lab || p.dev || p.live);
      $('swTable').innerHTML = `<tr><th>Poort</th><th>Label (Excel)</th><th>Locatie</th><th>Toestel</th><th>Live</th></tr>${rows.map((p) =>
        `<tr class="${p.dev ? 'click' : ''}" ${p.dev ? `data-dev="${p.dev.id}"` : ''}><td><span class="rdot" style="background:${(ROLES[portRole(p)] || { color: 'transparent' }).color}"></span>${p.nr}</td><td>${esc(p.lab?.label || '')}</td><td>${esc(p.lab?.locatie || p.dev?.room_code || '')}</td>
        <td>${p.dev ? `${stDot(p.dev.status)} ${esc(p.dev.name)}` : ''}</td><td class="small">${p.live ? esc([p.live.status, p.live.vlan && 'VLAN ' + p.live.vlan, p.live.poe && p.live.poe + ' W', p.live.buur].filter(Boolean).join(' · ')) : ''}</td></tr>`).join('')}`;
      bindCells($('swTable')); bindCells($('swFront'));
    };
    table();
    $('detail').classList.remove('hidden');
    $('aRack').onclick = () => openRacks(d.id);
    bindIgnore(d);
    if (isAdmin()) {
      $('aMerge').onclick = () => { $('detail').classList.remove('wide'); mergeForm(d); };
      $('aDelete').onclick = () => deleteDevice(d);
      if ($('aConfirm')) $('aConfirm').onclick = async () => replaceDevice(await api('PATCH', `/api/devices/${d.id}`, { confirm: true }));
      if ($('aUnplace')) $('aUnplace').onclick = async () => replaceDevice(await api('PATCH', `/api/devices/${d.id}`, { x: null }));
      $('aEdit').onclick = () => { $('detail').classList.remove('wide'); editDevice(d); };
    }
    if (d.serial) {
      try {
        const live = keep && state.livePorts?.id === d.id ? state.livePorts.ports : await api('GET', `/api/devices/${d.id}/ports`);
        state.livePorts = { id: d.id, ports: live };
        d.extra = { ...(d.extra || {}), live_ports: live };
        if (state.selected !== d.id) return;
        $('swFront').innerHTML = switchFront(d, live); table(live);
        $('liveState').textContent = `live status van ${new Date().toLocaleTimeString('nl-BE')}`;
      } catch (e) { if ($('liveState')) $('liveState').textContent = `live status niet beschikbaar: ${e.message}`; }
    }
  }

  // ---------- patchkasten ----------
  $('racksBtn').onclick = () => openRacks();
  $('monBtn').onclick = () => openMonitor();
  $('monClose').onclick = () => { $('monitor').classList.add('hidden'); clearInterval(monTimer); };
  $('racksClose').onclick = async () => { $('racks').classList.add('hidden'); state.selRack = null; await loadRackMap(); renderAll(); };
  let racksCache = null, rackShown = null;
  async function openRacks(focusId) {
    $('racks').classList.remove('hidden');
    $('racksBody').innerHTML = '<p class="muted">Laden…</p>';
    try { racksCache = await api('GET', '/api/racks'); } catch (e) { $('racksBody').innerHTML = `<p class="error">${esc(e.message)}</p>`; return; }
    const focusRack = typeof focusId === 'string' ? racksCache.find((r) => r.rack === focusId) : focusId && racksCache.find((r) => r.switches.some((s) => s.id === focusId));
    if (typeof focusId === 'string') focusId = null;
    rackShown = focusRack?.rack || (racksCache.some((r) => r.rack === rackShown) ? rackShown : racksCache[0]?.rack);
    $('rackTabs').innerHTML = racksCache.map((r) => `<button class="chip ${r.rack === rackShown ? 'on' : ''}" data-r="${esc(r.rack)}">${esc(r.rack)} <span class="n">${r.switches.length} sw · ${r.units.filter((u) => u.kind === 'patch').length} patch</span></button>`).join('')
      + (isAdmin() ? '<button class="chip" id="rackNew">+ Nieuw rack</button>' : '');
    $('rackTabs').querySelectorAll('[data-r]').forEach((b) => { b.onclick = () => { rackShown = b.dataset.r; drawRack(); $('rackTabs').querySelectorAll('[data-r]').forEach((x) => x.classList.toggle('on', x.dataset.r === rackShown)); }; });
    if ($('rackNew')) $('rackNew').onclick = () => rackForm();
    if (!racksCache.length) { $('racksBody').innerHTML = '<p class="muted">Nog geen racks. Maak er een aan, importeer de netwerk-Excel of synchroniseer Aruba Central.</p>'; return; }
    drawRack(focusId);
  }

  function rackForm(r) {
    const m = r?.meta || {};
    openModal(`<h2>${r ? 'Rack bewerken' : 'Nieuw rack'}</h2>
      <form id="rackF" class="form" style="max-width:420px">
        <label>Naam<input name="name" required maxlength="60" value="${esc(r?.rack || '')}" placeholder="bv. B012"></label>
        <label>Lokaal (code op de kaart)<input name="room_code" maxlength="60" value="${esc(m.room_code || '')}"></label>
        <label>Opmerking<input name="note" maxlength="60" value="${esc(m.note || '')}"></label>
        <div class="row"><button class="primary">${r ? 'Opslaan' : 'Aanmaken'}</button></div><p id="rackMsg" class="result"></p>
      </form>`);
    $('rackF').onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      try {
        if (r) await api('PUT', `/api/racks/${encodeURIComponent(r.rack)}`, f); else await api('POST', '/api/racks', f);
        rackShown = f.name; closeModal(); state.devices = await api('GET', '/api/devices'); openRacks();
      } catch (err) { $('rackMsg').className = 'result err'; $('rackMsg').textContent = err.message; }
    };
  }

  function patchForm(rack, p) {
    const ports = p?.ports || [];
    const n = ports.length || 24;
    const portInputs = (cnt) => Array.from({ length: cnt }, (_, i) => {
      const x = ports.find((q) => Number(q.poort) === i + 1) || {};
      return `<label>Poort ${i + 1}<input data-p="${i + 1}" data-k="label" value="${esc(x.label || '')}" placeholder="label"><input data-p="${i + 1}" data-k="label2" value="${esc(x.label2 || '')}" placeholder="2e regel"></label>`;
    }).join('');
    openModal(`<h2>${p ? 'Patchpaneel bewerken' : 'Patchpaneel toevoegen'} <span class="muted small">${esc(rack)}</span></h2>
      <form id="ppF" class="form">
        <div class="row"><label>Naam<input name="name" required maxlength="60" value="${esc(p?.name || 'patch' + ((racksCache.find((r) => r.rack === rack)?.units.filter((u) => u.kind === 'patch').length || 0) + 1))}"></label>
        <label>Aantal poorten<input name="poorten" type="number" min="1" max="48" value="${n}"></label></div>
        <p class="muted small">Tip: begin een label met AP, CAM, SW of Meter voor de juiste kleur.</p>
        <div class="pp-edit" id="ppPorts">${portInputs(n)}</div>
        <div class="row"><button class="primary">Opslaan</button></div><p id="ppMsg" class="result"></p>
      </form>`);
    $('ppF').poorten.onchange = (e) => {
      const cur = collect(); ports.splice(0, ports.length, ...cur);
      $('ppPorts').innerHTML = portInputs(Math.min(48, Math.max(1, Number(e.target.value) || 24)));
    };
    function collect() {
      const map = new Map();
      $('ppPorts').querySelectorAll('input[data-p]').forEach((i) => { const o = map.get(i.dataset.p) || { poort: Number(i.dataset.p) }; o[i.dataset.k] = i.value; map.set(i.dataset.p, o); });
      return [...map.values()];
    }
    $('ppF').onsubmit = async (e) => {
      e.preventDefault();
      const body = { name: e.target.name.value, poorten: Number(e.target.poorten.value), ports: collect() };
      try {
        if (p) await api('PUT', `/api/patchpanels/${p.id}`, body);
        else { const r = await api('POST', `/api/racks/${encodeURIComponent(rack)}/patchpanels`, body); await api('PUT', `/api/patchpanels/${r.id}`, body); }
        closeModal(); openRacks();
      } catch (err) { $('ppMsg').className = 'result err'; $('ppMsg').textContent = err.message; }
    };
  }

  function addSwitchForm(rack) {
    const sws = state.devices.filter((d) => d.type === 'switch' && d.rack !== rack).sort((a, b) => a.name.localeCompare(b.name));
    openModal(`<h2>Switch toevoegen aan ${esc(rack)}</h2>
      ${sws.length ? `<div class="list">${sws.map((d) => `<button class="row-btn" data-id="${d.id}">${stDot(d.status)} <b>${esc(d.name)}</b> <span class="muted small">${esc([d.ip, d.model, d.rack ? 'nu in ' + d.rack : 'niet in een rack'].filter(Boolean).join(' · '))}</span></button>`).join('')}</div>`
        : '<p class="muted">Alle switches zitten al in dit rack.</p>'}`);
    $('modalBody').querySelectorAll('[data-id]').forEach((b) => { b.onclick = async () => {
      try { await api('PUT', `/api/racks/${encodeURIComponent(rack)}/switches/${b.dataset.id}`); state.devices = await api('GET', '/api/devices'); closeModal(); openRacks(); }
      catch (e) { toast(e.message); }
    }; });
  }

  async function rackAct(act, r, u) {
    const enc = encodeURIComponent(r.rack);
    try {
      if (act === 'up' || act === 'down') {
        const units = r.units.map((x) => ({ kind: x.kind, id: x.id }));
        const i = r.units.indexOf(u), j = act === 'up' ? i - 1 : i + 1;
        if (j < 0 || j >= units.length) return;
        [units[i], units[j]] = [units[j], units[i]];
        await api('PUT', `/api/racks/${enc}/order`, { units });
      } else if (act === 'rm') {
        if (u.kind === 'patch') { if (!confirm(`Patchpaneel "${u.name}" verwijderen?`)) return; await api('DELETE', `/api/patchpanels/${u.id}`); }
        else await api('PUT', `/api/racks/${encodeURIComponent('Niet toegewezen')}/switches/${u.id}`);
      } else if (act === 'edit') return patchForm(r.rack, u);
      else if (act === 'move') return addSwitchForm(r.rack);
      state.devices = await api('GET', '/api/devices');
      openRacks();
    } catch (e) { toast(e.message); }
  }

  function drawRack(focusId) {
    const r = racksCache.find((x) => x.rack === rackShown);
    if (!r) return;
    const adm = isAdmin();
    const tools = (u, i) => adm ? `<span class="unit-tools">
      ${r.unassigned ? '' : `<button class="ghost small" data-a="up" data-i="${i}" ${i === 0 ? 'disabled' : ''} title="Omhoog">↑</button><button class="ghost small" data-a="down" data-i="${i}" ${i === r.units.length - 1 ? 'disabled' : ''} title="Omlaag">↓</button>`}
      ${u.kind === 'patch' ? `<button class="ghost small" data-a="edit" data-i="${i}">Bewerken</button>` : ''}
      ${r.unassigned ? '' : `<button class="ghost small" data-a="rm" data-i="${i}" title="${u.kind === 'patch' ? 'Verwijderen' : 'Uit rack halen'}">✕</button>`}</span>` : '';
    const unitHtml = (u, i) => {
      if (u.kind === 'patch') return `<div class="unit"><div class="unit-head"><span class="unit-kind">Patchpaneel</span><span class="nm">${esc(u.name)}</span>${u.label2Name ? `<span class="muted small">2e regel: ${esc(u.label2Name)}</span>` : ''}<span style="margin-left:auto"></span>${tools(u, i)}</div>${patchFront(u)}</div>`;
      const s = r.switches.find((x) => x.id === u.id) || {};
      const sd = state.devices.find((x) => x.id === s.id) || s;
      const bps = state.traffic.devices?.[s.id]?.bps || 0;
      return `<div class="unit ${focusId === s.id ? 'focus' : ''}" data-sw="${s.id}"><div class="unit-head"><span class="unit-kind swk">Switch</span>${stDot(sd.status)}<span class="nm" data-sel="${s.id}">${esc(s.name)}</span>
        <span class="muted small">${esc([s.extra?.excel_naam && s.extra.excel_naam !== s.name ? 'Excel: ' + s.extra.excel_naam : '', s.model, s.ip].filter(Boolean).join(' · '))}</span>${bps ? `<span class="mbps" style="color:${rateColor(bps)};font-weight:700">${fmtRate(bps)}</span>` : ''}
        <span style="margin-left:auto"></span>${s.serial ? `<button class="ghost small" data-live="${s.id}">Live poorten</button>` : ''}${tools(u, i)}</div>${switchFront(sd)}</div>`;
    };
    const m = r.meta || {};
    $('racksBody').innerHTML = `
      ${adm ? `<div class="rack-tools">${r.unassigned ? '<span class="muted">Switches die nog in geen rack zitten. Open een rack en kies "Switch toevoegen".</span>'
        : `<button class="primary" id="rkSw">+ Switch</button><button class="ghost" id="rkPp">+ Patchpaneel</button><button class="ghost" id="rkEd">Rack bewerken</button>${(state.rackMap || []).find((x) => x.rack === r.rack)?.pos?.placed ? '<button class="ghost" id="rkOff">Van de kaart halen</button>' : '<span class="muted small">Plaatsen: zet Bewerken aan en sleep het rack op de kaart (of uit "Nog te plaatsen").</span>'}<button class="ghost" id="rkDel">Rack verwijderen</button>`}</div>` : ''}
      <section class="cabinet"><h3>${esc(r.rack)} <span class="count">${r.units.length} eenheden${m.room_code ? ' · lokaal ' + esc(m.room_code) : ''}${m.note ? ' · ' + esc(m.note) : ''}</span></h3>
      ${r.units.map(unitHtml).join('') || '<p class="muted" style="padding:12px">Leeg rack. Voeg een switch of patchpaneel toe.</p>'}</section>
      ${roleLegend()}`;
    bindCells($('racksBody'));
    $('racksBody').querySelectorAll('[data-sel]').forEach((p) => { p.onclick = () => { $('racks').classList.add('hidden'); select(Number(p.dataset.sel)); }; });
    $('racksBody').querySelectorAll('[data-a]').forEach((b) => { b.onclick = () => rackAct(b.dataset.a, r, r.units[Number(b.dataset.i)]); });
    if ($('rkSw')) {
      $('rkSw').onclick = () => addSwitchForm(r.rack);
      $('rkPp').onclick = () => patchForm(r.rack);
      $('rkEd').onclick = () => rackForm(r);
      if ($('rkOff')) $('rkOff').onclick = () => { $('racks').classList.add('hidden'); moveRack(r.rack, null); };
      $('rkDel').onclick = async () => {
        if (!confirm(`Rack "${r.rack}" verwijderen? Switches gaan naar "Niet toegewezen", patchpanelen worden gewist.`)) return;
        try { await api('DELETE', `/api/racks/${encodeURIComponent(r.rack)}`); rackShown = null; state.devices = await api('GET', '/api/devices'); openRacks(); } catch (e) { toast(e.message); }
      };
    }
    $('racksBody').querySelectorAll('[data-live]').forEach((b) => { b.onclick = async () => {
      b.textContent = 'Ophalen…';
      try {
        const id = Number(b.dataset.live);
        const live = await api('GET', `/api/devices/${id}/ports`);
        const sd = state.devices.find((x) => x.id === id);
        sd.extra = { ...(sd.extra || {}), live_ports: live };
        const unit = $('racksBody').querySelector(`[data-sw="${id}"]`);
        unit.querySelector('.swp').outerHTML = switchFront(sd, live);
        bindCells(unit);
        b.textContent = 'Bijgewerkt';
      } catch (e) { b.textContent = 'Fout'; toast(e.message); }
    }; });
    if (focusId) $('racksBody').querySelector(`[data-sw="${focusId}"]`)?.scrollIntoView({ block: 'center' });
  }

  // ---------- modals ----------
  function openModal(html) { $('modalBody').innerHTML = html; $('modal').classList.remove('hidden', 'wide', 'client'); }
  function closeModal() { $('modal').classList.add('hidden'); $('modalBody').innerHTML = ''; }
  $('modalClose').onclick = closeModal;
  $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) closeModal(); });

  $('accountBtn').onclick = () => {
    if (state.me.is_system) {
      openModal('<h2>Noodtoegang</h2><p>Je bent aangemeld met het masterwachtwoord. Maak via Instellingen › Gebruikers een gewoon beheerdersaccount aan of reset er een, en meld daarna af.</p>');
      return;
    }
    openModal(`<h2>Mijn account</h2>
      <p class="muted">${esc(state.me.username)} · ${isAdmin() ? 'beheerder' : 'kijker'}${state.me.can_view_cameras ? ' · mag camerabeelden zien' : ''}</p>
      <form id="pwForm" class="form" style="max-width:420px">
        <label>Huidig wachtwoord<input type="password" name="current" required autocomplete="current-password"></label>
        <label>Nieuw wachtwoord<input type="password" name="password" required autocomplete="new-password"></label>
        <label>Herhaal nieuw wachtwoord<input type="password" name="password2" required autocomplete="new-password"></label>
        <div class="row"><button type="submit" class="primary">Wachtwoord wijzigen</button></div>
        <p class="muted small">Daarna word je op alle andere toestellen afgemeld.</p>
        <p id="pwMsg" class="result"></p>
      </form>`);
    $('pwForm').onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      const m = $('pwMsg');
      if (f.password !== f.password2) { m.className = 'result err'; m.textContent = 'Wachtwoorden komen niet overeen'; return; }
      try { await api('POST', '/api/me/password', { current: f.current, password: f.password }); m.className = 'result ok'; m.textContent = 'Wachtwoord gewijzigd'; e.target.reset(); }
      catch (err) { m.className = 'result err'; m.textContent = err.message; }
    };
  };

  // ---------- instellingen ----------
  $('settingsBtn').onclick = () => openSettings('overview');
  const TABS = { overview: ['Overzicht', '◎'], integrations: ['Koppelingen', '⇄'], data: ['Importeren', '⤓'], cleanup: ['Opschonen', '⧉'], general: ['Algemeen', '⚙'], users: ['Gebruikers', '👤'], audit: ['Audit log', '☰'] };
  function openSettings(tab, focus) {
    openModal(`<div class="set-layout"><nav class="set-nav"><h2>Instellingen</h2>${Object.entries(TABS).map(([k, [l, i]]) => `<button data-tab="${k}" class="${k === tab ? 'on' : ''}"><span class="ico">${i}</span>${l}</button>`).join('')}</nav><div id="tabBody" class="set-body"></div></div>`);
    $('modal').classList.add('wide');
    $('modalBody').querySelectorAll('.set-nav button').forEach((b) => { b.onclick = () => openSettings(b.dataset.tab); });
    ({ overview: tabOverview, integrations: tabIntegrations, general: tabGeneral, users: tabUsers, data: tabData, cleanup: tabCleanup, audit: tabAudit })[tab](focus);
  }

  function fieldInput(f, v) {
    const ph = f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : '';
    if (f.type === 'bool') return `<label class="chk"><input type="checkbox" name="${f.key}" ${v ? 'checked' : ''}>${esc(f.label)}</label>`;
    if (f.type === 'secret') return `<label>${esc(f.label)} ${v?.set ? '<span class="pill">ingesteld</span>' : ''}<input type="password" name="${f.key}" autocomplete="new-password" placeholder="${v?.set ? 'Leeg laten = ongewijzigd' : ''}"></label>`;
    if (f.type === 'select') return `<label>${esc(f.label)}<select name="${f.key}">${(f.options || []).map(([k, l]) => `<option value="${esc(k)}" ${String(v) === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
    return `<label>${esc(f.label)}<input name="${f.key}" type="${f.type === 'number' ? 'number' : 'text'}" value="${esc(v)}"${ph}></label>`;
  }

  const INT_GROUPS = [
    ['Netwerk', ['aruba', 'unifi']], ['Firewall en verkeer', ['barracuda']], ["Camera's", ['synology', 'camdirect']],
    ['Gebouwbeheer', ['shelly', 'loxone', 'modbus']], ['Meldingen', ['meldingen']],
  ];
  const intState = (i) => (!i.enabled ? ['uit', 'Uit'] : i.last_error ? ['err', 'Fout'] : i.last_ok || i.noSync ? ['ok', 'Actief'] : ['warn', 'Nog niet gesynchroniseerd']);

  async function tabOverview() {
    const [list, es, mon, dups] = await Promise.all([api('GET', '/api/admin/integrations'), api('GET', '/api/entra/status').catch(() => ({})), api('GET', '/api/monitor').catch(() => null), api('GET', '/api/admin/duplicates').catch(() => [])]);
    const on = list.filter((i) => i.enabled);
    const errs = on.filter((i) => intState(i)[0] === 'err');
    const card = (title, value, sub, cls, go, focus) => `<button class="ov-card ${cls}" data-go="${go}" ${focus ? `data-focus="${focus}"` : ''}><span class="t">${title}</span><b>${value}</b><span class="s">${sub}</span></button>`;
    $('tabBody').innerHTML = `<h3 class="set-title">Overzicht</h3>
      <div class="ov-grid">
        ${card('Koppelingen', `${on.length} actief`, errs.length ? `${errs.length} met een fout: ${errs.map((i) => esc(i.name)).join(', ')}` : 'Geen fouten', errs.length ? 'bad' : 'good', 'integrations')}
        ${card('Entra-toestellen', es.at ? `${es.count}` : 'Niet ingelezen', es.at ? `ingelezen ${es.age_days === 0 ? 'vandaag' : es.age_days + ' dagen geleden'}${es.age_days >= 7 ? ' · tijd voor een nieuwe export' : ''}` : 'Lees de CSV-export in om eigenaars te zien', !es.at || es.age_days >= 7 ? 'warn' : 'good', 'data', 'entra')}
        ${mon ? card('Monitoring', `${mon.counts.down || 0} niet bereikbaar`, `${mon.counts.up || 0} in orde · ${mon.counts.warning || 0} waarschuwing${mon.enabled ? '' : ' · staat uit'}`, mon.counts.down ? 'bad' : mon.counts.warning ? 'warn' : 'good', 'general', 'monitor') : ''}
        ${card('Toestellen', state.devices.length, `${state.devices.filter((d) => d.x == null).length} nog niet op de kaart · ${state.devices.filter((d) => d.ignored).length} genegeerd`, 'neutral', 'data', 'excel')}
        ${card('Mogelijke dubbels', dups.length, dups.length ? 'Nakijken en samenvoegen' : 'Geen voorstellen', dups.length ? 'warn' : 'good', 'cleanup')}
      </div>
      <h4 class="set-sub">Koppelingen</h4>
      <div class="int-mini">${INT_GROUPS.flatMap(([, ids]) => ids).map((id) => list.find((i) => i.id === id)).filter(Boolean).map((i) => { const [c, t] = intState(i); return `<button class="int-chip ${c}" data-go="integrations" data-focus="${i.id}"><i></i>${esc(i.name)}<span>${t}</span></button>`; }).join('')}</div>`;
    $('tabBody').querySelectorAll('[data-go]').forEach((b) => { b.onclick = () => openSettings(b.dataset.go, b.dataset.focus); });
  }

  async function tabIntegrations(focus) {
    const list = await api('GET', '/api/admin/integrations');
    const known = new Set(INT_GROUPS.flatMap(([, ids]) => ids));
    const groups = [...INT_GROUPS, ['Overig', list.filter((i) => !known.has(i.id)).map((i) => i.id)]].filter(([, ids]) => ids.some((id) => list.some((i) => i.id === id)));
    $('tabBody').innerHTML = `<h3 class="set-title">Koppelingen</h3><p class="muted small">Klik een koppeling om ze in te stellen. Wachtwoorden en tokens worden versleuteld bewaard en nooit terug naar de browser gestuurd.</p>`
      + groups.map(([g, ids]) => `<h4 class="set-sub">${esc(g)}</h4>` + ids.map((id) => list.find((i) => i.id === id)).filter(Boolean).map((i) => { const [c, t] = intState(i); return `
      <details class="int ${c}" data-id="${i.id}" ${focus === i.id ? 'open' : ''}>
        <summary><i class="dot"></i><b>${esc(i.name)}</b><span class="muted small">${esc(i.description)}</span><span class="st">${t}</span></summary>
        <form class="int-form">
          ${i.help ? `<div class="desc">${esc(i.help)}</div>` : ''}
          <label class="chk"><input type="checkbox" name="__enabled" ${i.enabled ? 'checked' : ''}> Koppeling actief</label>
          <div class="grid2">${i.fields.map((f) => fieldInput(f, i.values[f.key])).join('')}</div>
          <div class="row">
            <button type="submit" class="primary">Opslaan</button>
            <button type="button" class="ghost" data-act="test">Verbinding testen</button>
            ${i.canSync && !i.noSync ? '<button type="button" class="ghost" data-act="sync">Nu synchroniseren</button>' : ''}
          </div>
          <div class="muted small">${i.last_ok ? 'Laatst gelukt: ' + esc(fmtTime(i.last_ok)) : ''}${i.last_result ? ' · ' + esc(i.last_result) : ''}</div>
          ${i.last_error ? `<div class="result err">Laatste fout: ${esc(i.last_error)}</div>` : ''}
          <div class="result" data-res></div>
        </form>
      </details>`; }).join('')).join('');
    if (focus) $('tabBody').querySelector(`details[data-id="${focus}"]`)?.scrollIntoView({ block: 'start' });
    $('tabBody').querySelectorAll('details.int').forEach((det) => {
      const form = det.querySelector('form');
      const def = list.find((x) => x.id === det.dataset.id);
      const res = form.querySelector('[data-res]');
      const say = (ok, msg) => { res.className = 'result ' + (ok ? 'ok' : 'err'); res.textContent = msg; };
      const collect = () => {
        const values = {};
        for (const f of def.fields) { const el = form.elements[f.key]; values[f.key] = f.type === 'bool' ? el.checked : el.value; }
        return { enabled: form.elements.__enabled.checked, values };
      };
      const save = async () => { await api('PUT', `/api/admin/integrations/${def.id}`, collect()); form.querySelectorAll('input[type=password]').forEach((x) => { x.value = ''; }); };
      form.onsubmit = async (e) => { e.preventDefault(); try { await save(); say(true, 'Opgeslagen'); } catch (err) { say(false, err.message); } };
      form.querySelectorAll('[data-act]').forEach((b) => { b.onclick = async () => {
        res.className = 'result muted'; res.textContent = b.dataset.act === 'test' ? 'Testen…' : 'Synchroniseren…';
        try {
          await save();
          const r = await api('POST', `/api/admin/integrations/${def.id}/${b.dataset.act}`);
          say(true, r.message);
          if (b.dataset.act === 'sync') { state.devices = await api('GET', '/api/devices'); renderAll(); refreshTraffic(); }
        } catch (err) { say(false, err.message); }
      }; });
    });
  }

  const GEN_GROUPS = [
    ['App', ['app_name', 'session_hours']],
    ['Beveiliging', ['login_max_attempts', 'password_min_length', 'audit_retention_days']],
    ['Bereikbaarheid en monitoring', ['status_interval_sec', 'monitor_enabled', 'monitor_types', 'monitor_interval_sec', 'monitor_pings', 'monitor_warn_ms', 'monitor_warn_loss', 'monitor_down_after', 'monitor_raw_days']],
    ['Netwerkweergave', ['vlan_rollen']],
  ];
  async function tabGeneral(focus) {
    const { schema, values } = await api('GET', '/api/admin/settings');
    const known = new Set(GEN_GROUPS.flatMap(([, k]) => k));
    const groups = [...GEN_GROUPS, ['Overig', Object.keys(schema).filter((k) => !known.has(k))]].filter(([, ks]) => ks.some((k) => schema[k]));
    $('tabBody').innerHTML = `<h3 class="set-title">Algemeen</h3><form id="genForm">${groups.map(([g, ks]) => `<section class="gen-group" ${g.startsWith('Bereik') ? 'id="genMonitor"' : ''}><h4 class="set-sub">${esc(g)}</h4><div class="grid2">${ks.filter((k) => schema[k]).map((k) => fieldInput({ key: k, label: schema[k].label, type: schema[k].type }, values[k])).join('')}</div></section>`).join('')}
      <div class="row sticky-save"><button type="submit" class="primary">Opslaan</button><span class="result" id="genMsg"></span></div></form>`;
    if (focus === 'monitor') $('genMonitor')?.scrollIntoView({ block: 'start' });
    $('genForm').onsubmit = async (e) => {
      e.preventDefault();
      try { const v = await api('PUT', '/api/admin/settings', Object.fromEntries(new FormData(e.target))); setAppName(v.app_name); $('genMsg').className = 'result ok'; $('genMsg').textContent = 'Opgeslagen'; }
      catch (err) { $('genMsg').className = 'result err'; $('genMsg').textContent = err.message; }
    };
  }

  async function tabCleanup() {
    const [dups, del] = await Promise.all([api('GET', '/api/admin/duplicates'), api('GET', '/api/admin/deleted')]);
    const SRC = { syno: 'Surveillance Station', aruba: 'Aruba', unifi: 'UniFi', port: 'Excel', gb: 'Excel', sw: 'Excel', shelly: 'Shelly', loxone: 'Loxone', handmatig: 'handmatig', aplist: 'AP-lijst' };
    const side = (x) => `<div class="mp"><div class="muted small">${esc(SRC[x.bron] || x.bron)}</div><b>${esc(x.name)}</b><div class="small">${esc([x.ip, x.locatie, x.room_code && 'lokaal ' + x.room_code, x.merk].filter(Boolean).join(' · ') || '–')}</div><div class="muted small">${x.placed ? 'op de kaart' : 'niet geplaatst'}</div></div>`;
    $('tabBody').innerHTML = `<h3 class="set-title">Opschonen</h3>
      <h4 class="set-sub">Mogelijke dubbels <span class="count">${dups.length}</span></h4>
      ${dups.filter((p) => p.score >= 70).length ? `<div class="hint">${dups.filter((p) => p.score >= 70).length} voorstellen zijn zeker (70% of meer, bv. zelfde switchpoort of IP). <button class="linkbtn" id="mergeAll">Alle zekere samenvoegen</button> · het toestel uit Aruba/UniFi/Synology blijft, de Excel-naam wordt een alias.</div>` : ''}
      <p class="muted small">Toestellen uit verschillende bronnen die waarschijnlijk hetzelfde zijn: zelfde IP of MAC, of een afkorting in Excel (bv. "ZB" = "Ziekenboeg"). Na samenvoegen werken imports en synchronisaties van beide bronnen hetzelfde toestel bij.</p>
      ${dups.length ? dups.map((p, i) => `<div class="dup" data-i="${i}">
        <div class="merge-pair">${side(p.a)}<span class="mp-plus">=</span>${side(p.b)}</div>
        <div class="dup-f"><span class="score">${p.score}%</span><span class="muted small">${esc(p.why.join(', '))}</span><span style="flex:1"></span>
          <button class="primary small" data-a="merge">Samenvoegen</button><button class="ghost small" data-a="no">Geen dubbel</button></div></div>`).join('') : '<p class="muted">Geen voorstellen.</p>'}
      <h4 class="set-sub">Verwijderde toestellen <span class="count">${del.length}</span></h4>
      <p class="muted small">Deze toestellen komen niet terug bij een import of synchronisatie. Terugzetten laat ze bij de volgende import of synchronisatie opnieuw verschijnen.</p>
      ${del.length ? `<table class="list"><tr><th>Naam</th><th>Type</th><th>IP</th><th>Bron</th><th>Verwijderd</th><th></th></tr>${del.map((x, i) => `<tr><td>${esc(x.name)}</td><td>${esc(TYPES[x.type]?.one || x.type || '')}</td><td>${esc(x.ip || '')}</td><td class="small">${esc(SRC[String(x.source_key).split(':')[0]] || x.source_key)}</td><td class="small">${esc(fmtDate(x.deleted_at))}</td><td><button class="ghost small" data-r="${i}">Terugzetten</button></td></tr>`).join('')}</table>` : '<p class="muted">Niets verwijderd.</p>'}`;
    if ($('mergeAll')) $('mergeAll').onclick = async () => {
      if (!confirm(`${dups.filter((p) => p.score >= 70).length} paren samenvoegen?`)) return;
      const r = await api('POST', '/api/admin/duplicates/merge-all', { min: 70 });
      state.devices = await api('GET', '/api/devices'); await loadLinks(); renderAll();
      toast(`${r.merged.length} toestellen samengevoegd`); tabCleanup();
    };
    $('tabBody').querySelectorAll('.dup').forEach((row) => {
      const p = dups[Number(row.dataset.i)];
      row.querySelector('[data-a=merge]').onclick = () => {
        const a = state.devices.find((x) => x.id === p.a.id), b = state.devices.find((x) => x.id === p.b.id);
        // integratiebron als basis (die heeft live status), Excel-naam als alias
        const live = (x) => x && !/^(port|gb|sw):/.test(x.source_key || '');
        if (a && b) confirmMerge(live(b) && !live(a) ? b : a, live(b) && !live(a) ? a : b);
      };
      row.querySelector('[data-a=no]').onclick = async () => { await api('POST', '/api/admin/duplicates/dismiss', { a: p.a.id, b: p.b.id }); row.remove(); };
    });
    $('tabBody').querySelectorAll('[data-r]').forEach((b) => { b.onclick = async () => {
      await api('POST', '/api/admin/deleted/restore', { source_key: del[Number(b.dataset.r)].source_key });
      b.closest('tr').remove(); toast('Teruggezet: komt terug bij de volgende import of synchronisatie');
    }; });
  }

  async function tabUsers() {
    const users = await api('GET', '/api/users');
    $('tabBody').innerHTML = `<table class="list"><tr><th>Gebruiker</th><th>Rol</th><th>Camerabeelden</th><th>Laatst aangemeld</th><th>Sessies</th><th></th></tr>
      ${users.map((u) => `<tr data-id="${u.id}">
        <td>${esc(u.username)}${u.disabled ? ' <span class="pill">geblokkeerd</span>' : ''}</td>
        <td><select data-f="role"><option value="viewer" ${u.role === 'viewer' ? 'selected' : ''}>Kijker</option><option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Beheerder</option></select></td>
        <td><input type="checkbox" data-f="can_view_cameras" ${u.can_view_cameras || u.role === 'admin' ? 'checked' : ''} ${u.role === 'admin' ? 'disabled' : ''}></td>
        <td class="small">${esc(fmtTime(u.last_login))}</td><td>${u.sessions}</td>
        <td><div class="row" style="margin:0"><button class="ghost" data-a="pw">Wachtwoord</button><button class="ghost" data-a="block">${u.disabled ? 'Deblokkeren' : 'Blokkeren'}</button>
          <button class="ghost" data-a="logout">Afmelden</button><button class="danger" data-a="del">Verwijderen</button></div></td></tr>`).join('')}</table>
      <h3 style="margin-top:20px">Nieuwe gebruiker</h3>
      <form id="newUser" class="grid2">
        <label>Gebruikersnaam<input name="username" required autocomplete="off"></label>
        <label>Wachtwoord<input name="password" type="password" required autocomplete="new-password"></label>
        <label>Rol<select name="role"><option value="viewer">Kijker</option><option value="admin">Beheerder</option></select></label>
        <label class="chk"><input type="checkbox" name="can_view_cameras">Mag camerabeelden zien</label>
        <div><button type="submit" class="primary">Toevoegen</button></div>
      </form><p class="result" id="userMsg"></p>`;
    const msg = (ok, t) => { $('userMsg').className = 'result ' + (ok ? 'ok' : 'err'); $('userMsg').textContent = t; };
    $('tabBody').querySelectorAll('tr[data-id]').forEach((tr) => {
      const id = tr.dataset.id, u = users.find((x) => String(x.id) === id);
      const patch = async (body, okMsg) => { try { await api('PATCH', `/api/users/${id}`, body); msg(true, okMsg); tabUsers(); } catch (e) { msg(false, e.message); } };
      tr.querySelector('[data-f=role]').onchange = (e) => patch({ role: e.target.value }, 'Rol gewijzigd');
      tr.querySelector('[data-f=can_view_cameras]').onchange = (e) => patch({ can_view_cameras: e.target.checked }, 'Camerarechten gewijzigd');
      tr.querySelector('[data-a=block]').onclick = () => patch({ disabled: !u.disabled }, u.disabled ? 'Gedeblokkeerd' : 'Geblokkeerd en afgemeld');
      tr.querySelector('[data-a=logout]').onclick = () => patch({ logout: true }, 'Alle sessies afgemeld');
      tr.querySelector('[data-a=pw]').onclick = () => {
        const cell = tr.lastElementChild;
        cell.innerHTML = '<div class="row" style="margin:0"><input type="password" placeholder="Nieuw wachtwoord" autocomplete="new-password"><button class="primary">Opslaan</button></div>';
        cell.querySelector('button').onclick = () => patch({ password: cell.querySelector('input').value }, 'Wachtwoord gewijzigd');
      };
      tr.querySelector('[data-a=del]').onclick = async (e) => {
        if (e.target.dataset.sure !== '1') { e.target.dataset.sure = '1'; e.target.textContent = 'Zeker?'; return; }
        try { await api('DELETE', `/api/users/${id}`); tabUsers(); } catch (err) { msg(false, err.message); }
      };
    });
    $('newUser').onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      try { await api('POST', '/api/users', { ...f, can_view_cameras: !!f.can_view_cameras }); tabUsers(); } catch (err) { msg(false, err.message); }
    };
  }

  async function tabData(focus) {
    let es = {}; try { es = await api('GET', '/api/entra/status'); } catch { /* */ }
    const stale = !es.at || es.age_days >= 7;
    $('tabBody').innerHTML = `<h3 class="set-title">Importeren</h3>
      <div class="imp-grid">
      <section class="imp ${stale ? 'warn' : ''}" id="impEntra">
        <div class="imp-head"><span class="imp-ico">👤</span><div><h4>Entra-toestellen</h4><span class="muted small">Wekelijks · eigenaar van elke laptop</span></div></div>
        <p class="imp-status ${stale ? 'warn' : 'ok'}">${es.at ? `${es.count} toestellen van ${es.owners} gebruikers · ${es.age_days === 0 ? 'vandaag' : es.age_days + ' dagen geleden'} ingelezen` : 'Nog niets ingelezen'}</p>
        <ol class="small"><li>Entra-portaal › <b>Toestellen › Alle toestellen</b></li><li><b>Toestellen downloaden</b> (CSV)</li><li>Sleep het bestand hieronder of klik om te kiezen</li></ol>
        <label class="drop" id="entraDrop"><input type="file" id="entraFile" accept=".csv" hidden><span>CSV hierheen slepen of <u>kiezen</u></span></label>
        <span class="result" id="entraMsg"></span>
        <p class="muted small">Vervangt het vorige bestand. Enkel beheerders zien namen; zoeken op een persoon wordt gelogd.</p>
      </section>
      <section class="imp" id="impExcel">
        <div class="imp-head"><span class="imp-ico">▦</span><div><h4>Netwerk-Excel</h4><span class="muted small">NetwerkVTIZ.xlsx · toestellen, switches, patchpanelen</span></div></div>
        <p class="muted small">Gegevens worden bijgewerkt; posities, racks, bevestigingen, notities en Modbus-registers blijven behouden. Gebruikersnamen en wachtwoorden worden nooit gelezen.</p>
        <label class="drop" id="excelDrop"><span>Excel hierheen slepen of <u>kiezen</u></span></label>
        <span class="result" id="impMsg"></span>
      </section>
      <section class="imp" id="impAp">
        <div class="imp-head"><span class="imp-ico">⌖</span><div><h4>AP-locaties</h4><span class="muted small">naam;locatie;serienummer;opmerking</span></div></div>
        <textarea id="apList" class="code" rows="5" placeholder="VTIKOBA_AP_02;C109;CNPBKD53FD"></textarea>
        <div class="row"><button id="apListBtn" class="primary">Inlezen</button><span class="result" id="apListMsg"></span></div>
      </section>
      </div>`;
    const target = { entra: 'impEntra', excel: 'impExcel', ap: 'impAp' }[focus];
    if (target) $(target).classList.add('flash');
    const upEntra = async (f) => {
      const m = $('entraMsg');
      if (!f || !/\.csv$/i.test(f.name)) { m.className = 'result err'; m.textContent = 'Kies het .csv-bestand uit Entra'; return; }
      const fd = new FormData(); fd.append('file', f);
      m.className = 'result'; m.textContent = 'Bezig…';
      try { const r = await api('POST', '/api/import/entra', fd); m.className = 'result ok'; m.textContent = `${r.count} toestellen van ${r.owners} gebruikers ingelezen.`; setTimeout(() => { if ($('impEntra')) openSettings('data'); }, 1800); }
      catch (e) { m.className = 'result err'; m.textContent = e.message; }
    };
    $('entraFile').onchange = (e) => upEntra(e.target.files[0]);
    const dropZone = (el, onFile) => {
      el.ondragover = (e) => { e.preventDefault(); el.classList.add('over'); };
      el.ondragleave = () => el.classList.remove('over');
      el.ondrop = (e) => { e.preventDefault(); el.classList.remove('over'); if (e.dataTransfer.files[0]) onFile(e.dataTransfer.files[0]); };
    };
    dropZone($('entraDrop'), upEntra);
    $('excelDrop').onclick = () => $('importFile').click();
    dropZone($('excelDrop'), (f) => { const dt = new DataTransfer(); dt.items.add(f); $('importFile').files = dt.files; $('importFile').dispatchEvent(new Event('change')); });
    $('apListBtn').onclick = async () => {
      const m = $('apListMsg');
      try {
        const r = await api('POST', '/api/import/ap-list', { text: $('apList').value });
        state.devices = await api('GET', '/api/devices'); renderAll();
        m.className = 'result ok'; m.textContent = `${r.rows} regels: ${r.updated} bijgewerkt, ${r.created} nieuw, ${r.autoPlaced} automatisch geplaatst`;
      } catch (err) { m.className = 'result err'; m.textContent = err.message; }
    };
  }
  $('importFile').onchange = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    const fd = new FormData(); fd.append('file', file);
    const out = $('impMsg');
    try {
      const r = await api('POST', '/api/import', fd);
      state.devices = await api('GET', '/api/devices'); renderAll();
      const m = `${r.imported} toestellen ingelezen, ${r.autoPlaced} automatisch geplaatst`;
      if (out) { out.className = 'result ok'; out.textContent = m; } else toast(m);
    } catch (err) { if (out) { out.className = 'result err'; out.textContent = err.message; } else toast(err.message); }
    e.target.value = '';
  };

  async function tabAudit() {
    const rows = await api('GET', '/api/admin/audit?limit=300');
    $('tabBody').innerHTML = `<table class="list"><tr><th>Tijd</th><th>Gebruiker</th><th>Actie</th><th>Doel</th><th>Details</th><th>IP</th></tr>
      ${rows.map((r) => `<tr><td class="small">${esc(fmtTime(r.ts))}</td><td>${esc(r.username || '-')}</td><td>${esc(r.action)}</td><td>${esc(r.target || '')}</td><td class="small">${esc(r.detail || '')}</td><td class="small">${esc(r.ip || '')}</td></tr>`).join('')}</table>`;
  }

  boot();
})();
