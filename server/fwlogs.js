// Syslog-ontvanger voor de Barracuda CloudGen Firewall (firewall activity- en threat-logs).
// Formaat van de activity-log: "... Block: type=FWD|proto=TCP|srcIF=..|srcIP=..|srcPort=..|dstIP=..|dstPort=..|dstService=..|rule=..|info=..|..."
const dgram = require('dgram');

let sock = null, cfgKey = '';
const events = []; // ringbuffer, nieuwste achteraan
const MAX = 5000;
// Toegelaten verbindingen per client (enkel in geheugen, max. 40 per client, 30 min)
const conns = new Map(); // ip -> [{ t, remote, port, service, rule, bytes }]
const CONN_MAX = 40, CONN_TTL = 30 * 60e3;
const stats = { packets: 0, parsed: 0, rejected: 0, lastPacket: null, lastSender: null, error: null };

const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip || '');
const IPV4 = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/g;

function classify(action, text) {
  const t = text.toLowerCase();
  if (/virus|malware|\batd\b|ransom|trojan/.test(t)) return 'malware';
  if (/\bips\b|threat|attack|exploit|intrusion|botnet|c&c|\bc2\b/.test(t)) return 'threat';
  if (/^(block|deny|drop|remove|fail)/i.test(action || '')) return 'blocked';
  if (/^(allow|accept|pass)/i.test(action || '')) return 'allowed';
  return null;
}

// Positie-formaat van de activity-log (|value|value|…), zelfde volgorde als het key=value-formaat
const POS = ['type', 'proto', 'srcIF', 'srcIP', 'srcPort', 'srcMAC', 'dstIP', 'dstPort', 'dstService', 'dstIF', 'rule', 'info', 'srcNAT', 'dstNAT', 'duration', 'count', 'receivedBytes', 'sentBytes'];
const TYPES = /^(FWD|IFWD|LIN|LOUT|LB|PXY|MC|BC)$/;
// Barracuda "Firewall Info"-codes (ACPF_REASON_BLOCK_*)
const INFO = {
  4000: 'Geblokkeerd (reden onbekend)', 4001: 'Forwarding staat uit', 4002: 'Expliciet geblokkeerd door regel', 4003: 'Geen passende regel (standaard blokkeren)',
  4004: 'Regel: bron komt niet overeen', 4005: 'Regel: bestemming komt niet overeen', 4006: 'Regel: dienst komt niet overeen',
  4010: 'Geblokkeerd door ACL', 4011: 'Limiet van de regel bereikt', 4012: 'Limiet per bron bereikt', 4013: 'Te veel openstaande verbindingen',
  4014: 'Limiet op grootte bereikt', 4015: 'Geblokkeerd door dynamische regel',
};
const infoText = (c) => { const n = Number(c); return INFO[n] || (n >= 7000 && n < 8000 ? `Applicatie geblokkeerd (${n})` : n >= 3000 && n < 4000 ? `Pakket verworpen (${n})` : n >= 4000 && n < 5000 ? `Geblokkeerd (${n})` : `Code ${n}`); };

function parse(line) {
  const kv = {};
  const pos = /\s([A-Za-z][\w-]*):\s+([A-Z]{2,5})\|(.*)$/.exec(line);
  if (pos && TYPES.test(pos[2]) && !pos[3].includes('=')) {
    const vals = [pos[2], ...pos[3].split('|')];
    POS.forEach((k, i) => { if (vals[i] != null && vals[i] !== '') kv[k] = vals[i].trim(); });
    if (/^\d+$/.test(kv.info || '')) { kv.info_code = Number(kv.info); kv.info = infoText(kv.info); }
  } else if (line.includes('|')) {
    for (const part of line.split('|')) {
      const m = /([A-Za-z][\w-]*)=(.*)$/.exec(part.trim());
      if (m) kv[m[1]] = m[2].trim();
    }
  } else for (const m of line.matchAll(/([A-Za-z][\w-]*)=([^\s|]+)/g)) kv[m[1]] = m[2];
  for (const k of ['srcIP', 'dstIP']) if (kv[k] && !/^\d{1,3}(\.\d{1,3}){3}$/.test(kv[k])) delete kv[k];
  const action = (pos && TYPES.test(pos[2]) ? pos[1] : null) || (/\s([A-Za-z][\w-]*):\s*type=/.exec(line) || [])[1] || (/\b(Block|Deny|Drop|Detect|Alert|Remove|Fail)\b/i.exec(line) || [])[1] || null;
  const kind = classify(action, line);
  if (!kind) return null;
  let src = kv.srcIP, dst = kv.dstIP;
  if (!src) { const ips = [...line.matchAll(IPV4)].map((m) => m[1]); src = ips.find(isPrivate) || ips[0]; dst = ips.find((x) => x !== src) || null; }
  // de client is het interne adres
  const client = isPrivate(src) ? src : isPrivate(dst) ? dst : null;
  if (!client) return null;
  return {
    t: Date.now(), kind, action, client, remote: client === src ? dst : src,
    port: kv.dstPort || null, service: kv.dstService || kv.proto || null, rule: kv.rule || null, code: kv.info_code || null, proto: kv.proto || null,
    info: (kv.info || kv.reason || '').slice(0, 120) || null,
    bytes: (Number(kv.receivedBytes) || 0) + (Number(kv.sentBytes) || 0) || null,
  };
}

function onMessage(buf, rinfo, allowFrom) {
  if (allowFrom && rinfo.address !== allowFrom) { stats.rejected++; return; }
  stats.packets++; stats.lastPacket = new Date().toISOString(); stats.lastSender = rinfo.address;
  for (const line of buf.toString('utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const e = parse(line);
    if (!e) continue;
    stats.parsed++;
    if (e.kind === 'allowed') {
      if (isPrivate(e.remote)) continue; // enkel verkeer naar internet
      const arr = conns.get(e.client) || [];
      arr.push({ t: e.t, remote: e.remote, port: e.port, service: e.service, rule: e.rule, bytes: e.bytes });
      if (arr.length > CONN_MAX) arr.splice(0, arr.length - CONN_MAX);
      conns.set(e.client, arr);
      if (conns.size > 20000) for (const [ip, a] of conns) if (Date.now() - a[a.length - 1].t > CONN_TTL) conns.delete(ip);
      continue;
    }
    events.push(e);
    if (events.length > MAX) events.splice(0, events.length - MAX);
  }
}

function ensure({ enabled, port, allowFrom }) {
  const key = enabled ? `${port}|${allowFrom}` : '';
  if (key === cfgKey) return;
  if (sock) { try { sock.close(); } catch { /* al dicht */ } sock = null; }
  cfgKey = key;
  if (!enabled) return;
  sock = dgram.createSocket('udp4');
  sock.on('message', (m, r) => onMessage(m, r, allowFrom || null));
  sock.on('error', (e) => { console.warn('[syslog]', e.message); stats.error = e.message; });
  sock.bind(Number(port) || 5514, () => { stats.error = null; console.log(`[syslog] luistert op UDP ${port}`); });
}

// Telling per client over de laatste N minuten + recente gebeurtenissen
function summary(minutes = 15) {
  const from = Date.now() - minutes * 60e3;
  const recent = events.filter((e) => e.t >= from);
  const perClient = new Map();
  for (const e of recent) {
    const c = perClient.get(e.client) || { blocked: 0, threat: 0, malware: 0 };
    c[e.kind]++;
    perClient.set(e.client, c);
  }
  return { perClient, recent };
}

// Laatste verbindingen en blokkeringen van één client
function forClient(ip) {
  const from = Date.now() - CONN_TTL;
  return {
    connections: (conns.get(ip) || []).filter((c) => c.t >= from).slice().reverse(),
    blocks: events.filter((e) => e.client === ip).slice(-200).reverse(),
  };
}

module.exports = { forClient, ensure, summary, stats, _onMessage: onMessage, _parse: parse };
