// Camera's rechtstreeks (zonder Surveillance Station): MJPEG of snapshots op het IP van de camera,
// met één gedeelde camera-login (versleuteld bewaard). Het beeld loopt via TDmap; de login komt nooit in de browser.
const crypto = require('crypto');
const { request } = require('./http');

// Paden per merk: [MJPEG-stroom, snapshot]
const BRANDS = {
  axis: ['/axis-cgi/mjpg/video.cgi?resolution=1280x720', '/axis-cgi/jpg/image.cgi'],
  hikvision: ['/ISAPI/Streaming/channels/102/httpPreview', '/ISAPI/Streaming/channels/101/picture'],
  dahua: ['/cgi-bin/mjpg/video.cgi?channel=1&subtype=1', '/cgi-bin/snapshot.cgi?channel=1'],
  uniview: [null, '/images/snapshot.jpg'],
  vivotek: ['/video.mjpg', '/cgi-bin/viewer/video.jpg'],
  mobotix: ['/control/faststream.jpg?stream=full', '/record/current.jpg'],
  hanwha: ['/stw-cgi/video.cgi?msubmenu=stream&action=view&Profile=1', '/stw-cgi/video.cgi?msubmenu=snapshot&action=view'],
};

const def = {
  id: 'camdirect',
  name: "Camera's rechtstreeks",
  description: 'Livebeeld rechtstreeks van het IP van de camera (als Surveillance Station het niet kan leveren).',
  help: "Vul één camera-login in (bij voorkeur een aparte gebruiker met enkel kijkrechten). Het merk bepaalt het pad; bij 'automatisch' kijkt TDmap naar het merk van het toestel. Een eigen pad mag {ip} niet bevatten, enkel het pad (bv. /cgi-bin/snapshot.cgi).",
  fields: [
    { key: 'username', label: 'Camera-gebruiker', type: 'text' },
    { key: 'password', label: 'Camera-wachtwoord', type: 'secret' },
    { key: 'brand', label: 'Merk (automatisch, axis, hikvision, dahua, uniview, vivotek, mobotix, hanwha)', type: 'text', default: 'automatisch' },
    { key: 'mjpeg_path', label: 'Eigen MJPEG-pad (optioneel)', type: 'text' },
    { key: 'snapshot_path', label: 'Eigen snapshot-pad (optioneel)', type: 'text' },
    { key: 'https', label: 'HTTPS gebruiken', type: 'bool', default: false },
    { key: 'voorkeur', label: 'Rechtstreeks gebruiken vóór Surveillance Station', type: 'bool', default: false },
  ],
};

function brandOf(cfg, device) {
  const b = String(cfg.brand || '').toLowerCase();
  if (BRANDS[b]) return b;
  const m = `${device?.merk || ''} ${device?.model || ''}`.toLowerCase();
  return Object.keys(BRANDS).find((k) => m.includes(k)) || (m.includes('hik') ? 'hikvision' : m.includes('samsung') || m.includes('wisenet') ? 'hanwha' : null);
}
const clean = (p) => (p && /^\/[\w\-./?=&%]*$/.test(p) ? p : null);

function paths(cfg, device) {
  const b = BRANDS[brandOf(cfg, device)] || [null, null];
  return { mjpeg: clean(cfg.mjpeg_path) || b[0], snapshot: clean(cfg.snapshot_path) || b[1] };
}

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// GET met basic- of digest-authenticatie
async function authGet(cfg, url, { raw = true, signal, timeout = 8000 } = {}) {
  const user = cfg.username || '', pass = cfg.password || '';
  const go = (headers) => request(url, { raw: true, signal, timeout, verifyTls: false, headers });
  let res = await go(user ? { Authorization: 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64') } : {});
  if (res.status === 401) {
    const hdr = res.headers.get('www-authenticate') || '';
    await res.arrayBuffer().catch(() => {});
    if (/^digest/i.test(hdr)) {
      const p = Object.fromEntries([...hdr.matchAll(/(\w+)="?([^",]+)"?/g)].map((m) => [m[1], m[2]]));
      const h = /sha-?256/i.test(p.algorithm || '') ? sha : md5;
      const u = new URL(url), uri = u.pathname + u.search, cnonce = crypto.randomBytes(8).toString('hex'), nc = '00000001';
      const ha1 = h(`${user}:${p.realm}:${pass}`), ha2 = h(`GET:${uri}`);
      const qop = p.qop ? 'auth' : null;
      const response = qop ? h(`${ha1}:${p.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : h(`${ha1}:${p.nonce}:${ha2}`);
      res = await go({ Authorization: `Digest username="${user}", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}", response="${response}"`
        + (p.opaque ? `, opaque="${p.opaque}"` : '') + (p.algorithm ? `, algorithm=${p.algorithm}` : '') + (qop ? `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"` : '') });
    }
  }
  if (res.status === 401) throw new Error('Camera weigert de login (401)');
  if (!res.ok) { await res.arrayBuffer().catch(() => {}); throw Object.assign(new Error(`Camera antwoordt HTTP ${res.status}`), { status: res.status }); }
  return raw ? res : Buffer.from(await res.arrayBuffer());
}

const base = (cfg, ip) => `${cfg.https ? 'https' : 'http'}://${ip}`;

def.liveStream = async (cfg, device, signal) => {
  const p = paths(cfg, device);
  if (!p.mjpeg || !device.ip) return null;
  try {
    const res = await authGet(cfg, base(cfg, device.ip) + p.mjpeg, { signal });
    if (/multipart\/x-mixed-replace/i.test(res.headers.get('content-type') || '')) return res;
    res.body?.cancel?.().catch?.(() => {});
  } catch (e) { if (/login/.test(e.message)) throw e; }
  return null;
};

def.liveFrame = async (cfg, device) => {
  const p = paths(cfg, device);
  if (!p.snapshot) throw new Error('Onbekend merk: vul het merk of een snapshot-pad in bij "Camera\'s rechtstreeks"');
  const res = await authGet(cfg, base(cfg, device.ip) + p.snapshot);
  if (!/^image\//.test(res.headers.get('content-type') || '')) { await res.arrayBuffer().catch(() => {}); throw new Error('Camera gaf geen beeld terug'); }
  return Buffer.from(await res.arrayBuffer());
};

def.test = async (cfg) => {
  if (!cfg.username) throw new Error('Vul een camera-gebruiker in');
  const db = require('../db');
  const cam = db.prepare(`SELECT * FROM devices WHERE type = 'camera' AND ip IS NOT NULL ORDER BY (merk IS NULL), name LIMIT 1`).get();
  if (!cam) return 'Instellingen bewaard. Nog geen camera met IP om te testen.';
  const buf = await def.liveFrame(cfg, cam);
  return `Beeld ontvangen van ${cam.name} (${cam.ip}, ${Math.round(buf.length / 1024)} kB, merk: ${brandOf(cfg, cam) || 'eigen pad'}).`;
};
def.sync = async () => 'Niets te synchroniseren; livebeeld wordt opgevraagd wanneer je een camera opent.';

module.exports = def;
