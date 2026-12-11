// IPFIX-collector (RFC 7011) voor de Barracuda CloudGen Firewall.
// Ontvangt flow-records via UDP, telt bytes per client-IP en berekent daaruit de bandbreedte.
const dgram = require('dgram');

const IE = { octetDelta: 1, packetDelta: 2, protocol: 4, srcPort: 7, srcIp: 8, dstPort: 11, dstIp: 12, postOctetDelta: 23,
  octetTotal: 85, appName: 96, initiatorOctets: 231, responderOctets: 232 };

let sock = null, cfgKey = '';
const templates = new Map(); // `${exporter}|${domain}|${id}` -> [{ id, len, ent }]
const buckets = new Map(); // client-ip -> [{ t, bytes, app }]
const totals = new Map(); // flow-sleutel -> laatst gezien totaal (voor octetTotalCount)
const stats = { packets: 0, records: 0, rejected: 0, lastPacket: null, lastExporter: null, templates: 0, littleEndian: false };

const ipv4 = (b) => `${b[0]}.${b[1]}.${b[2]}.${b[3]}`;
const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|169\.254\.)/.test(ip);

function readUint(buf, off, len, le) {
  if (len === 1) return buf[off];
  if (len === 2) return le ? buf.readUInt16LE(off) : buf.readUInt16BE(off);
  if (len === 4) return le ? buf.readUInt32LE(off) : buf.readUInt32BE(off);
  if (len === 8) return Number(le ? buf.readBigUInt64LE(off) : buf.readBigUInt64BE(off));
  let v = 0; for (let i = 0; i < len; i++) v = v * 256 + buf[off + (le ? len - 1 - i : i)]; return v;
}

function parseTemplates(buf, start, end, key, options) {
  let o = start;
  while (o + 4 <= end) {
    const id = buf.readUInt16BE(o), count = buf.readUInt16BE(o + 2);
    o += options ? 6 : 4;
    if (id < 256 || count === 0) break;
    const fields = [];
    for (let i = 0; i < count && o + 4 <= end; i++) {
      let fid = buf.readUInt16BE(o); const len = buf.readUInt16BE(o + 2); o += 4;
      let ent = 0;
      if (fid & 0x8000) { fid &= 0x7fff; ent = buf.readUInt32BE(o); o += 4; }
      fields.push({ id: fid, len, ent });
    }
    templates.set(`${key}|${id}`, { fields, options });
  }
  stats.templates = templates.size;
}

function parseData(buf, start, end, tpl, now) {
  let o = start;
  const fixed = tpl.fields.every((f) => f.len !== 65535);
  const minLen = tpl.fields.reduce((a, f) => a + (f.len === 65535 ? 1 : f.len), 0);
  while (o + minLen <= end && (fixed ? true : o < end - 3)) {
    const r = {};
    for (const f of tpl.fields) {
      let len = f.len;
      if (len === 65535) { len = buf[o]; o += 1; if (len === 255) { len = buf.readUInt16BE(o); o += 2; } }
      if (o + len > end) return;
      if (f.ent === 0) {
        if (f.id === IE.srcIp || f.id === IE.dstIp) { if (len === 4) r[f.id] = ipv4(buf.subarray(o, o + 4)); }
        else if (f.id === IE.appName) r[f.id] = buf.toString('utf8', o, o + len).replace(/\0+$/, '');
        else if (len <= 8) r[f.id] = readUint(buf, o, len, stats.littleEndian);
      } else if (len > 2 && len < 64 && f.ent === 10704) {
        // Barracuda-velden: tekst (bv. toepassing) bijhouden als die leesbaar is
        const s = buf.toString('utf8', o, o + len).replace(/\0+$/, '');
        if (/^[\x20-\x7e]{3,}$/.test(s) && !r.app) r.app = s;
      }
      o += len;
    }
    if (!tpl.options) record(r, now);
    stats.records++;
  }
}

function record(r, now) {
  const src = r[IE.srcIp], dst = r[IE.dstIp];
  if (!src || !dst) return;
  // client is de kant met het privé-adres; enkel verkeer van/naar internet telt
  let client;
  if (isPrivate(src) && !isPrivate(dst)) client = src;
  else if (isPrivate(dst) && !isPrivate(src)) client = dst;
  else return;
  let bytes = 0;
  if (r[IE.initiatorOctets] != null || r[IE.responderOctets] != null) bytes = (r[IE.initiatorOctets] || 0) + (r[IE.responderOctets] || 0);
  else if (r[IE.octetDelta] != null || r[IE.postOctetDelta] != null) bytes = (r[IE.octetDelta] || 0) + (r[IE.postOctetDelta] || 0);
  else if (r[IE.octetTotal] != null) {
    const k = `${src}:${r[IE.srcPort]}-${dst}:${r[IE.dstPort]}/${r[IE.protocol]}`;
    const prev = totals.get(k) || 0;
    bytes = Math.max(0, r[IE.octetTotal] - prev);
    totals.set(k, r[IE.octetTotal]);
    if (totals.size > 200000) totals.clear();
  }
  if (!bytes) return;
  const arr = buckets.get(client) || [];
  const remote = client === src ? dst : src;
  arr.push({ t: now, bytes, app: r[IE.appName] || r.app || null, remote, port: client === src ? r[IE.dstPort] : r[IE.srcPort] });
  buckets.set(client, arr);
}

function onMessage(buf, rinfo, allowFrom) {
  if (allowFrom && rinfo.address !== allowFrom) { stats.rejected++; return; }
  if (buf.length < 16 || buf.readUInt16BE(0) !== 10) { stats.rejected++; return; }
  stats.packets++; stats.lastPacket = new Date().toISOString(); stats.lastExporter = rinfo.address;
  const total = Math.min(buf.readUInt16BE(2), buf.length);
  const key = `${rinfo.address}|${buf.readUInt32BE(12)}`;
  const now = Date.now();
  let o = 16;
  while (o + 4 <= total) {
    const setId = buf.readUInt16BE(o), len = buf.readUInt16BE(o + 2);
    if (len < 4 || o + len > total) break;
    try {
      if (setId === 2) parseTemplates(buf, o + 4, o + len, key, false);
      else if (setId === 3) parseTemplates(buf, o + 4, o + len, key, true);
      else if (setId >= 256) { const tpl = templates.get(`${key}|${setId}`); if (tpl) parseData(buf, o + 4, o + len, tpl, now); }
    } catch { /* kapotte set overslaan */ }
    o += len;
  }
}

// Bandbreedte per client over het opgegeven venster (seconden)
function rates(windowSec) {
  const now = Date.now(), from = now - windowSec * 1000;
  const out = new Map();
  for (const [ip, arr] of buckets) {
    const keep = arr.filter((x) => x.t >= from);
    if (!keep.length) { buckets.delete(ip); continue; }
    buckets.set(ip, keep);
    const apps = new Map();
    let bytes = 0;
    for (const x of keep) { bytes += x.bytes; if (x.app) apps.set(x.app, (apps.get(x.app) || 0) + x.bytes); }
    out.set(ip, { bps: (bytes * 8) / windowSec, apps, sessions: keep.length });
  }
  return out;
}

// Zorgt dat de listener draait volgens de instellingen (start, stop of herstart bij wijziging)
function ensure({ enabled, port, allowFrom, littleEndian }) {
  const key = enabled ? `${port}|${allowFrom}|${littleEndian}` : '';
  stats.littleEndian = !!littleEndian;
  if (key === cfgKey) return;
  if (sock) { try { sock.close(); } catch { /* al dicht */ } sock = null; }
  cfgKey = key;
  if (!enabled) return;
  sock = dgram.createSocket('udp4');
  sock.on('message', (m, r) => onMessage(m, r, allowFrom || null));
  sock.on('error', (e) => { console.warn('[ipfix]', e.message); stats.error = e.message; });
  sock.bind(Number(port) || 4739, () => { stats.error = null; console.log(`[ipfix] luistert op UDP ${port}${allowFrom ? ` (enkel van ${allowFrom})` : ''}`); });
}

// Bestemmingen van één client in het venster (meeste bytes eerst)
function destinations(ip, windowSec = 300) {
  const from = Date.now() - windowSec * 1000;
  const m = new Map();
  for (const x of (buckets.get(ip) || [])) {
    if (x.t < from) continue;
    const k = `${x.remote}|${x.port}`;
    const e = m.get(k) || { remote: x.remote, port: x.port, app: x.app, bytes: 0 };
    e.bytes += x.bytes; if (x.app) e.app = x.app;
    m.set(k, e);
  }
  return [...m.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 25);
}

module.exports = { destinations, ensure, rates, stats, _onMessage: onMessage };
