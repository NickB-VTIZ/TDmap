// Shelly (lokale API). Gen2+/Pro: /rpc/Shelly.GetStatus (digest-auth SHA-256), Gen1: /status (basic auth).
const crypto = require('crypto');
const db = require('../db');
const { request } = require('./http');
const { setStatus } = require('./devices');

const def = {
  id: 'shelly',
  name: 'Shelly',
  description: 'Status, vermogen en schakelstand van alle Shelly-toestellen met een IP.',
  help: 'TDmap leest elk toestel van type Shelly op zijn IP-adres. Is er een wachtwoord ingesteld op de Shelly\'s, vul het hier in (gebruiker "admin").',
  fields: [
    { key: 'password', label: 'Wachtwoord Shelly\'s (optioneel)', type: 'secret' },
    { key: 'interval_min', label: 'Uitlezen elke (min.)', type: 'number', default: 1 },
  ],
};

const h = (alg, s) => crypto.createHash(alg).update(s).digest('hex');

// HTTP digest-authenticatie (Shelly Gen2 gebruikt SHA-256)
async function digestGet(url, password) {
  try { return await request(url, { timeout: 5000 }); }
  catch (e) {
    if (e.status !== 401 || !password) throw e;
    const hdr = e.headers?.get('www-authenticate') || '';
    if (/^basic/i.test(hdr)) {
      return request(url, { timeout: 5000, headers: { Authorization: 'Basic ' + Buffer.from(`admin:${password}`).toString('base64') } });
    }
    const p = Object.fromEntries([...hdr.matchAll(/(\w+)="?([^",]+)"?/g)].map((m) => [m[1], m[2]]));
    const alg = /sha-?256/i.test(p.algorithm || '') ? 'sha256' : 'md5';
    const u = new URL(url), uri = u.pathname + u.search, cnonce = crypto.randomBytes(8).toString('hex'), nc = '00000001';
    const ha1 = h(alg, `admin:${p.realm}:${password}`), ha2 = h(alg, `GET:${uri}`);
    const resp = h(alg, `${ha1}:${p.nonce}:${nc}:${cnonce}:auth:${ha2}`);
    const auth = `Digest username="admin", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}", algorithm=${p.algorithm || 'MD5'}, response="${resp}", qop=auth, nc=${nc}, cnonce="${cnonce}"`;
    return request(url, { timeout: 5000, headers: { Authorization: auth } });
  }
}

function metricsGen2(s) {
  const m = { vermogen_w: 0, kanalen: [] };
  for (const [k, v] of Object.entries(s)) {
    if (/^(switch|cover|light):\d+$/.test(k)) {
      if (typeof v.apower === 'number') m.vermogen_w += v.apower;
      m.kanalen.push(`${k}: ${v.output === true ? 'aan' : v.output === false ? 'uit' : v.state || '-'}`);
      if (v.temperature?.tC != null) m.temperatuur_c = v.temperature.tC;
    }
  }
  m.vermogen_w = Math.round(m.vermogen_w * 10) / 10;
  if (s.sys?.uptime) m.uptime_s = s.sys.uptime;
  m.kanalen = m.kanalen.join(', ');
  return m;
}

function metricsGen1(s) {
  return {
    vermogen_w: (s.meters || []).reduce((a, x) => a + (x.power || 0), 0),
    kanalen: (s.relays || []).map((r, i) => `relay ${i}: ${r.ison ? 'aan' : 'uit'}`).join(', '),
    temperatuur_c: s.temperature, uptime_s: s.uptime,
  };
}

async function readOne(ip, password) {
  try { return { gen: 2, m: metricsGen2(await digestGet(`http://${ip}/rpc/Shelly.GetStatus`, password)) }; }
  catch (e) {
    if (e.status === 404) return { gen: 1, m: metricsGen1(await digestGet(`http://${ip}/status`, password)) };
    throw e;
  }
}

const shellys = () => db.prepare(`SELECT id, name, ip FROM devices WHERE type = 'shelly' AND ip IS NOT NULL AND ip != ''`).all();

def.test = async (cfg) => {
  const list = shellys();
  if (!list.length) return 'Geen Shelly-toestellen met IP-adres in TDmap.';
  const d = list[0];
  const r = await readOne(d.ip, cfg.password);
  return `Verbonden met ${d.name} (Gen${r.gen}). ${list.length} Shelly's worden uitgelezen.`;
};

def.sync = async (cfg) => {
  let ok = 0, fail = 0;
  await Promise.all(shellys().map(async (d) => {
    try { const r = await readOne(d.ip, cfg.password); setStatus(d.id, 'online', 'shelly', `Gen${r.gen}`, r.m); ok++; }
    catch (e) { setStatus(d.id, e.status === 401 ? 'warning' : 'offline', 'shelly', e.status === 401 ? 'Wachtwoord vereist/onjuist' : e.message); fail++; }
  }));
  return `${ok} bereikbaar, ${fail} niet bereikbaar.`;
};

module.exports = def;
