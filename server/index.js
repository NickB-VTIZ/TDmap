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
const rowOut = (d) => ({ ...d, extra: J(d.extra), metrics: d.metrics ? J(d.metrics) : null, auto_placed: !!d.auto_placed });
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

app.delete('/api/devices/:id', sec.requireUser, sec.requireAdmin, (req, res) => {
  const d = db.prepare('SELECT name FROM devices WHERE id = ?').get(Number(req.params.id));
  db.prepare('DELETE FROM devices WHERE id = ?').run(Number(req.params.id));
  if (d) audit.log(req, 'device_deleted', d.name);
  res.json({ ok: true });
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

app.get('/api/devices/:id/ports', sec.requireUser, wrap(async (req, res) => {
  const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(req.params.id));
  if (!d || d.type !== 'switch' || !d.serial) return res.status(404).json({ error: 'Geen switch met serienummer (synchroniseer eerst Aruba Central)' });
  const cfg = integrations.store.getConfig('aruba');
  if (!cfg.enabled) return res.status(409).json({ error: 'Koppeling Aruba Central staat uit' });
  const ex = J(d.extra);
  const ports = await integrations.BY_ID.aruba.switchPorts(cfg, d.serial, ex.switch_type, ex.site_id || ex.site);
  // aantal poorten onthouden voor het frontpaneel
  const n = ports.map((p) => parseInt(String(p.port).split('/').pop(), 10)).filter((x) => Number.isFinite(x) && x <= 96);
  if (n.length) db.prepare("UPDATE devices SET extra = json_set(COALESCE(extra,'{}'), '$.poort_aantal', ?) WHERE id = ?").run(Math.max(...n), d.id);
  res.json(ports);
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
app.get('/api/racks', sec.requireUser, (req, res) => {
  const sws = db.prepare(`SELECT * FROM devices WHERE type = 'switch' ORDER BY rack, name`).all().map(rowOut);
  const attached = db.prepare(`SELECT id, name, type, switch_name, switch_port, status FROM devices WHERE switch_name IS NOT NULL`).all();
  const racks = {};
  for (const s of sws) {
    const key = s.rack || 'Niet toegewezen';
    (racks[key] ||= { switches: [], patch: [] }).switches.push({ ...s, toestellen: attached.filter((a) => a.switch_name === s.name) });
  }
  for (const p of db.prepare('SELECT * FROM patchpanels ORDER BY rack, sort').all()) {
    const d = J(p.ports);
    (racks[p.rack] ||= { switches: [], patch: [] }).patch.push({ id: p.id, name: p.name, sort: p.sort, label2Name: d.label2Name, ports: d.ports || [] });
  }
  // eenheden in de volgorde van de Excel (patchpanelen bovenaan, dan switches)
  res.json(Object.entries(racks).map(([rack, r]) => ({
    rack, switches: r.switches,
    units: [...r.patch.map((p) => ({ kind: 'patch', sort: p.sort, ...p })), ...r.switches.map((s) => ({ kind: 'switch', sort: s.extra?.rack_volgorde ?? 9999, id: s.id }))]
      .sort((a, b) => a.sort - b.sort),
  })));
});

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

app.listen(PORT, () => {
  console.log(`TDmap ${VERSION} luistert op poort ${PORT}`);
  if (sec.needsSetup()) console.log('Eerste installatie: open TDmap in je browser en maak de beheerder aan met het masterwachtwoord.');
});
