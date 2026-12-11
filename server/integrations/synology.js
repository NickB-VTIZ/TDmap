// Synology Surveillance Station (Web API)
// Docs: Surveillance Station Web API (SYNO.API.Auth, SYNO.SurveillanceStation.Camera)
const { request, baseUrl } = require('./http');
const { upsert, setStatus } = require('./devices');

// Camerastatus volgens de Web API
const CAM_STATUS = { 1: ['online', 'Normaal'], 2: ['offline', 'Verwijderd'], 3: ['offline', 'Verbinding verbroken'],
  4: ['offline', 'Niet beschikbaar'], 5: ['online', 'Klaar'], 6: ['offline', 'Ontoegankelijk'], 7: ['warning', 'Uitgeschakeld'],
  8: ['warning', 'Niet geconfigureerd'], 10: ['warning', 'Bezig met wijzigen'] };

const def = {
  id: 'synology',
  name: 'Synology Surveillance Station',
  description: "Camera's, status en snapshots.",
  help: 'Maak in DSM een aparte gebruiker zonder 2FA, met in Surveillance Station enkel kijkrechten. Wachtwoorden worden versleuteld bewaard.',
  fields: [
    { key: 'url', label: 'Adres NAS', type: 'url', placeholder: 'https://10.18.0.1:5001' },
    { key: 'username', label: 'Gebruiker', type: 'text' },
    { key: 'password', label: 'Wachtwoord', type: 'secret' },
    { key: 'verify_tls', label: 'Certificaat controleren', type: 'bool', default: true },
    { key: 'interval_min', label: 'Synchroniseren elke (min.)', type: 'number', default: 5 },
  ],
};

async function login(cfg) {
  const base = baseUrl(cfg.url);
  const r = await request(`${base}/webapi/entry.cgi`, {
    method: 'POST', verifyTls: cfg.verify_tls !== false,
    form: { api: 'SYNO.API.Auth', version: '6', method: 'login', account: cfg.username || '', passwd: cfg.password || '', session: 'SurveillanceStation', format: 'sid' },
  });
  if (!r?.success) throw new Error(`Aanmelden mislukt (code ${r?.error?.code ?? '?'})${r?.error?.code === 403 ? ': 2FA staat aan voor deze gebruiker' : ''}`);
  return { base, sid: r.data.sid };
}

async function logout(cfg, s) {
  try { await request(`${s.base}/webapi/entry.cgi`, { method: 'POST', verifyTls: cfg.verify_tls !== false, form: { api: 'SYNO.API.Auth', version: '6', method: 'logout', session: 'SurveillanceStation', _sid: s.sid } }); } catch { /* negeren */ }
}

async function listCameras(cfg, s) {
  const r = await request(`${s.base}/webapi/entry.cgi`, {
    method: 'POST', verifyTls: cfg.verify_tls !== false,
    form: { api: 'SYNO.SurveillanceStation.Camera', version: '9', method: 'List', basic: 'true', _sid: s.sid },
  });
  if (!r?.success) throw new Error(`Camera-lijst ophalen mislukt (code ${r?.error?.code ?? '?'})`);
  return r.data.cameras || [];
}

def.test = async (cfg) => {
  const s = await login(cfg);
  try { const cams = await listCameras(cfg, s); return `Verbonden. ${cams.length} camera's gevonden.`; }
  finally { await logout(cfg, s); }
};

def.sync = async (cfg) => {
  const s = await login(cfg);
  try {
    const cams = await listCameras(cfg, s);
    let created = 0;
    for (const c of cams) {
      const name = c.newName || c.name || `Camera ${c.id}`;
      const { id, created: isNew } = upsert({
        source_key: `syno:${c.id}`, type: 'camera', name, ip: c.ip || c.host, model: c.model, merk: c.vendor,
        extra: { syno_id: c.id, resolutie: c.resolution || undefined },
      });
      if (isNew) created++;
      const [st, txt] = CAM_STATUS[c.status] || ['unknown', `Status ${c.status}`];
      setStatus(id, c.enabled === false ? 'warning' : st, 'synology', c.enabled === false ? 'Uitgeschakeld' : txt, { opname: c.recStatus ? 'bezig' : undefined });
    }
    return `${cams.length} camera's bijgewerkt, ${created} nieuw (staan bij "nog te plaatsen").`;
  } finally { await logout(cfg, s); }
};

// Snapshot als JPEG-buffer (enkel voor gebruikers met camerarechten; wordt gelogd)
def.snapshot = async (cfg, camId) => {
  const s = await login(cfg);
  try {
    const res = await request(`${s.base}/webapi/entry.cgi?` + new URLSearchParams({ api: 'SYNO.SurveillanceStation.Camera', version: '9', method: 'GetSnapshot', id: String(camId), _sid: s.sid }),
      { verifyTls: cfg.verify_tls !== false, raw: true, timeout: 15000 });
    const type = res.headers.get('content-type') || '';
    if (!res.ok || !type.startsWith('image/')) throw new Error('Geen beeld ontvangen');
    return { type, buffer: Buffer.from(await res.arrayBuffer()) };
  } finally { await logout(cfg, s); }
};

// ---------- livebeeld ----------
// Eén gedeelde sessie voor livebeeld (geen login per beeldje)
let live = null; // { key, base, sid, t }
async function liveSession(cfg, fresh = false) {
  const key = `${cfg.url}|${cfg.username}`;
  if (!fresh && live && live.key === key && Date.now() - live.t < 20 * 60e3) return live;
  const s = await login(cfg);
  live = { key, ...s, t: Date.now() };
  return live;
}

async function snapOnce(cfg, camId, s) {
  const res = await request(`${s.base}/webapi/entry.cgi?` + new URLSearchParams({ api: 'SYNO.SurveillanceStation.Camera', version: '9', method: 'GetSnapshot', id: String(camId), profileType: '1', _sid: s.sid }),
    { verifyTls: cfg.verify_tls !== false, raw: true, timeout: 8000 });
  const type = res.headers.get('content-type') || '';
  if (!res.ok || !type.startsWith('image/')) { await res.arrayBuffer().catch(() => {}); return null; }
  return Buffer.from(await res.arrayBuffer());
}

// Beeldje voor de MJPEG-lus (met automatisch opnieuw aanmelden)
def.liveFrame = async (cfg, camId) => {
  let s = await liveSession(cfg);
  let buf = await snapOnce(cfg, camId, s);
  if (!buf) { s = await liveSession(cfg, true); buf = await snapOnce(cfg, camId, s); }
  if (!buf) throw new Error('Geen beeld van Surveillance Station');
  return buf;
};

// Echte MJPEG-stroom van Surveillance Station, als de camera dat aanbiedt (anders null)
def.liveStream = async (cfg, camId, signal) => {
  const s = await liveSession(cfg);
  let url = null;
  try {
    const r = await request(`${s.base}/webapi/entry.cgi`, { method: 'POST', verifyTls: cfg.verify_tls !== false, timeout: 8000,
      form: { api: 'SYNO.SurveillanceStation.Camera', version: '9', method: 'GetLiveViewPath', idList: String(camId), _sid: s.sid } });
    const p = r?.success && (r.data?.[0]?.mjpegHttpPath || r.data?.pathInfos?.[0]?.mjpegHttpPath);
    if (p) { const u = new URL(p, s.base); const b = new URL(s.base); u.protocol = b.protocol; u.host = b.host; if (!u.searchParams.has('_sid')) u.searchParams.set('_sid', s.sid); url = u.toString(); }
  } catch { /* oudere versie */ }
  const tries = [url, `${s.base}/webapi/entry.cgi?` + new URLSearchParams({ api: 'SYNO.SurveillanceStation.Stream.VideoStreaming', version: '1', method: 'Stream', format: 'mjpeg', cameraId: String(camId), _sid: s.sid })].filter(Boolean);
  for (const u of tries) {
    try {
      const res = await request(u, { verifyTls: cfg.verify_tls !== false, raw: true, timeout: 8000, signal });
      if (res.ok && /multipart\/x-mixed-replace/i.test(res.headers.get('content-type') || '')) return res;
      res.body?.cancel?.().catch?.(() => {});
    } catch { /* volgende */ }
  }
  return null;
};

module.exports = def;
