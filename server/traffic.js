// Live internetverkeer: sessies van de Barracuda (per bron-IP) koppelen aan het AP of de switch
// waar die client op hangt (clientlijst uit Aruba Central). Alles in geheugen; niets wordt bewaard.
const db = require('./db');

const clients = new Map(); // ip -> { mac, name, serial, port, updated }
const prevBytes = new Map(); // sessie-id -> { bytes, t }
let state = { updated: null, total_bps: 0, unmapped_bps: 0, sessions: 0, devices: {}, top: [], error: null };

const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|169\.254\.|fc|fd|fe80|::1)/i.test(String(ip || ''));

function setClients(list, bron = null) {
  const now = Date.now();
  const seen = new Set();
  for (const c of list) if (c.ip) { clients.set(c.ip, { ...c, bron: c.bron || bron, updated: now }); seen.add(c.ip); }
  for (const [ip, c] of clients) {
    if (bron && c.bron === bron && !seen.has(ip)) clients.delete(ip); // niet meer verbonden volgens dezelfde bron
    else if (now - c.updated > 30 * 60e3) clients.delete(ip); // oud
  }
}

// TDmap-id van het toestel (AP/switch) waar een client op hangt
function clientDevice(c, bySerial) {
  if (!c) return null;
  if (c.device_id) return c.device_id;
  return (c.serial && bySerial.get(String(c.serial).toLowerCase())) || null;
}
const serialMap = () => new Map(db.prepare(`SELECT id, serial FROM devices WHERE serial IS NOT NULL`).all().map((d) => [String(d.serial).toLowerCase(), d.id]));

// Clients van één toestel
function clientsOf(id) {
  const bySerial = serialMap();
  return [...clients.values()].filter((c) => clientDevice(c, bySerial) === id);
}
function clientByIp(ip) { return clients.get(ip) || null; }

// sessions: [{ id, src, dst, bytes?, bps?, app? }]
function ingest(sessions) {
  const now = Date.now();
  const perIp = new Map();
  const seen = new Set();
  for (const s of sessions) {
    if (!s.src || !s.dst || !isPrivate(s.src) || isPrivate(s.dst)) continue; // enkel LAN -> internet
    let bps = s.bps == null || s.bps === '' ? NaN : Number(s.bps);
    if (!Number.isFinite(bps) && s.bytes != null && Number.isFinite(Number(s.bytes))) {
      const p = prevBytes.get(s.id);
      bps = p && now > p.t && s.bytes >= p.bytes ? ((s.bytes - p.bytes) * 8 * 1000) / (now - p.t) : 0;
      prevBytes.set(s.id, { bytes: Number(s.bytes), t: now });
    }
    seen.add(s.id);
    if (!Number.isFinite(bps) || bps <= 0) continue;
    const e = perIp.get(s.src) || { bps: 0, apps: new Map(), sessions: 0 };
    e.bps += bps; e.sessions++;
    if (s.app) e.apps.set(s.app, (e.apps.get(s.app) || 0) + bps);
    perIp.set(s.src, e);
  }
  for (const id of prevBytes.keys()) if (!seen.has(id)) prevBytes.delete(id);
  return ingestPerIp(perIp, sessions.length);
}

// perIp: Map ip -> { bps, apps: Map(app -> gewicht) } — gemeenschappelijk voor REST en IPFIX
function ingestPerIp(perIp, sessionCount = 0) {

  const bySerial = new Map(db.prepare(`SELECT id, serial FROM devices WHERE serial IS NOT NULL`).all().map((d) => [String(d.serial).toLowerCase(), d.id]));
  const byIp = new Map(db.prepare(`SELECT id, ip FROM devices WHERE ip IS NOT NULL`).all().map((d) => [d.ip, d.id]));
  const devices = {};
  let total = 0, unmapped = 0;
  const top = [];
  for (const [ip, e] of perIp) {
    total += e.bps;
    const c = clients.get(ip);
    const devId = clientDevice(c, bySerial) || byIp.get(ip) || null;
    const apps = [...e.apps.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([a]) => a);
    const entry = { ip, name: c?.name || null, mac: c?.mac || null, port: c?.port || null, bps: Math.round(e.bps), apps, device_id: devId };
    top.push(entry);
    if (!devId) { unmapped += e.bps; continue; }
    const d = devices[devId] || (devices[devId] = { bps: 0, clients: [] });
    d.bps += e.bps;
    d.clients.push(entry);
  }
  for (const d of Object.values(devices)) { d.bps = Math.round(d.bps); d.clients.sort((a, b) => b.bps - a.bps); d.clients = d.clients.slice(0, 15); }
  top.sort((a, b) => b.bps - a.bps);
  state = { updated: new Date().toISOString(), total_bps: Math.round(total), unmapped_bps: Math.round(unmapped), sessions: sessionCount,
    clients_known: clients.size, devices, top: top.slice(0, 25), error: null };
  return state;
}

// Bij welk toestel (AP/switch) hoort een client-IP? Via de Aruba-clientlijst, anders een toestel met dat IP.
function deviceForIp(ip) {
  const c = clients.get(ip);
  if (c?.device_id) return { id: c.device_id, client: c };
  if (c?.serial) { const d = db.prepare('SELECT id FROM devices WHERE lower(serial) = lower(?)').get(c.serial); if (d) return { id: d.id, client: c }; }
  const d = db.prepare('SELECT id FROM devices WHERE ip = ?').get(ip);
  return d ? { id: d.id, client: c || null } : { id: null, client: c || null };
}

function setError(msg) { state = { ...state, error: msg }; }

// Aantal verbonden clients per toestel (AP of switch), uit de clientlijst van Aruba
function clientCounts() {
  const bySerial = serialMap();
  const out = {};
  for (const c of clients.values()) {
    const id = clientDevice(c, bySerial);
    if (id) out[id] = (out[id] || 0) + 1;
  }
  return { per_device: out, total: clients.size };
}

// Wat de browser krijgt: kijkers zien enkel totalen per toestel, beheerders ook de clients
function view(isAdmin) {
  const cc = clientCounts();
  if (isAdmin) return { ...state, clients_per_device: cc.per_device, clients_total: cc.total };
  const devices = Object.fromEntries(Object.entries(state.devices).map(([id, d]) => [id, { bps: d.bps, clients: d.clients.length }]));
  return { updated: state.updated, total_bps: state.total_bps, unmapped_bps: state.unmapped_bps, devices, error: state.error ? 'Koppeling met fout' : null,
    clients_per_device: cc.per_device, clients_total: cc.total };
}

// Verbonden clients met een hostnaam (voor zoeken op persoon/laptop)
function clientsByHost() {
  const bySerial = serialMap();
  const m = new Map();
  for (const c of clients.values()) {
    const k = String(c.name || '').trim().toLowerCase().split('.')[0];
    if (k) m.set(k, { ...c, device_id: clientDevice(c, bySerial) });
  }
  return m;
}

function clientDeviceId(c) { return clientDevice(c, serialMap()); }

module.exports = { clientDeviceId, clientsByHost, clientsOf, clientByIp, setClients, ingest, ingestPerIp, view, setError, isPrivate, deviceForIp };
