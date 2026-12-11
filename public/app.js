/* TDmap – frontend (vanilla JS + Leaflet) */
(() => {
  'use strict';

  const TYPES = {
    camera: { label: "Camera's", one: 'Camera', color: 'var(--t-camera)', icon: '<path d="M4 7h3l2-2h6l2 2h3v12H4z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="13" r="3.5" fill="none" stroke="currentColor" stroke-width="2"/>' },
    ap: { label: 'Access points', one: 'Access point', color: 'var(--t-ap)', icon: '<path d="M5 9a10 10 0 0 1 14 0M8 12.5a5.5 5.5 0 0 1 8 0" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="17" r="2" fill="currentColor"/>' },
    switch: { label: 'Switches', one: 'Switch', color: 'var(--t-switch)', icon: '<rect x="3" y="8" width="18" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M7 12h.01M11 12h.01M15 12h.01" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>' },
    shelly: { label: 'Shelly', one: 'Shelly', color: 'var(--t-shelly)', icon: '<path d="M13 3 5 14h6l-1 7 8-11h-6z" fill="currentColor"/>' },
    loxone: { label: 'Loxone', one: 'Loxone', color: 'var(--t-loxone)', icon: '<path d="M4 11 12 4l8 7v9H4z" fill="none" stroke="currentColor" stroke-width="2"/><rect x="10" y="14" width="4" height="6" fill="currentColor"/>' },
    modbus: { label: 'Modbus (Logo!, meters)', one: 'Modbus-toestel', color: 'var(--t-modbus)', icon: '<path d="M4 18a8 8 0 1 1 16 0" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 18l4-6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' },
    sma: { label: 'SMA (zonnepanelen)', one: 'SMA-omvormer', color: 'var(--t-sma)', icon: '<circle cx="12" cy="12" r="4" fill="currentColor"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' },
    overig: { label: 'Overig', one: 'Toestel', color: 'var(--t-overig)', icon: '<circle cx="12" cy="12" r="5" fill="currentColor"/>' },
  };
  const STATUS = { online: 'Online', offline: 'Offline', warning: 'Waarschuwing', unknown: 'Onbekend' };
  const FIELDS = [
    ['ip', 'IP-adres'], ['mac', 'MAC'], ['serial', 'Serienummer'], ['merk', 'Merk'], ['model', 'Model'], ['protocol', 'Protocol'],
    ['functie', 'Functie'], ['gebouw', 'Gebouw'], ['locatie', 'Locatie (Excel)'], ['room_code', 'Lokaal op kaart'],
    ['switch_name', 'Switch'], ['switch_port', 'Switchpoort'],
  ];

  // ---------- API ----------
  async function api(method, url, body) {
    const opt = { method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
    if (method !== 'GET') opt.headers['X-TDmap'] = '1';
    if (body instanceof FormData) opt.body = body;
    else if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    const r = await fetch(url, opt);
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && url !== '/api/me' && url !== '/api/login') { location.reload(); throw new Error('Niet aangemeld'); }
    if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { status: r.status });
    return j;
  }

  // ---------- state & helpers ----------
  const state = { me: null, floors: [], floor: null, devices: [], markers: new Map(), layers: {}, visible: new Set(Object.keys(TYPES)), editing: false, selected: null };
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const svg = (type) => `<svg viewBox="0 0 24 24" aria-hidden="true">${(TYPES[type] || TYPES.overig).icon}</svg>`;
  const badge = (type) => `<span class="tbadge" style="background:${(TYPES[type] || TYPES.overig).color}">${svg(type)}</span>`;
  const stDot = (s) => `<span class="dot st-${esc(s || 'unknown')}"></span>`;
  const isAdmin = () => state.me?.role === 'admin';
  const fmtTime = (t) => (t ? new Date(t.replace(' ', 'T') + 'Z').toLocaleString('nl-BE') : '-');
  function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 3200); }
  function show(id) { for (const x of ['login', 'setup', 'app']) $(x).classList.toggle('hidden', x !== id); }
  function setAppName(n) { document.title = n; document.querySelectorAll('.appName').forEach((e) => { e.textContent = n; }); }

  // ---------- opstart, setup, login ----------
  async function boot() {
    const s = await api('GET', '/api/setup').catch(() => ({}));
    if (s.appName) setAppName(s.appName);
    if (s.needsSetup) return show('setup');
    try { state.me = await api('GET', '/api/me'); } catch { return show('login'); }
    setAppName(state.me.appName || 'TDmap');
    show('app');
    $('accountBtn').textContent = state.me.username;
    if (isAdmin()) { $('editToggleWrap').classList.remove('hidden'); $('settingsBtn').classList.remove('hidden'); }
    else $('unplacedHint').textContent = 'Een beheerder kan deze toestellen op de kaart plaatsen.';
    state.floors = await api('GET', '/api/floors');
    state.devices = await api('GET', '/api/devices');
    $('floorSelect').innerHTML = state.floors.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join('');
    initMap();
    showFloor(state.floors[0].id);
    setInterval(refreshDevices, 30e3); // live status verversen
  }

  $('setupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    if (f.password !== f.password2) { $('setupError').textContent = 'Wachtwoorden komen niet overeen'; return; }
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

  async function refreshDevices() {
    if (state.editing || document.hidden) return;
    try {
      state.devices = await api('GET', '/api/devices');
      renderAll();
      const d = state.devices.find((x) => x.id === state.selected);
      if (d && !$('detail').classList.contains('hidden') && !$('detailBody').querySelector('form')) showDevice(d, true);
    } catch { /* stil */ }
  }

  // ---------- kaart ----------
  let map, overlay, roomLayer;
  const toLL = (x, y) => L.latLng(-y, x);
  const fromLL = (ll) => ({ x: ll.lng, y: -ll.lat });

  function initMap() {
    map = L.map('map', { crs: L.CRS.Simple, minZoom: -4, maxZoom: 1.5, zoomSnap: 0.25, zoomDelta: 0.5, attributionControl: false });
    for (const t of Object.keys(TYPES)) state.layers[t] = L.layerGroup().addTo(map);
    roomLayer = L.layerGroup().addTo(map);
    map.on('click', () => closeDetail());
    const el = map.getContainer();
    el.addEventListener('dragover', (e) => { if (state.editing) e.preventDefault(); });
    el.addEventListener('drop', async (e) => {
      e.preventDefault();
      const id = Number(e.dataTransfer.getData('text/plain'));
      if (id && state.editing) await moveDevice(id, fromLL(map.mouseEventToLatLng(e)));
    });
  }

  function showFloor(id) {
    state.floor = state.floors.find((f) => f.id === id);
    $('floorSelect').value = id;
    const f = state.floor, b = L.latLngBounds(toLL(0, f.height), toLL(f.width, 0));
    if (overlay) overlay.remove();
    overlay = L.imageOverlay(f.image, b).addTo(map);
    overlay.bringToBack();
    map.setMaxBounds(b.pad(0.25));
    map.fitBounds(b);
    drawRooms();
    renderAll();
  }
  $('floorSelect').onchange = (e) => showFloor(e.target.value);

  function drawRooms() {
    roomLayer.clearLayers();
    for (const r of state.floor.rooms) {
      const c = L.circle(toLL(r.x, r.y + 20), { radius: 70, stroke: false, fillOpacity: 0, interactive: true });
      c.bindTooltip(`<b>${esc(r.code)}</b> · ${esc(r.naam || '')}${r.opp ? ' · ' + esc(r.opp) : ''}`, { className: 'room-tip', direction: 'top' });
      c.on('mouseover', () => c.setStyle({ fillOpacity: 0.12, fillColor: '#1f6feb' }));
      c.on('mouseout', () => c.setStyle({ fillOpacity: 0 }));
      c.on('click', (e) => { L.DomEvent.stop(e); showRoom(r); });
      c.addTo(roomLayer);
    }
  }

  function markerIcon(d) {
    const cls = ['dev-marker', d.auto_placed ? 'auto' : '', state.selected === d.id ? 'selected' : '', d.status === 'offline' ? 'offline' : ''].join(' ');
    return L.divIcon({ className: '', iconSize: [30, 30], iconAnchor: [15, 15],
      html: `<div class="${cls}" style="background:${(TYPES[d.type] || TYPES.overig).color}">${svg(d.type)}<span class="status st-${esc(d.status || 'unknown')}"></span></div>` });
  }

  function renderAll() {
    for (const lg of Object.values(state.layers)) lg.clearLayers();
    state.markers.clear();
    for (const d of state.devices) {
      if (d.x == null || d.floor_id !== state.floor.id) continue;
      const m = L.marker(toLL(d.x, d.y), { icon: markerIcon(d), draggable: state.editing, riseOnHover: true, title: d.name });
      m.bindTooltip(`${esc(d.name)} · ${esc(STATUS[d.status] || 'Onbekend')}`, { direction: 'top', offset: [0, -14] });
      m.on('click', (e) => { L.DomEvent.stop(e); select(d.id); });
      m.on('dragend', () => moveDevice(d.id, fromLL(m.getLatLng())));
      m.addTo(state.layers[d.type] || state.layers.overig);
      state.markers.set(d.id, m);
    }
    for (const t of Object.keys(TYPES)) {
      if (state.visible.has(t)) map.addLayer(state.layers[t]); else map.removeLayer(state.layers[t]);
    }
    renderLayers(); renderStatus(); renderUnplaced();
  }

  function renderLayers() {
    const counts = {};
    for (const d of state.devices) counts[d.type] = (counts[d.type] || 0) + 1;
    $('layers').innerHTML = Object.entries(TYPES).filter(([t]) => counts[t]).map(([t, v]) =>
      `<li><label><input type="checkbox" data-t="${t}" ${state.visible.has(t) ? 'checked' : ''}>${badge(t)}${esc(v.label)}</label><span class="n">${counts[t]}</span></li>`).join('');
    $('layers').querySelectorAll('input').forEach((i) => { i.onchange = () => {
      if (i.checked) { state.visible.add(i.dataset.t); map.addLayer(state.layers[i.dataset.t]); }
      else { state.visible.delete(i.dataset.t); map.removeLayer(state.layers[i.dataset.t]); }
    }; });
  }

  function renderStatus() {
    const c = { online: 0, offline: 0, warning: 0, unknown: 0 };
    for (const d of state.devices) c[d.status in c ? d.status : 'unknown']++;
    $('statusSummary').innerHTML = Object.entries(STATUS).map(([k, l]) => `<li>${stDot(k)}${l}<span class="n">${c[k]}</span></li>`).join('')
      + '<li><span class="ring dashed"></span>Automatisch geplaatst</li>';
  }

  function renderUnplaced() {
    const list = state.devices.filter((d) => d.x == null);
    $('unplacedCount').textContent = list.length;
    $('unplacedSection').classList.toggle('hidden', !list.length);
    $('unplaced').innerHTML = list.map((d) => `<li draggable="${state.editing}" data-id="${d.id}">${badge(d.type)}<div><div>${esc(d.name)}</div><div class="sub">${esc([d.gebouw && 'Blok ' + d.gebouw, d.locatie, d.switch_name && d.switch_name + ' p' + d.switch_port].filter(Boolean).join(' · '))}</div></div></li>`).join('');
    $('unplaced').querySelectorAll('li').forEach((li) => {
      li.onclick = () => select(Number(li.dataset.id));
      li.ondragstart = (e) => { e.dataTransfer.setData('text/plain', li.dataset.id); li.classList.add('dragging'); };
      li.ondragend = () => li.classList.remove('dragging');
    });
  }

  async function moveDevice(id, p) {
    try {
      const upd = await api('PATCH', `/api/devices/${id}`, { x: Math.round(p.x), y: Math.round(p.y), floor_id: state.floor.id });
      replaceDevice(upd);
      toast(`${upd.name} geplaatst${upd.room_code ? ' in ' + upd.room_code : ''}`);
    } catch (e) { toast(e.message); renderAll(); }
  }
  function replaceDevice(upd) {
    const i = state.devices.findIndex((d) => d.id === upd.id);
    if (i >= 0) state.devices[i] = upd; else state.devices.push(upd);
    renderAll();
    if (state.selected === upd.id) showDevice(upd);
  }

  $('editToggle').onchange = (e) => {
    state.editing = e.target.checked;
    document.body.classList.toggle('editing', state.editing);
    renderAll();
    toast(state.editing ? 'Bewerkmodus aan: sleep toestellen om ze te verplaatsen' : 'Bewerkmodus uit');
  };

  // ---------- detailpaneel ----------
  function floorName(id) { return (state.floors.find((f) => f.id === id) || {}).name || id; }

  function select(id) {
    state.selected = id;
    const d = state.devices.find((x) => x.id === id);
    if (d.x != null && d.floor_id && d.floor_id !== state.floor.id) showFloor(d.floor_id); else renderAll();
    showDevice(d);
    if (d.x != null && d.floor_id === state.floor.id) {
      if (!state.visible.has(d.type)) { state.visible.add(d.type); renderAll(); }
      map.flyTo(toLL(d.x, d.y), Math.max(map.getZoom(), -0.5), { duration: 0.5 });
    }
  }

  function showDevice(d, keepExtras = false) {
    const rows = FIELDS.filter(([k]) => d[k]).map(([k, l]) => `<dt>${l}</dt><dd>${esc(d[k])}</dd>`).join('');
    const extra = Object.entries(d.extra || {}).filter(([k, v]) => v != null && v !== '' && typeof v !== 'object' && !['syno_id'].includes(k))
      .map(([k, v]) => `<dt>${esc(k.replace(/_/g, ' '))}</dt><dd>${esc(v)}</dd>`).join('');
    const metrics = Object.entries(d.metrics || {}).filter(([, v]) => v != null && v !== '')
      .map(([k, v]) => `<dt>${esc(k.replace(/_/g, ' '))}</dt><dd>${esc(v)}</dd>`).join('');
    const isSynoCam = d.type === 'camera' && d.extra?.syno_id;
    const link = d.ip && ['shelly', 'loxone', 'sma', 'switch'].includes(d.type) ? `<a href="http://${esc(d.ip)}" target="_blank" rel="noopener noreferrer">Webinterface openen</a>` : '';
    const prev = keepExtras ? { snap: $('snapWrap')?.innerHTML, ports: $('portsWrap')?.innerHTML } : {};
    $('detailBody').innerHTML = `
      <h3>${badge(d.type)}${esc(d.name)}</h3>
      <div class="muted small">${esc((TYPES[d.type] || TYPES.overig).one)}${d.room_code ? ' · lokaal ' + esc(d.room_code) : (d.x != null ? '' : ' · nog niet geplaatst')}${d.floor_id ? ' · ' + esc(floorName(d.floor_id)) : ''}</div>
      <div class="row"><span class="pill">${stDot(d.status)}${esc(STATUS[d.status] || 'Onbekend')}${d.status_detail ? ' · ' + esc(d.status_detail) : ''}</span>
        ${d.status_source ? `<span class="muted small">via ${esc(d.status_source)}${d.last_seen ? ', laatst gezien ' + esc(fmtTime(d.last_seen)) : ''}</span>` : ''}</div>
      ${d.auto_placed ? `<div class="note">Automatisch geplaatst op basis van de locatie in Excel. Klopt de plek?${isAdmin() ? ' Bevestig of versleep in bewerkmodus.' : ''}</div>` : ''}
      <dl>${rows}${extra}</dl>
      ${metrics ? `<h2 class="small muted">Live waarden</h2><dl>${metrics}</dl>` : ''}
      ${d.notes ? `<div class="note">${esc(d.notes)}</div>` : ''}
      ${link}
      <div class="actions">
        ${isSynoCam && state.me.can_view_cameras ? '<button class="ghost" id="aSnap">Snapshot tonen</button>' : ''}
        ${d.type === 'switch' && d.serial ? '<button class="ghost" id="aPorts">Poorten tonen</button>' : ''}
      </div>
      <div id="snapWrap">${prev.snap || ''}</div><div id="portsWrap">${prev.ports || ''}</div>
      ${isAdmin() ? `<div class="actions">
        ${d.auto_placed ? '<button id="aConfirm">Plaats bevestigen</button>' : ''}
        <button class="ghost" id="aEdit">Bewerken</button>
        ${d.x != null ? '<button class="ghost" id="aUnplace">Van kaart halen</button>' : ''}
      </div>` : ''}`;
    $('detail').classList.remove('hidden');
    if ($('aSnap')) $('aSnap').onclick = async () => {
      $('snapWrap').innerHTML = '<p class="muted small">Beeld ophalen…</p>';
      try {
        const r = await fetch(`/api/devices/${d.id}/snapshot`, { credentials: 'same-origin' });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Mislukt');
        const url = URL.createObjectURL(await r.blob());
        $('snapWrap').innerHTML = `<img class="snapshot" alt="Snapshot van ${esc(d.name)}" src="${url}"><p class="muted small">Opgevraagd ${new Date().toLocaleTimeString('nl-BE')}. Deze opvraging wordt gelogd.</p>`;
      } catch (e) { $('snapWrap').innerHTML = `<p class="error small">${esc(e.message)}</p>`; }
    };
    if ($('aPorts')) $('aPorts').onclick = async () => {
      $('portsWrap').innerHTML = '<p class="muted small">Poorten ophalen…</p>';
      try {
        const ports = await api('GET', `/api/devices/${d.id}/ports`);
        $('portsWrap').innerHTML = `<table class="ports"><tr><th>Poort</th><th>Status</th><th>VLAN</th><th>PoE</th><th>Buur</th></tr>${ports.map((p) =>
          `<tr><td>${esc(p.port)}${p.naam ? ' ' + esc(p.naam) : ''}</td><td>${esc(p.status)}</td><td>${esc(p.vlan ?? '')}</td><td>${esc(p.poe ?? '')}</td><td>${esc(p.buur ?? '')}</td></tr>`).join('')}</table>`;
      } catch (e) { $('portsWrap').innerHTML = `<p class="error small">${esc(e.message)}</p>`; }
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
        ${f('ip', 'IP-adres (eventueel ip:poort)')}${f('locatie', 'Locatie')}${f('switch_name', 'Switch')}${f('switch_port', 'Switchpoort')}
        <label>Notities<textarea name="notes" rows="3">${esc(d.notes)}</textarea></label>
        ${isModbus ? `<label>Modbus-registers (JSON)
          <textarea name="modbus" class="code" rows="8" placeholder='[{"name":"Vermogen","address":30775,"type":"holding","datatype":"int32","unit":"W","unitId":3}]'>${esc(d.extra?.modbus ? JSON.stringify(d.extra.modbus, null, 1) : '')}</textarea></label>
          <label>Sjabloon invoegen<select id="preset"><option value="">Kies…</option>${Object.entries(modbusPresets).map(([k, p]) => `<option value="${esc(k)}">${esc(p.label)}</option>`).join('')}</select></label>` : ''}
        <div class="actions"><button type="submit">Opslaan</button><button type="button" class="ghost" id="eCancel">Annuleren</button>
          <button type="button" class="danger" id="eDelete">Verwijderen</button></div>
      </form>`;
    $('eCancel').onclick = () => showDevice(d);
    if ($('preset')) $('preset').onchange = (e) => {
      const p = modbusPresets[e.target.value]; if (p) e.target.form.modbus.value = JSON.stringify(p.registers, null, 1);
    };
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
    $('detailBody').innerHTML = `<h3>${esc(r.code)}</h3>
      <div class="muted small">${esc(r.naam || '')}${r.opp ? ' · ' + esc(r.opp) : ''} · blok ${esc(r.gebouw)} · ${esc(state.floor.name)}</div>
      <h2 class="small muted" style="margin-top:16px">Toestellen in dit lokaal (${here.length})</h2>
      <ul class="roomlist">${here.map((d) => `<li data-id="${d.id}">${stDot(d.status)}${badge(d.type)}${esc(d.name)}</li>`).join('') || '<li class="muted">Geen</li>'}</ul>`;
    $('detailBody').querySelectorAll('li[data-id]').forEach((li) => { li.onclick = () => select(Number(li.dataset.id)); });
    $('detail').classList.remove('hidden');
    renderAll();
  }

  function closeDetail() { $('detail').classList.add('hidden'); if (state.selected != null) { state.selected = null; renderAll(); } }
  $('detailClose').onclick = closeDetail;
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (!$('modal').classList.contains('hidden')) closeModal(); else closeDetail(); } });

  // ---------- zoeken ----------
  $('search').addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    if (!q) { $('searchResults').innerHTML = ''; return; }
    const hay = (d) => [d.name, d.ip, d.mac, d.serial, d.locatie, d.room_code, d.switch_name, d.merk, d.model, d.functie].join(' ').toLowerCase();
    const devs = state.devices.filter((d) => hay(d).includes(q)).slice(0, 25);
    const rooms = state.floors.flatMap((f) => f.rooms.map((r) => ({ ...r, floor: f.id })))
      .filter((r) => `${r.code} ${r.naam}`.toLowerCase().includes(q)).slice(0, 8);
    $('searchResults').innerHTML =
      devs.map((d) => `<li data-id="${d.id}">${badge(d.type)}<div><div>${esc(d.name)}</div><div class="sub">${esc([d.ip, d.room_code || (d.x != null ? floorName(d.floor_id) : 'niet geplaatst'), STATUS[d.status]].filter(Boolean).join(' · '))}</div></div></li>`).join('') +
      rooms.map((r) => `<li data-room="${esc(r.code)}" data-floor="${esc(r.floor)}"><span class="tbadge" style="background:#adb5bd">⌂</span><div><div>${esc(r.code)}</div><div class="sub">${esc([r.naam, floorName(r.floor)].filter(Boolean).join(' · '))}</div></div></li>`).join('');
    $('searchResults').querySelectorAll('li').forEach((li) => { li.onclick = () => {
      if (li.dataset.id) return select(Number(li.dataset.id));
      if (li.dataset.floor !== state.floor.id) showFloor(li.dataset.floor);
      const r = state.floor.rooms.find((x) => x.code === li.dataset.room);
      map.flyTo(toLL(r.x, r.y), Math.max(map.getZoom(), -0.75), { duration: 0.5 });
      showRoom(r);
    }; });
  });

  // ---------- modals ----------
  function openModal(html) { $('modalBody').innerHTML = html; $('modal').classList.remove('hidden'); }
  function closeModal() { $('modal').classList.add('hidden'); $('modalBody').innerHTML = ''; }
  $('modalClose').onclick = closeModal;
  $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) closeModal(); });

  // mijn account
  $('accountBtn').onclick = () => {
    if (state.me.is_system) {
      openModal(`<h2>Noodtoegang</h2><p>Je bent aangemeld met het masterwachtwoord. Maak via Instellingen › Gebruikers een gewoon beheerdersaccount aan of reset er een, en meld daarna af.</p>`);
      return;
    }
    openModal(`<h2>Mijn account</h2>
      <p class="muted">${esc(state.me.username)} · ${state.me.role === 'admin' ? 'beheerder' : 'kijker'}${state.me.can_view_cameras ? ' · mag camerabeelden zien' : ''}</p>
      <form id="pwForm" class="form">
        <label>Huidig wachtwoord<input type="password" name="current" required autocomplete="current-password"></label>
        <label>Nieuw wachtwoord<input type="password" name="password" required autocomplete="new-password"></label>
        <label>Herhaal nieuw wachtwoord<input type="password" name="password2" required autocomplete="new-password"></label>
        <div class="actions"><button type="submit">Wachtwoord wijzigen</button></div>
        <p class="muted small">Na het wijzigen word je op alle andere toestellen afgemeld.</p>
        <p id="pwMsg" class="result"></p>
      </form>`);
    $('pwForm').onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      if (f.password !== f.password2) { $('pwMsg').className = 'result err'; $('pwMsg').textContent = 'Wachtwoorden komen niet overeen'; return; }
      try { await api('POST', '/api/me/password', { current: f.current, password: f.password }); $('pwMsg').className = 'result ok'; $('pwMsg').textContent = 'Wachtwoord gewijzigd'; e.target.reset(); }
      catch (err) { $('pwMsg').className = 'result err'; $('pwMsg').textContent = err.message; }
    };
  };

  // instellingen (admin)
  $('settingsBtn').onclick = () => openSettings('integrations');
  const TABS = { integrations: 'Koppelingen', general: 'Algemeen', users: 'Gebruikers', data: 'Gegevens', audit: 'Audit log' };
  function openSettings(tab) {
    openModal(`<h2>Instellingen</h2><div class="tabs">${Object.entries(TABS).map(([k, l]) => `<button data-tab="${k}" class="${k === tab ? 'on' : ''}">${l}</button>`).join('')}</div><div id="tabBody"></div>`);
    $('modalBody').querySelectorAll('.tabs button').forEach((b) => { b.onclick = () => openSettings(b.dataset.tab); });
    ({ integrations: tabIntegrations, general: tabGeneral, users: tabUsers, data: tabData, audit: tabAudit })[tab]();
  }

  function fieldInput(f, v) {
    const ph = f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : '';
    if (f.type === 'bool') return `<label class="chk"><input type="checkbox" name="${f.key}" ${v ? 'checked' : ''}>${esc(f.label)}</label>`;
    if (f.type === 'secret') return `<label>${esc(f.label)} ${v?.set ? '<span class="pill">ingesteld</span>' : ''}
      <input type="password" name="${f.key}" autocomplete="new-password" placeholder="${v?.set ? 'Leeg laten = ongewijzigd' : ''}"></label>`;
    if (f.type === 'select') return `<label>${esc(f.label)}<select name="${f.key}">${(f.options || []).map(([k, l]) => `<option value="${esc(k)}" ${String(v) === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
    return `<label>${esc(f.label)}<input name="${f.key}" type="${f.type === 'number' ? 'number' : 'text'}" value="${esc(v)}"${ph}></label>`;
  }

  async function tabIntegrations() {
    const list = await api('GET', '/api/admin/integrations');
    $('tabBody').innerHTML = `<p class="muted small">Wachtwoorden en tokens worden versleuteld bewaard en nooit terug naar de browser gestuurd.
      Daarnaast controleert TDmap zelf de bereikbaarheid van elk toestel met een IP-adres (instelbaar bij Algemeen).</p>` + list.map((i) => `
      <form class="card" data-id="${i.id}">
        <h3>${esc(i.name)} <label class="chk small" style="margin-left:auto"><input type="checkbox" name="__enabled" ${i.enabled ? 'checked' : ''}> Actief</label></h3>
        <div class="desc">${esc(i.description)} ${esc(i.help || '')}</div>
        <div class="grid2">${i.fields.map((f) => fieldInput(f, i.values[f.key])).join('')}</div>
        <div class="row">
          <button type="submit">Opslaan</button>
          <button type="button" class="ghost" data-act="test">Verbinding testen</button>
          ${i.canSync ? '<button type="button" class="ghost" data-act="sync">Nu synchroniseren</button>' : ''}
          <span class="muted small">${i.last_ok ? 'Laatst gelukt: ' + esc(fmtTime(i.last_ok)) : 'Nog niet gesynchroniseerd'}${i.last_result ? ' · ' + esc(i.last_result) : ''}</span>
        </div>
        ${i.last_error ? `<div class="result err">Laatste fout: ${esc(i.last_error)}</div>` : ''}
        <div class="result" data-res></div>
      </form>`).join('');
    $('tabBody').querySelectorAll('form.card').forEach((form) => {
      const def = list.find((x) => x.id === form.dataset.id);
      const res = form.querySelector('[data-res]');
      const say = (ok, msg) => { res.className = 'result ' + (ok ? 'ok' : 'err'); res.textContent = msg; };
      const collect = () => {
        const values = {};
        for (const f of def.fields) {
          const el = form.elements[f.key];
          values[f.key] = f.type === 'bool' ? el.checked : el.value;
        }
        return { enabled: form.elements.__enabled.checked, values };
      };
      const save = async () => { await api('PUT', `/api/admin/integrations/${def.id}`, collect()); form.querySelectorAll('input[type=password]').forEach((x) => { x.value = ''; }); };
      form.onsubmit = async (e) => { e.preventDefault(); try { await save(); say(true, 'Opgeslagen'); } catch (err) { say(false, err.message); } };
      form.querySelectorAll('[data-act]').forEach((b) => { b.onclick = async () => {
        say(true, b.dataset.act === 'test' ? 'Testen…' : 'Synchroniseren…'); res.className = 'result muted';
        try {
          await save();
          const r = await api('POST', `/api/admin/integrations/${def.id}/${b.dataset.act}`);
          say(true, r.message);
          if (b.dataset.act === 'sync') { state.devices = await api('GET', '/api/devices'); renderAll(); }
        } catch (err) { say(false, err.message); }
      }; });
    });
  }

  async function tabGeneral() {
    const { schema, values } = await api('GET', '/api/admin/settings');
    $('tabBody').innerHTML = `<form id="genForm" class="form">${Object.entries(schema).map(([k, s]) => fieldInput({ key: k, label: s.label, type: s.type }, values[k])).join('')}
      <div class="actions"><button type="submit">Opslaan</button></div><p class="result" id="genMsg"></p></form>`;
    $('genForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const v = await api('PUT', '/api/admin/settings', Object.fromEntries(new FormData(e.target)));
        setAppName(v.app_name); $('genMsg').className = 'result ok'; $('genMsg').textContent = 'Opgeslagen';
      } catch (err) { $('genMsg').className = 'result err'; $('genMsg').textContent = err.message; }
    };
  }

  async function tabUsers() {
    const users = await api('GET', '/api/users');
    $('tabBody').innerHTML = `<table class="list"><tr><th>Gebruiker</th><th>Rol</th><th>Camerabeelden</th><th>Laatst aangemeld</th><th>Sessies</th><th></th></tr>
      ${users.map((u) => `<tr data-id="${u.id}">
        <td>${esc(u.username)}${u.disabled ? ' <span class="pill">geblokkeerd</span>' : ''}</td>
        <td><select data-f="role"><option value="viewer" ${u.role === 'viewer' ? 'selected' : ''}>Kijker</option><option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Beheerder</option></select></td>
        <td><input type="checkbox" data-f="can_view_cameras" ${u.can_view_cameras || u.role === 'admin' ? 'checked' : ''} ${u.role === 'admin' ? 'disabled' : ''}></td>
        <td class="small">${esc(fmtTime(u.last_login))}</td><td>${u.sessions}</td>
        <td class="row" style="margin:0"><button class="ghost" data-a="pw">Wachtwoord</button><button class="ghost" data-a="block">${u.disabled ? 'Deblokkeren' : 'Blokkeren'}</button>
          <button class="ghost" data-a="logout">Afmelden</button><button class="danger" data-a="del">Verwijderen</button></td></tr>`).join('')}</table>
      <h3 style="margin-top:20px">Nieuwe gebruiker</h3>
      <form id="newUser" class="grid2">
        <label>Gebruikersnaam<input name="username" required autocomplete="off"></label>
        <label>Wachtwoord<input name="password" type="password" required autocomplete="new-password"></label>
        <label>Rol<select name="role"><option value="viewer">Kijker</option><option value="admin">Beheerder</option></select></label>
        <label class="chk"><input type="checkbox" name="can_view_cameras">Mag camerabeelden zien</label>
        <div><button type="submit">Toevoegen</button></div>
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
        cell.innerHTML = '<input type="password" placeholder="Nieuw wachtwoord" autocomplete="new-password"><button>Opslaan</button>';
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

  function tabData() {
    $('tabBody').innerHTML = `<div class="card"><h3>Excel importeren</h3>
      <p class="desc">Lees <code>NetwerkVTIZ.xlsx</code> (opnieuw) in. Gegevens uit Excel worden bijgewerkt; posities, bevestigingen en notities blijven behouden.
      De kolommen met gebruikersnamen en wachtwoorden worden nooit gelezen.</p>
      <div class="row"><button id="impBtn">Bestand kiezen…</button><span class="result" id="impMsg"></span></div></div>`;
    $('impBtn').onclick = () => $('importFile').click();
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
