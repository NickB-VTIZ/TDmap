const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const { PORT, VERSION } = require('./config');
const db = require('./db');
const sec = require('./security');
const settings = require('./settings');
const audit = require('./audit');
const { auth, users } = require('./routes/auth');
const integrations = require('./integrations');
const { importWorkbook, roomIndex, importApList } = require('./importer');
const traffic = require('./traffic');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback, linklocal, uniquelocal'); // Cloudflare Tunnel / reverse proxy op het LAN
app.use(sec.headers);
app.use(express.json({ limit: '256kb' }));
app.use(cookieParser());
app.use(sec.loadUser);
app.use(sec.csrf);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1 } });
const TYPES = ['camera', 'ap', 'switch', 'shelly', 'loxone', 'modbus', 'sma', 'overig'];
const J = (s) => { try { return s ? JSON.parse(s) : {}; } catch { return {}; } };
const dedupe = require('./dedupe');
const rowOut = (d) => ({ ...d, extra: J(d.extra), metrics: d.metrics ? J(d.metrics) : null, auto_placed: !!d.auto_placed, ignored: dedupe.isIgnored(d) });
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => res.status(e.status || 500).json({ error: e.message }));

function nearestRoom(floorId, x, y) {
  let best = null, bd = Infinity;
  for (const r of roomIndex(floorId).rooms) { const d = (r.x - x) ** 2 + (r.y - y) ** 2; if (d < bd) { bd = d; best = r; } }
  return best && Math.sqrt(bd) < 450 ? best.code : null;
}

// ---------- algemeen ----------
app.get('/api/health', (req, res) => res.json({ ok: true, version: VERSION }));
app.use('/api', auth);
app.use('/api/users', users);

// ---------- kaart ----------
app.get('/api/floors', sec.requireUser, (req, res) => {
  const floors = db.prepare('SELECT * FROM floors ORDER BY sort').all();
  for (const f of floors) f.rooms = db.prepare('SELECT code, naam, opp, gebouw, x, y FROM rooms WHERE floor_id = ?').all(f.id);
  res.json(floors);
});

app.get('/api/devices', sec.requireUser, (req, res) => {
  res.json(db.prepare('SELECT * FROM devices ORDER BY type, name').all().map(rowOut));
});

const EDITABLE = ['type', 'name', 'merk', 'model', 'ip', 'mac', 'serial', 'gebouw', 'locatie', 'functie', 'protocol', 'switch_name', 'switch_port', 'rack', 'notes'];

function validModbus(list) {
  if (!Array.isArray(list) || list.length > 30) return false;
  return list.every((r) => r && typeof r.name === 'string' && Number.isInteger(Number(r.address)) && Number(r.address) >= 0 && Number(r.address) <= 65535
    && (!r.datatype || ['uint16', 'int16', 'uint32', 'int32', 'float32'].includes(r.datatype)) && (!r.type || ['holding', 'input'].includes(r.type)));
}

app.post('/api/devices', sec.requireUser, sec.requireAdmin, (req, res) => {
  const b = req.body || {};
  if (!b.name || !TYPES.includes(b.type)) return res.status(400).json({ error: 'Naam en geldig type zijn verplicht' });
  const row = {};
  for (const c of EDITABLE) row[c] = b[c] ?? null;
  const info = db.prepare(`INSERT INTO devices (${EDITABLE.join(',')}) VALUES (${EDITABLE.map((c) => '@' + c).join(',')})`).run(row);
  audit.log(req, 'device_created', b.name);
  res.json(rowOut(db.prepare('SELECT * FROM devices WHERE id = ?').get(info.lastInsertRowid)));
});

app.patch('/api/devices/:id', sec.requireUser, sec.requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const cur = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
  if (!cur) return res.status(404).json({ error: 'Niet gevonden' });
  const b = req.body || {};
  if (b.type && !TYPES.includes(b.type)) return res.status(400).json({ error: 'Ongeldig type' });
  const sets = [], vals = {};
  for (const c of EDITABLE) if (c in b) { sets.push(`${c}=@${c}`); vals[c] = b[c] === '' || b[c] == null ? null : String(b[c]).slice(0, 500); }
  if ('modbus' in b) {
    if (b.modbus !== null && !validModbus(b.modbus)) return res.status(400).json({ error: 'Ongeldige registerlijst' });
    const ex = J(cur.extra);
    if (b.modbus === null) delete ex.modbus; else ex.modbus = b.modbus.map((r) => ({ ...r, address: Number(r.address) }));
    sets.push('extra=@extra'); vals.extra = JSON.stringify(ex);
  }
  if ('x' in b) {
    if (b.x == null) sets.push('x=NULL', 'y=NULL', 'floor_id=NULL', 'room_code=NULL', 'auto_placed=0');
    else {
      const floorId = b.floor_id || cur.floor_id || 'gelijkvloers';
      if (!db.prepare('SELECT 1 FROM floors WHERE id = ?').get(floorId)) return res.status(400).json({ error: 'Onbekende verdieping' });
      sets.push('x=@x', 'y=@y', 'floor_id=@floor_id', 'room_code=@room_code', 'auto_placed=0');
      Object.assign(vals, { x: Number(b.x), y: Number(b.y), floor_id: floorId, room_code: nearestRoom(floorId, Number(b.x), Number(b.y)) });
    }
  }
  if (b.confirm) sets.push('auto_placed=0');
  if (!sets.length) return res.json(rowOut(cur));
  sets.push("updated_at=datetime('now')");
  db.prepare(`UPDATE devices SET ${sets.join(',')} WHERE id=@id`).run({ ...vals, id });
  audit.log(req, 'x' in b ? 'device_moved' : 'device_changed', cur.name, Object.keys(b).join(', '));
  res.json(rowOut(db.prepare('SELECT * FROM devices WHERE id = ?').get(id)));
});

// Verwijderen: bronsleutels worden onthouden zodat een import of synchronisatie het toestel niet terugbrengt
app.delete('/api/devices/:id', sec.requireUser, sec.requireAdmin, (req, res) => {
  const d = dedupe.remove(Number(req.params.id));
  if (d) audit.log(req, 'device_deleted', d.name, d.source_key || null);
  res.json({ ok: true });
});
// Samenvoegen: :id blijft, drop verdwijnt; latere imports van drop werken :id bij
app.post('/api/devices/:id/merge', sec.requireUser, sec.requireAdmin, (req, res) => {
  const keepId = Number(req.params.id), dropId = Number(req.body?.drop);
  const names = db.prepare('SELECT id, name FROM devices WHERE id IN (?, ?)').all(keepId, dropId);
  try {
    const d = dedupe.merge(keepId, dropId, req.body?.name);
    audit.log(req, 'device_merged', d.name, names.map((x) => x.name).join(' + '));
    res.json(rowOut(d));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// Offline negeren tot een datum (null = opheffen)
app.post('/api/devices/:id/ignore', sec.requireUser, sec.requireAdmin, (req, res) => {
  const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(req.params.id));
  if (!d) return res.status(404).json({ error: 'Niet gevonden' });
  const until = req.body?.until ? new Date(req.body.until) : null;
  if (until && (Number.isNaN(+until) || until < new Date())) return res.status(400).json({ error: 'Kies een datum in de toekomst' });
  const iso = until ? until.toISOString().replace('T', ' ').slice(0, 19) : null;
  db.prepare('UPDATE devices SET ignore_until = ?, ignore_reason = ? WHERE id = ?').run(iso, until ? String(req.body.reason || '').slice(0, 200) || null : null, d.id);
  audit.log(req, until ? 'device_ignored' : 'device_unignored', d.name, until ? `tot ${iso}${req.body.reason ? ' · ' + req.body.reason : ''}` : null);
  res.json(rowOut(db.prepare('SELECT * FROM devices WHERE id = ?').get(d.id)));
});
// Opschonen: mogelijke dubbels en verwijderde toestellen
app.get('/api/admin/duplicates', sec.requireUser, sec.requireAdmin, (req, res) => res.json(dedupe.suggestions()));
app.post('/api/admin/duplicates/merge-all', sec.requireUser, sec.requireAdmin, (req, res) => {
  const merged = dedupe.mergeAll(Math.max(50, Number(req.body?.min) || 70));
  audit.log(req, 'devices_merged_bulk', `${merged.length} paren`, merged.join('; ').slice(0, 900));
  res.json({ merged });
});
app.post('/api/admin/duplicates/dismiss', sec.requireUser, sec.requireAdmin, (req, res) => { dedupe.dismiss(Number(req.body?.a), Number(req.body?.b)); res.json({ ok: true }); });
app.get('/api/admin/deleted', sec.requireUser, sec.requireAdmin, (req, res) => res.json(dedupe.deletedList()));
app.post('/api/admin/deleted/restore', sec.requireUser, sec.requireAdmin, (req, res) => {
  dedupe.restore(String(req.body?.source_key || ''));
  audit.log(req, 'device_restored', String(req.body?.source_key || ''));
  res.json({ ok: true, hint: 'Komt terug bij de volgende import of synchronisatie.' });
});

app.post('/api/import', sec.requireUser, sec.requireAdmin, upload.single('file'), wrap(async (req, res) => {
  if (!req.file || !/\.xlsx$/i.test(req.file.originalname)) return res.status(400).json({ error: 'Kies een .xlsx-bestand' });
  const r = await importWorkbook(req.file.buffer);
  audit.log(req, 'excel_import', req.file.originalname, `${r.imported} toestellen, ${r.autoPlaced} geplaatst`);
  res.json(r);
}));

app.post('/api/import/ap-list', sec.requireUser, sec.requireAdmin, upload.single('file'), (req, res) => {
  const text = req.file ? req.file.buffer.toString('utf8') : String(req.body?.text || '');
  if (!text.trim()) return res.status(400).json({ error: 'Geen lijst ontvangen' });
  const r = importApList(text.slice(0, 500000));
  audit.log(req, 'ap_list_import', null, `${r.rows} regels, ${r.updated} bijgewerkt, ${r.created} nieuw, ${r.autoPlaced} geplaatst`);
  res.json(r);
});

// ---------- Entra-toestellen (gebruiker ↔ laptop) ----------
const entra = require('./entra');
app.post('/api/import/entra', sec.requireUser, sec.requireAdmin, upload.single('file'), (req, res) => {
  if (!req.file || !/\.csv$/i.test(req.file.originalname)) return res.status(400).json({ error: 'Kies het .csv-bestand uit Entra' });
  try {
    const r = entra.importCsv(req.file.buffer);
    audit.log(req, 'entra_import', req.file.originalname, `${r.count} toestellen, ${r.owners} gebruikers`);
    res.json(r);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/entra/status', sec.requireUser, sec.requireAdmin, (req, res) => res.json(entra.status() || {}));
// Zoeken op persoon of laptop: waar is die nu verbonden? (enkel beheerders, gelogd)
app.get('/api/entra/search', sec.requireUser, sec.requireAdmin, (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 3) return res.json([]);
  const hits = entra.search(q);
  if (hits.length) audit.log(req, 'persoon_gezocht', q.slice(0, 60), `${hits.length} resultaten`);
  const live = require('./traffic').clientsByHost();
  res.json(hits.map((h) => {
    const c = live.get(h.name.toLowerCase());
    const d = c?.device_id ? db.prepare('SELECT id, name, type, room_code, floor_id FROM devices WHERE id = ?').get(c.device_id) : null;
    return { ...h, verbonden: c ? { ip: c.ip, ssid: c.ssid, device: d } : null };
  }).sort((a, b) => (b.verbonden ? 1 : 0) - (a.verbonden ? 1 : 0)));
});

// ---------- live gegevens via koppelingen ----------
app.get('/api/devices/:id/snapshot', sec.requireUser, sec.requireCameras, wrap(async (req, res) => {
  const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(req.params.id));
  const camId = d && J(d.extra).syno_id;
  if (!camId) return res.status(404).json({ error: 'Geen Surveillance Station-camera' });
  const cfg = integrations.store.getConfig('synology');
  if (!cfg.enabled) return res.status(409).json({ error: 'Koppeling Surveillance Station staat uit' });
  const img = await integrations.BY_ID.synology.snapshot(cfg, camId);
  audit.log(req, 'camera_snapshot', d.name);
  res.set('Content-Type', img.type).set('Cache-Control', 'no-store').send(img.buffer);
}));

// Livebeeld (MJPEG); enkel met camerarechten, gelogd
app.get('/api/devices/:id/live', sec.requireUser, sec.requireCameras, wrap(async (req, res) => {
  const d = db.prepare(`SELECT * FROM devices WHERE id = ? AND type = 'camera'`).get(Number(req.params.id));
  if (!d) return res.status(404).json({ error: 'Camera niet gevonden' });
  audit.log(req, 'camera_live', d.name);
  await require('./camstream').serve(req, res, d, { fps: Math.min(10, Math.max(1, Number(req.query.fps) || 3)) });
}));

// ---------- monitoring (PRTG/SmokePing) ----------
const monitor = require('./monitor');
app.get('/api/monitor', sec.requireUser, (req, res) => res.json(monitor.overview()));
app.get('/api/monitor/sensors/:id/history', sec.requireUser, (req, res) => res.json(monitor.history(Number(req.params.id), String(req.query.range || '24h'))));
app.get('/api/devices/:id/sensors', sec.requireUser, (req, res) => res.json(monitor.forDevice(Number(req.params.id))));
app.post('/api/devices/:id/sensors', sec.requireUser, sec.requireAdmin, (req, res) => {
  const d = db.prepare('SELECT id, name FROM devices WHERE id = ?').get(Number(req.params.id));
  if (!d) return res.status(404).json({ error: 'Toestel niet gevonden' });
  const kind = String(req.body?.kind || '');
  let target = String(req.body?.target ?? '').trim();
  if (!monitor.KINDS.includes(kind)) return res.status(400).json({ error: 'Kies ping, tcp of http' });
  if (kind === 'ping') target = '';
  if (kind === 'tcp' && !(Number(target) >= 1 && Number(target) <= 65535)) return res.status(400).json({ error: 'Geef een poort tussen 1 en 65535' });
  if (kind === 'http') { try { const u = new URL(target); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); } catch { return res.status(400).json({ error: 'Geef een geldig http(s)-adres' }); } }
  const num = (v) => (v === '' || v == null ? null : Number(v));
  db.prepare(`INSERT INTO sensors (device_id, kind, target, origin, warn_ms, warn_loss) VALUES (?,?,?,'manual',?,?)
    ON CONFLICT(device_id, kind, target) DO UPDATE SET enabled = 1, state = CASE WHEN state = 'paused' THEN 'unknown' ELSE state END`).run(d.id, kind, target, num(req.body.warn_ms), num(req.body.warn_loss));
  audit.log(req, 'sensor_added', d.name, `${kind} ${target}`.trim());
  res.json(monitor.forDevice(d.id));
});
app.patch('/api/monitor/sensors/:id', sec.requireUser, sec.requireAdmin, (req, res) => {
  const s = db.prepare('SELECT * FROM sensors WHERE id = ?').get(Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'Sensor niet gevonden' });
  const b = req.body || {};
  const num = (v) => (v === '' || v == null ? null : Number(v));
  if ('enabled' in b) db.prepare(`UPDATE sensors SET enabled = ?, origin = 'manual', state = ?, state_since = ?, fails = 0 WHERE id = ?`).run(b.enabled ? 1 : 0, b.enabled ? 'unknown' : 'paused', Math.floor(Date.now() / 1000), s.id);
  if ('warn_ms' in b || 'warn_loss' in b) db.prepare('UPDATE sensors SET warn_ms = ?, warn_loss = ? WHERE id = ?').run(num(b.warn_ms), num(b.warn_loss), s.id);
  audit.log(req, 'sensor_changed', String(s.device_id), JSON.stringify(b).slice(0, 200));
  res.json(monitor.forDevice(s.device_id));
});
app.delete('/api/monitor/sensors/:id', sec.requireUser, sec.requireAdmin, (req, res) => {
  const s = db.prepare('SELECT * FROM sensors WHERE id = ?').get(Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'Sensor niet gevonden' });
  // automatische ping-sensoren pauzeren i.p.v. verwijderen (anders komen ze terug)
  if (s.origin === 'auto') db.prepare(`UPDATE sensors SET enabled = 0, origin = 'manual', state = 'paused' WHERE id = ?`).run(s.id);
  else { db.prepare('DELETE FROM sensors WHERE id = ?').run(s.id); db.prepare('DELETE FROM mon_raw WHERE sensor_id = ?').run(s.id); db.prepare('DELETE FROM mon_hour WHERE sensor_id = ?').run(s.id); }
  audit.log(req, 'sensor_removed', String(s.device_id), `${s.kind} ${s.target}`.trim());
  res.json(monitor.forDevice(s.device_id));
});
app.post('/api/monitor/sensors/:id/check', sec.requireUser, sec.requireAdmin, wrap(async (req, res) => res.json(await monitor.checkNow(Number(req.params.id)))));

app.get('/api/devices/:id/ports', sec.requireUser, wrap(async (req, res) => {
  const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(req.params.id));
  if (!d || d.type !== 'switch' || !d.serial) return res.status(404).json({ error: 'Geen switch met serienummer (synchroniseer eerst Aruba Central)' });
  const cfg = integrations.store.getConfig('aruba');
  if (!cfg.enabled) return res.status(409).json({ error: 'Koppeling Aruba Central staat uit' });
  const ex = J(d.extra);
  const ports = await integrations.BY_ID.aruba.switchPorts(cfg, d.serial, ex.switch_type, ex.site_id || ex.site);
  integrations.BY_ID.aruba.storePorts(d.id, ports);
  res.json(ports);
}));

// Clients van een AP/switch: kijkers enkel het aantal, beheerders de lijst
app.get('/api/devices/:id/clients', sec.requireUser, (req, res) => {
  const list = require('./clients').forDevice(Number(req.params.id));
  if (req.user.role !== 'admin') return res.json({ count: list.length });
  res.json({ count: list.length, clients: list, entra: require('./entra').status() });
});
// Details van één client (verbindingen, bestemmingen, blokkeringen): enkel beheerders, gelogd
app.get('/api/clients/:ip', sec.requireUser, sec.requireAdmin, wrap(async (req, res) => {
  const ip = String(req.params.ip);
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return res.status(400).json({ error: 'Ongeldig IP-adres' });
  audit.log(req, 'client_bekeken', ip);
  res.json(await require('./clients').detail(ip));
}));

app.get('/api/traffic', sec.requireUser, (req, res) => res.json(traffic.view(req.user.role === 'admin')));

// Firewall: WAN/CPU (SNMP) en beveiligingsmeldingen per toestel (syslog). Details per client enkel voor beheerders.
app.get('/api/firewall', sec.requireUser, (req, res) => {
  const fwlogs = require('./fwlogs'), fwsnmp = require('./fwsnmp');
  const admin = req.user.role === 'admin';
  const { perClient, recent } = fwlogs.summary(15);
  const devices = {};
  let blocked = 0, threats = 0;
  for (const [ip, c] of perClient) {
    blocked += c.blocked; threats += c.threat + c.malware;
    const { id } = traffic.deviceForIp(ip);
    if (!id) continue;
    const d = devices[id] || (devices[id] = { blocked: 0, threat: 0, malware: 0 });
    d.blocked += c.blocked; d.threat += c.threat; d.malware += c.malware;
  }
  const snmpState = fwsnmp.state();
  res.json({
    syslog: fwlogs.stats.packets > 0, blocked, threats, devices,
    recent: admin ? recent.slice(-60).reverse().map((e) => ({ ...e, device_id: traffic.deviceForIp(e.client).id })) : undefined,
    wan: snmpState.wan, cpu: snmpState.cpu, snmp_updated: snmpState.updated,
    interfaces: admin ? snmpState.interfaces : undefined,
  });
});

// Racks: switches gegroepeerd per rack
app.use('/api', require('./routes/racks'));
app.get('/api/links', sec.requireUser, (req, res) => res.json({ links: require('./links').compute(), vlanRollen: settings.get('vlan_rollen') }));

// ---------- instellingen (admin) ----------
const admin = express.Router();
admin.use(sec.requireUser, sec.requireAdmin);
admin.get('/settings', (req, res) => res.json({ schema: settings.SCHEMA, values: settings.all() }));
admin.put('/settings', (req, res) => {
  try { const ch = settings.update(req.body); audit.log(req, 'settings_changed', null, ch.join(', ')); res.json(settings.all()); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
admin.get('/integrations', (req, res) => res.json(integrations.LIST.map((d) => ({ ...integrations.store.publicView(d), presets: d.presets || undefined }))));
admin.put('/integrations/:id', (req, res) => {
  const def = integrations.BY_ID[req.params.id];
  if (!def) return res.status(404).json({ error: 'Onbekende koppeling' });
  try {
    for (const f of def.fields) if (f.type === 'url' && req.body?.values?.[f.key]) {
      const u = new URL(req.body.values[f.key]);
      if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`${f.label}: enkel http(s)`);
    }
  } catch (e) { return res.status(400).json({ error: e.message.startsWith('Invalid URL') ? 'Ongeldig adres' : e.message }); }
  integrations.store.save(def, req.body || {});
  audit.log(req, 'integration_changed', def.id, req.body?.enabled ? 'aan' : 'uit');
  res.json(integrations.store.publicView(def));
});
admin.post('/integrations/:id/:kind', wrap(async (req, res) => {
  const { id, kind } = req.params;
  if (!['test', 'sync'].includes(kind)) return res.status(404).json({ error: 'Niet gevonden' });
  try {
    const msg = await integrations.run(id, kind);
    audit.log(req, `integration_${kind}`, id, 'ok');
    res.json({ ok: true, message: msg });
  } catch (e) {
    audit.log(req, `integration_${kind}`, id, e.message);
    res.status(400).json({ ok: false, error: e.message });
  }
}));
admin.get('/audit', (req, res) => {
  const limit = Math.min(500, Number(req.query.limit) || 200);
  res.json(db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit));
});
app.use('/api/admin', admin);

app.use('/api', (req, res) => res.status(404).json({ error: 'Niet gevonden' }));

// ---------- statische bestanden ----------
app.use('/vendor/leaflet', express.static(path.join(__dirname, '..', 'node_modules', 'leaflet', 'dist')));
app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html' }));

// ---------- start ----------
setInterval(() => { sec.pruneSessions(); audit.prune(); }, 3600e3).unref();
integrations.start();
monitor.start();

app.listen(PORT, () => {
  console.log(`TDmap ${VERSION} luistert op poort ${PORT}`);
  if (sec.needsSetup()) console.log('Eerste installatie: open TDmap in je browser en maak de beheerder aan met het masterwachtwoord.');
});
