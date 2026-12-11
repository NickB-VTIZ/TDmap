// HPE Aruba Networking Central (klassieke API Gateway, OAuth2)
// Tokens maak je in Central: Organization > Platform Integration > REST API > "Create New Token".
// TDmap vernieuwt het access token zelf met het refresh token en bewaart beide versleuteld.
const { request, baseUrl } = require('./http');
const { upsert, setStatus } = require('./devices');
const store = require('./store');
const db = require('../db');
const traffic = require('../traffic');

// Twee varianten:
//  - "new":     New Central op HPE GreenLake. Personal API client (Client ID + secret) uit GreenLake >
//               Manage Workspace > Personal API clients. TDmap haalt zelf een token (client credentials, ~2 u geldig).
//  - "classic": klassieke Central API Gateway met access/refresh token.
const TOKEN_URL = 'https://sso.common.cloud.hpe.com/as/token.oauth2';
let newToken = { value: null, exp: 0, key: '' };

const def = {
  id: 'aruba',
  name: 'HPE Aruba Central',
  description: 'Access points en switches: status, IP, clients, poorten.',
  help: 'New Central: maak in GreenLake een Personal API client en vul Client ID en secret in; tokens haalt TDmap zelf. Basis-URL per cluster: EU-1 de1, EU-Central2 de2, EU-Central3 de3 (https://deX.api.central.arubanetworks.com). Classic Central: API Gateway-URL plus access- en refresh token.',
  fields: [
    { key: 'mode', label: 'Variant', type: 'select', default: 'new', options: [['new', 'New Central (GreenLake)'], ['classic', 'Classic Central']] },
    { key: 'url', label: 'Basis-URL API', type: 'url', placeholder: 'https://de3.api.central.arubanetworks.com' },
    { key: 'client_id', label: 'Client ID', type: 'text' },
    { key: 'client_secret', label: 'Client secret', type: 'secret' },
    { key: 'access_token', label: 'Access token (enkel Classic)', type: 'secret' },
    { key: 'refresh_token', label: 'Refresh token (enkel Classic)', type: 'secret' },
    { key: 'interval_min', label: 'Synchroniseren elke (min.)', type: 'number', default: 5 },
  ],
};

const isNew = (cfg) => (cfg.mode || 'new') === 'new';

async function greenlakeToken(cfg) {
  const key = `${cfg.client_id}`;
  if (newToken.value && newToken.key === key && Date.now() < newToken.exp - 60e3) return newToken.value;
  if (!cfg.client_id || !cfg.client_secret) throw new Error('Client ID en secret zijn verplicht');
  let r;
  try {
    r = await request(TOKEN_URL, { method: 'POST', form: { grant_type: 'client_credentials', client_id: cfg.client_id, client_secret: cfg.client_secret } });
  } catch (e) {
    if (e.status === 400 || e.status === 401) throw new Error('GreenLake weigert de client ID/secret (controleer of de API client nog bestaat)');
    throw e;
  }
  if (!r?.access_token) throw new Error('Geen token ontvangen van GreenLake');
  newToken = { value: r.access_token, exp: Date.now() + (Number(r.expires_in) || 7200) * 1000, key };
  return newToken.value;
}

async function refresh(cfg) {
  if (!cfg.refresh_token || !cfg.client_id || !cfg.client_secret) throw new Error('Token verlopen en geen refresh token / client gegevens ingesteld');
  const q = new URLSearchParams({ client_id: cfg.client_id, client_secret: cfg.client_secret, grant_type: 'refresh_token', refresh_token: cfg.refresh_token });
  const r = await request(`${baseUrl(cfg.url)}/oauth2/token?${q}`, { method: 'POST' });
  if (!r?.access_token) throw new Error('Token vernieuwen mislukt');
  store.updateSecrets('aruba', { access_token: r.access_token, refresh_token: r.refresh_token || cfg.refresh_token });
  cfg.access_token = r.access_token;
  cfg.refresh_token = r.refresh_token || cfg.refresh_token;
}

async function api(cfg, path, params = {}) {
  const url = `${baseUrl(cfg.url)}${path}?${new URLSearchParams(params)}`;
  if (isNew(cfg)) {
    const call = async () => request(url, { headers: { Authorization: `Bearer ${await greenlakeToken(cfg)}`, Accept: 'application/json' }, timeout: 20000 });
    try { return await call(); }
    catch (e) {
      if (e.status === 401) { newToken.value = null; return call(); }
      if (e.status === 403) throw new Error('Geen rechten: geef de API client in GreenLake toegang tot de Central-service (rol met lees-/monitoringrechten)');
      if (e.status === 404) throw new Error('Pad niet gevonden: controleer de basis-URL (cluster)');
      throw e;
    }
  }
  const call = () => request(url, { headers: { Authorization: `Bearer ${cfg.access_token}`, Accept: 'application/json' }, timeout: 20000 });
  try {
    if (!cfg.access_token) await refresh(cfg);
    return await call();
  } catch (e) {
    if (e.status === 401) { await refresh(cfg); return call(); }
    throw e;
  }
}

async function all(cfg, path, key) {
  const out = [];
  for (let offset = 0; offset < 10000; offset += 1000) {
    const r = await api(cfg, path, { limit: 1000, offset });
    const items = r?.[key] || [];
    out.push(...items);
    if (items.length < 1000) break;
  }
  return out;
}

// New Central: lijsten met cursor ("next")
// GA-versie (v1) eerst, anders de oudere v1alpha1
async function allNewAny(cfg, kind) {
  try { return await allNew(cfg, `/network-monitoring/v1/${kind}`); }
  catch (e) { if (e.status === 404 || e.status === 400) return allNew(cfg, `/network-monitoring/v1alpha1/${kind}`); throw e; }
}

async function allNew(cfg, path) {
  const out = [];
  let next = null;
  for (let i = 0; i < 50; i++) {
    const r = await api(cfg, path, { limit: 100, ...(next ? { next } : {}) });
    out.push(...(r?.items || []));
    next = r?.next;
    if (!next || !(r?.items || []).length) break;
  }
  return out;
}

def.test = async (cfg) => {
  if (isNew(cfg)) {
    const r = await api(cfg, '/network-monitoring/v1alpha1/aps', { limit: 1 });
    return `Verbonden met New Central. ${r?.total ?? r?.count ?? 0} access points.`;
  }
  const r = await api(cfg, '/monitoring/v2/aps', { limit: 1 });
  return `Verbonden met Classic Central. ${r?.total ?? r?.count ?? 0} access points.`;
};

const st = (s) => (String(s).toLowerCase() === 'up' ? 'online' : String(s).toLowerCase() === 'down' ? 'offline' : 'unknown');

// Velden van New Central defensief uitlezen (API is nog in v1alpha1)
const pick = (o, ...keys) => { for (const k of keys) if (o?.[k] != null && o[k] !== '') return o[k]; return null; };
const stNew = (s) => {
  const v = String(s || '').toLowerCase();
  if (['online', 'up', 'connected'].includes(v)) return 'online';
  if (['offline', 'down', 'disconnected'].includes(v)) return 'offline';
  return v ? 'warning' : 'unknown';
};

async function syncNew(cfg) {
  const aps = await allNewAny(cfg, 'aps');
  const sws = await allNewAny(cfg, 'switches');
  let created = 0;
  for (const [list, type] of [[aps, 'ap'], [sws, 'switch']]) {
    for (const a of list) {
      const serial = pick(a, 'serialNumber', 'serial', 'id');
      const r = upsert({
        source_key: `aruba:${serial}`, type, name: pick(a, 'deviceName', 'name', 'hostname') || serial,
        ip: pick(a, 'ipv4', 'ipAddress', 'ip'), mac: pick(a, 'macAddress', 'mac'), serial, model: pick(a, 'model', 'partNumber'), merk: 'Aruba',
        extra: { firmware: pick(a, 'firmwareVersion', 'softwareVersion'), site: pick(a, 'siteName', 'siteId'), site_id: pick(a, 'siteId'), switch_type: pick(a, 'switchType', 'deviceType'), aruba_naam: pick(a, 'deviceName', 'name') },
      });
      if (r.created) created++;
      const status = pick(a, 'status', 'deviceStatus', 'health');
      setStatus(r.id, stNew(status), 'aruba', status, { clients: pick(a, 'clientCount', 'clients'), uptime_s: pick(a, 'uptimeInSeconds', 'uptime') });
    }
  }
  // als een Excel-switch via IP gekoppeld werd: Aruba-naam overnemen en poorttoestellen meenemen
  for (const s of sws) {
    const ip = pick(s, 'ipv4', 'ipAddress', 'ip'), name = pick(s, 'deviceName', 'name');
    if (!ip || !name) continue;
    const d = db.prepare(`SELECT id, name, extra FROM devices WHERE type = 'switch' AND ip = ?`).get(ip);
    if (d && d.name !== name) {
      const ex = { ...(d.extra ? JSON.parse(d.extra) : {}), excel_naam: JSON.parse(d.extra || '{}').excel_naam || d.name };
      db.prepare('UPDATE devices SET name = ?, extra = ? WHERE id = ?').run(name, JSON.stringify(ex), d.id);
      db.prepare('UPDATE devices SET switch_name = ? WHERE switch_name = ?').run(name, d.name);
    }
  }
  await refreshAllPorts(cfg);
  let nClients = 0;
  try {
    const cl = await allNewAny(cfg, 'clients');
    traffic.setClients(cl.map((c) => ({
      ip: pick(c, 'ipv4', 'ipAddress', 'ip'), mac: pick(c, 'macAddress', 'mac'), name: pick(c, 'name', 'clientName', 'hostname', 'username'),
      serial: pick(c, 'connectedDeviceSerial', 'associatedDeviceSerial', 'connectedDeviceSerialNumber', 'apSerial', 'switchSerial', 'deviceSerial')
        || c.connectedDevice?.serialNumber || c.associatedDevice?.serialNumber || null,
      port: pick(c, 'connectedPort', 'interfaceName', 'port', 'portNumber'),
      type: pick(c, 'type', 'clientConnectionType', 'connectionType'), ssid: pick(c, 'wlanName', 'ssid', 'network', 'networkName'),
      vlan: pick(c, 'vlanId', 'vlan'), signaal: pick(c, 'signalStrength', 'rssi', 'snr', 'signalDb'), os: pick(c, 'osType', 'os', 'deviceType', 'clientCategory'),
      fabrikant: pick(c, 'manufacturer', 'vendor'), sinds: pick(c, 'connectedSince', 'connectedAt', 'lastSeenAt'), bron: 'aruba',
    })), 'aruba');
    nClients = cl.length;
  } catch (e) { console.warn('[aruba] clients:', e.message); }
  return `${aps.length} AP's, ${sws.length} switches en ${nClients} clients bijgewerkt, ${created} nieuw.`;
}

async function classicClients(cfg) {
  const out = [];
  for (const [path, key] of [['/monitoring/v1/clients/wireless', 'clients'], ['/monitoring/v1/clients/wired', 'clients']]) {
    try {
      const list = await all(cfg, path, key);
      for (const c of list) out.push({ ip: c.ip_address, mac: c.macaddr, name: c.name || c.username, serial: c.associated_device, port: c.interface_port || null });
    } catch (e) { console.warn('[aruba] clients:', e.message); }
  }
  traffic.setClients(out);
  return out.length;
}

def.sync = async (cfg) => {
  if (isNew(cfg)) return syncNew(cfg);
  const aps = await all(cfg, '/monitoring/v2/aps', 'aps');
  const sws = await all(cfg, '/monitoring/v1/switches', 'switches');
  let created = 0;
  for (const a of aps) {
    const r = upsert({ source_key: `aruba:${a.serial}`, type: 'ap', name: a.name, ip: a.ip_address, mac: a.macaddr, serial: a.serial, model: a.model, merk: 'Aruba',
      extra: { firmware: a.firmware_version, groep: a.group_name, site: a.site } });
    if (r.created) created++;
    setStatus(r.id, st(a.status), 'aruba', a.status, { clients: a.client_count, uptime_s: a.uptime });
  }
  for (const s of sws) {
    const r = upsert({ source_key: `aruba:${s.serial}`, type: 'switch', name: s.name, ip: s.ip_address, mac: s.macaddr, serial: s.serial, model: s.model, merk: 'Aruba',
      extra: { firmware: s.firmware_version, groep: s.group_name, site: s.site, switch_type: s.switch_type } });
    if (r.created) created++;
    setStatus(r.id, st(s.status), 'aruba', s.status, { uptime_s: s.uptime, poe_w: s.poe_consumption });
  }
  await refreshAllPorts(cfg);
  const nClients = await classicClients(cfg);
  return `${aps.length} AP's, ${sws.length} switches en ${nClients} clients bijgewerkt, ${created} nieuw.`;
};

// Live poorten van alle switches bewaren (voor poortkleuren en verbindingslijnen)
function storePorts(id, ports) {
  const n = ports.map((p) => parseInt(String(p.port).split('/').pop(), 10)).filter((x) => Number.isFinite(x) && x <= 96);
  db.prepare(`UPDATE devices SET extra = json_set(COALESCE(extra,'{}'), '$.live_ports', json(?), '$.live_at', ?, '$.poort_aantal', ?) WHERE id = ?`)
    .run(JSON.stringify(ports), new Date().toISOString(), n.length ? Math.max(...n) : null, id);
}
async function refreshAllPorts(cfg) {
  const sws = db.prepare(`SELECT id, serial, extra FROM devices WHERE type = 'switch' AND serial IS NOT NULL`).all();
  for (const s of sws) {
    const ex = s.extra ? JSON.parse(s.extra) : {};
    try { storePorts(s.id, await def.switchPorts(cfg, s.serial, ex.switch_type, ex.site_id || ex.site)); } catch { /* volgende keer opnieuw */ }
  }
}
def.storePorts = storePorts;

// Poorten van één switch (op aanvraag vanuit het detailpaneel)
def.switchPorts = async (cfg, serial, switchType, siteId) => {
  if (isNew(cfg)) {
    const sn = encodeURIComponent(serial);
    let r;
    try { r = await api(cfg, `/network-monitoring/v1/switches/${sn}/interfaces`, { limit: 200 }); }
    catch (e) {
      if (e.status !== 404 && e.status !== 400) throw e;
      r = await api(cfg, `/network-monitoring/v1alpha1/switch/${sn}/interfaces`, siteId ? { 'site-id': siteId } : {});
    }
    // PoE apart (optioneel)
    const poe = new Map();
    try {
      const pr = await api(cfg, `/network-monitoring/v1/switches/${sn}/interface-poe`, { limit: 200 });
      for (const p of (pr?.items || [])) poe.set(String(pick(p, 'id', 'portIndex', 'name', 'interfaceName')), pick(p, 'powerDrawnInWatts', 'powerDrawn', 'poePower', 'power'));
    } catch { /* niet elke switch heeft PoE */ }
    const list = Array.isArray(r) ? r : (r?.items || r?.interfaces || []);
    return list.map((p) => {
      const id = String(pick(p, 'id', 'portIndex', 'portNumber', 'name', 'interfaceName') ?? '');
      const vlans = pick(p, 'nativeVlan', 'vlan', 'accessVlan', 'vlanId') ?? (Array.isArray(p.vlans) ? p.vlans.join(',') : null);
      const nb = p.neighbour || p.neighbor || p.lldpNeighbor || p.lldp;
      return {
        port: id, naam: pick(p, 'description', 'alias', 'name'), status: pick(p, 'operStatus', 'status', 'linkStatus'),
        admin: pick(p, 'adminStatus'), snelheid: pick(p, 'speed', 'speedMbps', 'negotiatedSpeed'), vlan: vlans,
        poe: poe.get(id) ?? pick(p, 'poePower', 'powerDrawn', 'poePowerDrawn'),
        buur: typeof nb === 'object' && nb ? (nb.systemName || nb.name || nb.deviceName || null) : (nb || pick(p, 'neighbourName', 'neighborName', 'connectedDevice')),
      };
    });
  }
  const path = /cx|aoscx/i.test(switchType || '') ? `/monitoring/v1/cx_switches/${encodeURIComponent(serial)}/ports` : `/monitoring/v1/switches/${encodeURIComponent(serial)}/ports`;
  const r = await api(cfg, path);
  return (r?.ports || []).map((p) => ({
    port: p.port_number || p.port, naam: p.name, status: p.status, snelheid: p.speed, vlan: p.vlan, poe: p.power_consumption, poe_status: p.poe_status,
    buur: p.neighbour_name || p.lldp_neighbor || null,
  }));
};

module.exports = def;
