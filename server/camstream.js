// Livebeeld van een camera als MJPEG naar de browser (<img>), via Surveillance Station of rechtstreeks.
// Ofwel de echte MJPEG-stroom doorgeven, ofwel snapshots in een lus omzetten naar MJPEG (werkt altijd).
const { Readable } = require('stream');
const integrations = require('./integrations');

const MAX_PER_USER = 4, MAX_SEC = 15 * 60;
const active = new Map(); // gebruiker -> aantal

function sources(device) {
  const extra = device.extra ? JSON.parse(device.extra) : {};
  const syno = integrations.store.getConfig('synology'), direct = integrations.store.getConfig('camdirect');
  const list = [];
  if (extra.syno_id && syno.enabled) list.push({ name: 'Surveillance Station', stream: (sig) => integrations.BY_ID.synology.liveStream(syno, extra.syno_id, sig), frame: () => integrations.BY_ID.synology.liveFrame(syno, extra.syno_id) });
  if (device.ip && direct.enabled) {
    const d = { name: 'camera', stream: (sig) => integrations.BY_ID.camdirect.liveStream(direct, device, sig), frame: () => integrations.BY_ID.camdirect.liveFrame(direct, device) };
    if (direct.voorkeur) list.unshift(d); else list.push(d);
  }
  return list;
}

async function serve(req, res, device, { fps = 3 } = {}) {
  const user = req.user.username;
  if ((active.get(user) || 0) >= MAX_PER_USER) return res.status(429).json({ error: `Maximaal ${MAX_PER_USER} livebeelden tegelijk` });
  const list = sources(device);
  if (!list.length) return res.status(409).json({ error: "Geen bron voor livebeeld: zet Surveillance Station of \"Camera's rechtstreeks\" aan" });

  const ctl = new AbortController();
  let done = false;
  const stop = () => { if (done) return; done = true; ctl.abort(); active.set(user, Math.max(0, (active.get(user) || 1) - 1)); };
  active.set(user, (active.get(user) || 0) + 1);
  req.on('close', stop);
  const limit = setTimeout(() => { stop(); res.end(); }, MAX_SEC * 1000);
  res.on('close', () => clearTimeout(limit));

  // 1. echte MJPEG-stroom
  let lastErr = null;
  for (const s of list) {
    try {
      const up = await s.stream(ctl.signal);
      if (!up || done) continue;
      res.set({ 'Content-Type': up.headers.get('content-type'), 'Cache-Control': 'no-store', 'X-TDmap-Bron': `${s.name} (mjpeg)` });
      const body = Readable.fromWeb(up.body);
      body.on('error', () => res.end());
      body.pipe(res);
      return;
    } catch (e) { lastErr = e; }
  }
  // 2. snapshots in een lus
  for (const s of list) {
    let first;
    try { first = await s.frame(); } catch (e) { lastErr = e; continue; }
    if (done) return;
    const B = 'tdmapframe';
    res.writeHead(200, { 'Content-Type': `multipart/x-mixed-replace; boundary=${B}`, 'Cache-Control': 'no-store', 'X-TDmap-Bron': `${s.name} (snapshots)` });
    const write = (buf) => res.write(`--${B}\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`) && res.write(buf) && res.write('\r\n');
    write(first);
    let fails = 0;
    while (!done) {
      const t = Date.now();
      try { write(await s.frame()); fails = 0; } catch { if (++fails > 5) break; }
      await new Promise((r) => setTimeout(r, Math.max(50, 1000 / fps - (Date.now() - t))));
    }
    res.end();
    return;
  }
  stop();
  clearTimeout(limit);
  res.status(502).json({ error: lastErr?.message || 'Geen livebeeld beschikbaar' });
}

module.exports = { serve };
