// Barracuda CloudGen Firewall (F-serie): live sessies via de REST API (X-API-Token).
// Inschakelen in Firewall Admin: CONFIGURATION > Box > Infrastructure Services > REST API Service,
// daar ook een Access Token aanmaken (alleen leesrechten volstaan).
const { request, baseUrl } = require('./http');
const traffic = require('../traffic');

// Mogelijke paden voor de sessielijst (verschillen per firmwareversie). "Verbinding testen" zoekt het juiste.
const CANDIDATES = [
  '/rest/control/v1/box/firewall/sessions',
  '/rest/control/v1/firewall/sessions',
  '/rest/control/v1/forwarding-firewall/sessions',
  '/rest/control/v1/box/sessions',
  '/rest/control/v1/sessions',
  '/rest/firewall/v1/sessions',
];

const def = {
  id: 'barracuda',
  name: 'Barracuda CloudGen Firewall',
  description: 'Live internetverkeer per client, opgeteld per access point of switch op de kaart.',
  help: 'Zet de REST API Service aan (poort 8443) en maak een Access Token. Clients worden aan hun AP/switch gekoppeld via de clientlijst van Aruba Central, dus die koppeling moet ook actief zijn. Laat "Pad sessies" leeg: de test zoekt het zelf.',
  fast: true,
  fields: [
    { key: 'url', label: 'Adres firewall', type: 'url', placeholder: 'https://10.10.0.1:8443' },
    { key: 'token', label: 'X-API-Token', type: 'secret' },
    { key: 'verify_tls', label: 'Certificaat controleren', type: 'bool', default: false },
    { key: 'sessions_path', label: 'Pad sessies (automatisch)', type: 'text', placeholder: '/rest/control/v1/…' },
    { key: 'interval_sec', label: 'Verversen elke (seconden)', type: 'number', default: 15 },
  ],
};

const get = (cfg, path, timeout = 10000) => request(`${baseUrl(cfg.url)}${path}`, {
  headers: { 'X-API-Token': cfg.token || '', Accept: 'application/json' }, verifyTls: cfg.verify_tls === true, timeout,
});

// Eerst snel nagaan of de REST API bereikbaar is, met een duidelijke uitleg als dat niet zo is
async function probe(cfg) {
  const host = new URL(baseUrl(cfg.url)).host;
  try { await get(cfg, '/rest/control/v1/box', 6000); return; }
  catch (e) {
    if (e.status === 401 || e.status === 403) throw new Error('De firewall antwoordt, maar weigert het token. Controleer het X-API-Token en of de beheerder achter het token de rol "Access to REST API" heeft.');
    if (e.status) return; // HTTP-antwoord (bv. 404): API is bereikbaar
    if (e.code === 'ECONNREFUSED') throw new Error(`Poort dicht op ${host}. Zet in de REST API Service "Enable HTTPS interface" aan met deze poort, en vink "Bind to Management IPs" aan: anders luistert de API enkel op 127.0.0.1. Gebruik ook een management-IP van de box.`);
    if (/Geen antwoord|niet bereikbaar/.test(e.message)) throw new Error(`Geen antwoord van ${host}. Waarschijnlijk is dit geen management-IP van de box (de REST API luistert enkel daar), of laat de host firewall de NAS niet toe op deze poort.`);
    if (/TLS|SSL|EPROTO/.test(e.message + e.code)) throw new Error(`${e.message} Controleer ook of je https:// gebruikt en de HTTPS-poort van de REST API Service.`);
    throw e;
  }
}

// Zoekt de lijst met sessies in een antwoord, ongeacht de exacte vorm
function findArray(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    for (const k of ['sessions', 'items', 'data', 'result', 'results', 'entries', 'list']) if (Array.isArray(data[k])) return data[k];
    for (const v of Object.values(data)) { const a = findArray(v); if (a) return a; }
  }
  return null;
}

const pick = (o, ...keys) => { for (const k of keys) if (o?.[k] != null && o[k] !== '') return o[k]; return null; };

function normalize(s, i) {
  const src = pick(s, 'src', 'source', 'srcIP', 'srcIp', 'sourceIP', 'source_ip', 'sourceAddress', 'addrSrc', 'from');
  const dst = pick(s, 'dst', 'destination', 'dstIP', 'dstIp', 'destinationIP', 'destination_ip', 'destinationAddress', 'addrDst', 'to');
  const sport = pick(s, 'srcPort', 'sourcePort', 'sport'), dport = pick(s, 'dstPort', 'destinationPort', 'dport');
  const bytes = pick(s, 'bytes', 'totalBytes', 'total', 'byteCount')
    ?? ((Number(pick(s, 'bytesIn', 'inBytes', 'rxBytes')) || 0) + (Number(pick(s, 'bytesOut', 'outBytes', 'txBytes')) || 0) || null);
  return {
    id: String(pick(s, 'id', 'sessionId', 'session_id', 'key') ?? `${src}:${sport}-${dst}:${dport}-${pick(s, 'proto', 'protocol') ?? i}`),
    src: String(src || '').split(':')[0] || null, dst: String(dst || '').split(':')[0] || null,
    bps: pick(s, 'bps', 'bitsPerSecond', 'bitrate', 'throughput', 'rate'),
    bytes: bytes == null ? null : Number(bytes),
    app: pick(s, 'application', 'app', 'appName', 'service', 'rule'),
  };
}

async function fetchSessions(cfg) {
  if (!cfg.sessions_path) throw new Error('Nog geen pad voor sessies: klik eerst op "Verbinding testen"');
  const data = await get(cfg, cfg.sessions_path);
  const arr = findArray(data);
  if (!arr) throw new Error('Antwoord bevat geen sessielijst');
  return arr.map(normalize);
}

def.test = async (cfg) => {
  if (!cfg.token) throw new Error('X-API-Token ontbreekt');
  await probe(cfg);
  const store = require('./store');
  const tried = [];
  for (const p of cfg.sessions_path ? [cfg.sessions_path, ...CANDIDATES] : CANDIDATES) {
    try {
      const data = await get(cfg, p);
      const arr = findArray(data);
      if (!arr) { tried.push(`${p}: geen lijst`); continue; }
      const n = arr.map(normalize);
      const withIp = n.filter((x) => x.src && x.dst).length;
      if (arr.length && !withIp) { tried.push(`${p}: velden onbekend (${Object.keys(arr[0]).slice(0, 8).join(', ')})`); continue; }
      store.saveField('barracuda', 'sessions_path', p);
      return `Verbonden. Sessies via ${p}: ${arr.length} sessies, ${withIp} met bron/doel-IP.`;
    } catch (e) {
      if (e.status === 401 || e.status === 403) throw new Error('Token geweigerd (controleer het X-API-Token en de rechten van de REST API)');
      tried.push(`${p}: ${e.message}`);
    }
  }
  // Geen sessiepad gevonden: toon wat de API wel aanbiedt, als hulp
  let hint = '';
  for (const root of ['/rest/control/v1', '/rest/control/v1/box', '/rest']) {
    try { const d = await get(cfg, root); hint = ` Beschikbaar onder ${root}: ${JSON.stringify(d).slice(0, 300)}`; break; } catch { /* volgende */ }
  }
  throw new Error(`Verbonden, maar geen sessielijst gevonden. Geprobeerd: ${tried.join(' | ')}.${hint}`);
};

def.sync = async (cfg) => {
  try {
    const sessions = await fetchSessions(cfg);
    const s = traffic.ingest(sessions);
    return `${sessions.length} sessies, ${(s.total_bps / 1e6).toFixed(1)} Mbit/s naar internet.`;
  } catch (e) { traffic.setError(e.message); throw e; }
};

module.exports = def;
