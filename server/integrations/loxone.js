// Loxone Miniserver (HTTP-API met basic auth)
const db = require('../db');
const { request, baseUrl } = require('./http');
const { setStatus, upsert } = require('./devices');

const def = {
  id: 'loxone',
  name: 'Loxone Miniserver',
  description: 'Status, versie en structuur (ruimtes, functies) van de Miniserver.',
  help: 'Maak in Loxone Config een aparte gebruiker met enkel leesrechten voor TDmap.',
  fields: [
    { key: 'url', label: 'Adres Miniserver', type: 'url', placeholder: 'http://10.20.1.1' },
    { key: 'username', label: 'Gebruiker', type: 'text' },
    { key: 'password', label: 'Wachtwoord', type: 'secret' },
    { key: 'verify_tls', label: 'Certificaat controleren', type: 'bool', default: true },
    { key: 'interval_min', label: 'Synchroniseren elke (min.)', type: 'number', default: 5 },
  ],
};

const auth = (cfg) => ({ Authorization: 'Basic ' + Buffer.from(`${cfg.username || ''}:${cfg.password || ''}`).toString('base64') });
const get = (cfg, path) => request(`${baseUrl(cfg.url)}${path}`, { headers: auth(cfg), verifyTls: cfg.verify_tls !== false, timeout: 15000 });

async function version(cfg) {
  const r = await get(cfg, '/jdev/cfg/version');
  return r?.LL?.value || '?';
}

def.test = async (cfg) => `Verbonden. Firmware ${await version(cfg)}.`;

def.sync = async (cfg) => {
  const ver = await version(cfg);
  const s = await get(cfg, '/data/LoxAPP3.json');
  const rooms = Object.keys(s?.rooms || {}).length, controls = Object.keys(s?.controls || {}).length;
  const host = new URL(baseUrl(cfg.url)).hostname;
  let d = db.prepare(`SELECT id FROM devices WHERE type = 'loxone' AND ip = ?`).get(host);
  if (!d) d = upsert({ source_key: `loxone:${host}`, type: 'loxone', name: s?.msInfo?.msName || 'Loxone Miniserver', ip: host, merk: 'Loxone', model: 'Miniserver' });
  setStatus(d.id, 'online', 'loxone', `Firmware ${ver}`, { firmware: ver, ruimtes: rooms, functies: controls, project: s?.msInfo?.projectName });
  return `Firmware ${ver}, ${rooms} ruimtes, ${controls} functies.`;
};

module.exports = def;
