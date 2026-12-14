// Monitoring zoals PRTG/SmokePing: sensoren (ping, TCP-poort, HTTP) per toestel, met geschiedenis, status en meldingen.
// Ping: per ronde N pakketjes (SmokePing-stijl) → min/percentielen/max en verlies. Valt terug op TCP als ICMP niet mag.
const { spawn } = require('child_process');
const net = require('net');
const db = require('./db');
const settings = require('./settings');

db.exec(`
CREATE TABLE IF NOT EXISTS sensors (
  id INTEGER PRIMARY KEY, device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, origin TEXT NOT NULL DEFAULT 'manual',
  warn_ms REAL, warn_loss REAL, state TEXT NOT NULL DEFAULT 'unknown', message TEXT, value REAL, loss REAL,
  last_check INTEGER, state_since INTEGER, fails INTEGER NOT NULL DEFAULT 0, method TEXT,
  UNIQUE(device_id, kind, target)
);
CREATE TABLE IF NOT EXISTS mon_raw (sensor_id INTEGER NOT NULL, t INTEGER NOT NULL, n INTEGER, lost INTEGER, min REAL, p10 REAL, p25 REAL, p50 REAL, p75 REAL, p90 REAL, max REAL);
CREATE INDEX IF NOT EXISTS mon_raw_st ON mon_raw(sensor_id, t);
CREATE TABLE IF NOT EXISTS mon_hour (sensor_id INTEGER NOT NULL, t INTEGER NOT NULL, n INTEGER, lost INTEGER, min REAL, p10 REAL, p25 REAL, p50 REAL, p75 REAL, p90 REAL, max REAL,
  checks INTEGER, ok INTEGER, PRIMARY KEY(sensor_id, t));
CREATE TABLE IF NOT EXISTS mon_events (id INTEGER PRIMARY KEY, sensor_id INTEGER, device_id INTEGER, t INTEGER NOT NULL, state TEXT, message TEXT);
CREATE INDEX IF NOT EXISTS mon_events_t ON mon_events(t);
`);

const PORTS = { camera: [554, 80, 443], ap: [443, 22], switch: [443, 22, 80], shelly: [80], loxone: [80, 443], modbus: [502, 80], sma: [502, 443, 80], overig: [80, 443, 22] };
const KINDS = ['ping', 'tcp', 'http'];
const now = () => Math.floor(Date.now() / 1000);
const hostOf = (ip) => String(ip || '').split(':')[0];
const validHost = (h) => /^[\w.-]{1,253}$/.test(h);

// ---------- metingen ----------
let icmpOk = null; // null = nog niet getest
// ping-uitvoer: één regel per antwoord met time=…
async function ping(host, count) {
  const out = await new Promise((resolve, reject) => {
    if (!validHost(host)) return reject(new Error('Ongeldig adres'));
    const p = spawn('ping', ['-n', '-c', String(count), '-i', '0.2', '-W', '1', '-w', String(Math.ceil(count * 0.2 + 2)), host], { stdio: ['ignore', 'pipe', 'pipe'] });
    let o = '', e = '';
    p.stdout.on('data', (b) => { o += b; });
    p.stderr.on('data', (b) => { e += b; });
    p.on('error', reject);
    p.on('close', () => {
      if (/not permitted|permission denied|operation not permitted/i.test(e) && !/time=/.test(o)) return reject(Object.assign(new Error('ICMP niet toegestaan'), { noIcmp: true }));
      if (/unknown host|name or service not known|temporary failure/i.test(e)) return reject(new Error('Naam niet gevonden'));
      resolve(o);
    });
  });
  const rtts = [...out.matchAll(/time[=<]([\d.]+)\s*ms/g)].map((m) => Number(m[1]));
  return { n: count, rtts };
}

function tcpOnce(host, port, timeout = 1500) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const s = net.connect({ host, port });
    const done = (ok) => { s.destroy(); resolve(ok ? Number(process.hrtime.bigint() - t0) / 1e6 : null); };
    s.setTimeout(timeout, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', (e) => done(e.code === 'ECONNREFUSED')); // geweigerd = toestel leeft wel
  });
}
async function tcpPing(host, ports, count) {
  let port = null;
  for (const p of ports) { if ((await tcpOnce(host, p)) != null) { port = p; break; } }
  if (!port) return { n: count, rtts: [], port: ports[0] };
  const rtts = [];
  for (let i = 0; i < count; i++) { const ms = await tcpOnce(host, port); if (ms != null) rtts.push(ms); await new Promise((r) => setTimeout(r, 100)); }
  return { n: count, rtts, port };
}

async function httpCheck(url) {
  const { request } = require('./integrations/http');
  const t0 = Date.now();
  try {
    const res = await request(url, { raw: true, timeout: 10000, verifyTls: false });
    const ms = Date.now() - t0;
    await res.arrayBuffer().catch(() => {});
    return { n: 1, rtts: res.status < 400 ? [ms] : [], status: res.status };
  } catch (e) { return { n: 1, rtts: [], error: e.message }; }
}

const pct = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.max(0, Math.round((p / 100) * (a.length - 1))))] : null);
function stats(r) {
  const a = [...r.rtts].sort((x, y) => x - y);
  return { n: r.n, lost: r.n - a.length, min: a[0] ?? null, p10: pct(a, 10), p25: pct(a, 25), p50: pct(a, 50), p75: pct(a, 75), p90: pct(a, 90), max: a[a.length - 1] ?? null };
}

async function measure(sensor, device) {
  const count = Math.min(20, Math.max(3, settings.get('monitor_pings')));
  const host = hostOf(device.ip);
  const explicitPort = Number(String(device.ip || '').split(':')[1]) || null;
  if (sensor.kind === 'ping') {
    if (icmpOk !== false && !explicitPort) {
      try { const r = await ping(host, count); icmpOk = true; return { ...r, method: 'icmp' }; }
      catch (e) { if (!e.noIcmp) throw e; icmpOk = false; console.warn('[monitor] ICMP niet toegestaan in de container; TCP-ping wordt gebruikt'); }
    }
    const r = await tcpPing(host, explicitPort ? [explicitPort] : PORTS[device.type] || PORTS.overig, Math.min(count, 5));
    return { ...r, method: `tcp/${r.port}` };
  }
  if (sensor.kind === 'tcp') { const r = await tcpPing(host, [Number(sensor.target)], 3); return { ...r, method: `tcp/${sensor.target}` }; }
  if (sensor.kind === 'http') { const r = await httpCheck(sensor.target); return { ...r, method: r.status ? `http ${r.status}` : 'http' }; }
  throw new Error('Onbekend sensortype');
}

// ---------- status ----------
const STATE_TXT = { up: 'In orde', warning: 'Waarschuwing', down: 'Niet bereikbaar', paused: 'Gepauzeerd', unknown: 'Nog geen meting' };
const fmt = (ms) => (ms == null ? '–' : ms < 1 ? ms.toFixed(2) + ' ms' : ms < 10 ? ms.toFixed(1) + ' ms' : Math.round(ms) + ' ms');

function evaluate(sensor, s, extra) {
  const warnMs = sensor.warn_ms ?? settings.get('monitor_warn_ms');
  const warnLoss = sensor.warn_loss ?? settings.get('monitor_warn_loss');
  const downAfter = Math.max(1, settings.get('monitor_down_after'));
  const lossPct = s.n ? (s.lost / s.n) * 100 : 100;
  if (s.lost >= s.n) {
    const fails = sensor.fails + 1;
    const msg = extra.error || (extra.status ? `HTTP ${extra.status}` : sensor.kind === 'ping' ? 'Geen antwoord' : sensor.kind === 'tcp' ? `Poort ${sensor.target} dicht` : 'Geen antwoord');
    return { fails, state: fails >= downAfter ? 'down' : sensor.state === 'down' ? 'down' : 'warning', message: fails >= downAfter ? msg : `${msg} (${fails}/${downAfter})`, lossPct };
  }
  const warn = [];
  if (lossPct >= warnLoss && lossPct > 0) warn.push(`${Math.round(lossPct)}% verlies`);
  if (warnMs && s.p50 >= warnMs) warn.push(`mediaan ${fmt(s.p50)}`);
  return { fails: 0, state: warn.length ? 'warning' : 'up', message: warn.length ? warn.join(', ') : `${fmt(s.p50)}${lossPct ? ` · ${Math.round(lossPct)}% verlies` : ''}`, lossPct };
}

const BETTER = ['synology', 'aruba', 'shelly', 'loxone', 'modbus', 'unifi'];
function applyDeviceStatus(device, sensor, state, message) {
  if (sensor.kind !== 'ping') return;
  const enabled = new Set(db.prepare('SELECT id FROM integrations WHERE enabled = 1').all().map((r) => r.id));
  if (BETTER.includes(device.status_source) && enabled.has(device.status_source) && state !== 'down') return;
  const st = state === 'up' ? 'online' : state === 'down' ? 'offline' : state === 'warning' ? 'warning' : null;
  if (st) require('./integrations/devices').setStatus(device.id, st, 'monitor', message);
}

async function check(sensor) {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(sensor.device_id);
  if (!device) return;
  let r, s, extra = {};
  try { r = await measure(sensor, device); extra = r; s = stats(r); }
  catch (e) { s = { n: 1, lost: 1 }; extra = { error: e.message }; }
  const t = now();
  db.prepare('INSERT INTO mon_raw (sensor_id, t, n, lost, min, p10, p25, p50, p75, p90, max) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(sensor.id, t, s.n, s.lost, s.min ?? null, s.p10 ?? null, s.p25 ?? null, s.p50 ?? null, s.p75 ?? null, s.p90 ?? null, s.max ?? null);
  const ev = evaluate(sensor, s, extra);
  const changed = ev.state !== sensor.state;
  db.prepare('UPDATE sensors SET state = ?, message = ?, value = ?, loss = ?, last_check = ?, fails = ?, method = ?, state_since = CASE WHEN ? THEN ? ELSE state_since END WHERE id = ?')
    .run(ev.state, ev.message, s.p50 ?? null, ev.lossPct, t, ev.fails, extra.method || null, changed ? 1 : 0, t, sensor.id);
  applyDeviceStatus(device, sensor, ev.state, ev.message);
  if (changed && sensor.state !== 'unknown' || changed && ev.state === 'down') {
    db.prepare('INSERT INTO mon_events (sensor_id, device_id, t, state, message) VALUES (?,?,?,?,?)').run(sensor.id, device.id, t, ev.state, ev.message);
    require('./alerts').notify({ device, sensor, from: sensor.state, to: ev.state, message: ev.message }).catch((e) => console.warn('[meldingen]', e.message));
  }
}

// ---------- automatisch sensoren aanmaken ----------
function autoSensors() {
  const types = new Set(String(settings.get('monitor_types') || '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean));
  const devs = db.prepare(`SELECT id, type, ip, extra FROM devices WHERE ip IS NOT NULL AND ip != ''`).all();
  const ins = db.prepare(`INSERT OR IGNORE INTO sensors (device_id, kind, target, origin) VALUES (?, 'ping', '', 'auto')`);
  for (const d of devs) {
    if (!types.has(d.type)) continue;
    let ex = {}; try { ex = JSON.parse(d.extra || '{}'); } catch { /* */ }
    if (ex.netwerk) continue; // apart netwerk (bv. UniFi IoT): enkel als je het zelf aanzet
    ins.run(d.id);
  }
  db.prepare('DELETE FROM sensors WHERE device_id NOT IN (SELECT id FROM devices)').run();
  // auto-sensoren van toestellen die niet meer in aanmerking komen opruimen
  db.prepare(`DELETE FROM sensors WHERE origin = 'auto' AND device_id IN (SELECT id FROM devices WHERE ip IS NULL OR ip = '')`).run();
}

// ---------- samenvatten en opruimen ----------
function rollup() {
  const last = db.prepare('SELECT MAX(t) m FROM mon_hour').get().m;
  const from = last != null ? last + 3600 : (db.prepare('SELECT MIN(t) m FROM mon_raw').get().m ?? now());
  const until = Math.floor(now() / 3600) * 3600; // enkel volledige uren
  for (let h = Math.floor(from / 3600) * 3600; h < until; h += 3600) {
    db.prepare(`INSERT OR REPLACE INTO mon_hour (sensor_id, t, n, lost, min, p10, p25, p50, p75, p90, max, checks, ok)
      SELECT sensor_id, ?, SUM(n), SUM(lost), MIN(min), AVG(p10), AVG(p25), AVG(p50), AVG(p75), AVG(p90), MAX(max), COUNT(*), SUM(CASE WHEN lost < n THEN 1 ELSE 0 END)
      FROM mon_raw WHERE t >= ? AND t < ? GROUP BY sensor_id`).run(h, h, h + 3600);
  }
  const t = now();
  db.prepare('DELETE FROM mon_raw WHERE t < ?').run(t - Math.max(1, settings.get('monitor_raw_days')) * 86400);
  db.prepare('DELETE FROM mon_hour WHERE t < ?').run(t - 400 * 86400);
  db.prepare('DELETE FROM mon_events WHERE t < ?').run(t - 365 * 86400);
}

// ---------- planner ----------
let busy = false, lastRound = 0, lastRollup = 0;
async function round(force = false) {
  if (busy) return;
  const every = Math.max(20, settings.get('monitor_interval_sec')) * 1000;
  if (!settings.get('monitor_enabled') || (!force && Date.now() - lastRound < every - 1000)) return;
  busy = true; lastRound = Date.now();
  try {
    autoSensors();
    const list = db.prepare('SELECT * FROM sensors WHERE enabled = 1').all();
    const conc = 16;
    for (let i = 0; i < list.length; i += conc) await Promise.all(list.slice(i, i + conc).map((s) => check(s).catch((e) => console.warn('[monitor]', e.message))));
    if (Date.now() - lastRollup > 10 * 60e3) { lastRollup = Date.now(); rollup(); }
  } finally { busy = false; }
}
function start() {
  db.prepare(`UPDATE sensors SET state = 'paused' WHERE enabled = 0`).run();
  setInterval(() => round().catch((e) => console.warn('[monitor]', e.message)), 5000).unref();
}

// ---------- opvragen ----------
function uptime(sensorId, seconds) {
  const from = now() - seconds;
  if (seconds <= 2 * 86400) {
    const r = db.prepare('SELECT COUNT(*) c, SUM(CASE WHEN lost < n THEN 1 ELSE 0 END) ok FROM mon_raw WHERE sensor_id = ? AND t >= ?').get(sensorId, from);
    return r.c ? (r.ok / r.c) * 100 : null;
  }
  const h = db.prepare('SELECT SUM(checks) c, SUM(ok) ok FROM mon_hour WHERE sensor_id = ? AND t >= ?').get(sensorId, from);
  return h.c ? (h.ok / h.c) * 100 : null;
}

const RANGES = { '3h': 3 * 3600, '24h': 86400, '7d': 7 * 86400, '30d': 30 * 86400, '1y': 365 * 86400 };
function history(sensorId, range = '24h') {
  const span = RANGES[range] || 86400;
  const from = now() - span;
  const rawDays = settings.get('monitor_raw_days');
  const useRaw = span <= Math.min(2, rawDays) * 86400;
  const buckets = 240;
  const size = Math.max(useRaw ? 60 : 3600, Math.ceil(span / buckets));
  const tbl = useRaw ? 'mon_raw' : 'mon_hour';
  const rows = db.prepare(`SELECT (t / ?) * ? AS b, SUM(n) n, SUM(lost) lost, MIN(min) min, AVG(p10) p10, AVG(p25) p25, AVG(p50) p50, AVG(p75) p75, AVG(p90) p90, MAX(max) max
    FROM ${tbl} WHERE sensor_id = ? AND t >= ? GROUP BY b ORDER BY b`).all(size, size, sensorId, from);
  return { range, from, to: now(), bucket: size, points: rows.map((r) => ({ t: r.b, n: r.n, lost: r.lost, min: r.min, p10: r.p10, p25: r.p25, p50: r.p50, p75: r.p75, p90: r.p90, max: r.max })) };
}

function sensorOut(s) {
  return { ...s, enabled: !!s.enabled, state_txt: STATE_TXT[s.state] || s.state, uptime24: uptime(s.id, 86400), uptime30: uptime(s.id, 30 * 86400) };
}

function overview() {
  const list = db.prepare(`SELECT s.*, d.name device_name, d.type device_type, d.room_code, d.gebouw, d.ip, d.ignore_until, d.ignore_reason FROM sensors s JOIN devices d ON d.id = s.device_id`).all();
  const isIgnored = require('./dedupe').isIgnored;
  const spark = db.prepare('SELECT p50, lost, n FROM mon_raw WHERE sensor_id = ? ORDER BY t DESC LIMIT 40');
  const counts = { up: 0, warning: 0, down: 0, paused: 0, unknown: 0, ignored: 0 };
  const out = list.map((s) => {
    let st = s.enabled ? s.state : 'paused';
    if (st !== 'up' && st !== 'paused' && isIgnored(s)) st = 'ignored';
    counts[st] = (counts[st] || 0) + 1;
    return { ...sensorOut({ ...s, state: st }), spark: spark.all(s.id).reverse() };
  });
  const order = { down: 0, warning: 1, unknown: 2, up: 3, ignored: 4, paused: 5 };
  out.sort((a, b) => order[a.state] - order[b.state] || String(a.device_name).localeCompare(String(b.device_name), 'nl', { numeric: true }));
  return { enabled: !!settings.get('monitor_enabled'), icmp: icmpOk, interval: settings.get('monitor_interval_sec'), counts, sensors: out,
    events: db.prepare(`SELECT e.*, d.name device_name, s.kind, s.target FROM mon_events e LEFT JOIN devices d ON d.id = e.device_id LEFT JOIN sensors s ON s.id = e.sensor_id ORDER BY e.t DESC LIMIT 50`).all() };
}

function forDevice(id) {
  return db.prepare('SELECT * FROM sensors WHERE device_id = ? ORDER BY kind, target').all(id).map((s) => sensorOut({ ...s, state: s.enabled ? s.state : 'paused' }));
}

async function checkNow(id) {
  const s = db.prepare('SELECT * FROM sensors WHERE id = ?').get(id);
  if (!s) throw new Error('Sensor niet gevonden');
  await check(s);
  return sensorOut(db.prepare('SELECT * FROM sensors WHERE id = ?').get(id));
}

module.exports = { KINDS, start, round, overview, forDevice, history, checkNow, autoSensors, STATE_TXT };
