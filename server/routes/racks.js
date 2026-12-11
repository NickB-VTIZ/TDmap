// Racks: overzicht, aanmaken, switches en patchpanelen toevoegen/verplaatsen/verwijderen.
const express = require('express');
const db = require('../db');
const sec = require('../security');
const audit = require('../audit');
const place = () => { try { require('../importer').autoPlace(); } catch { /* niet erg */ } };

const J = (s) => { try { return s ? JSON.parse(s) : {}; } catch { return {}; } };
const rowOut = (d) => ({ ...d, extra: J(d.extra), metrics: d.metrics ? J(d.metrics) : null, auto_placed: !!d.auto_placed });
const NONE = 'Niet toegewezen';
const cleanName = (v) => String(v ?? '').trim().slice(0, 60);
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

const router = express.Router();

function overview() {
  const sws = db.prepare(`SELECT * FROM devices WHERE type = 'switch' ORDER BY name`).all().map(rowOut);
  const meta = new Map(db.prepare('SELECT * FROM racks').all().map((r) => [r.name, r]));
  const racks = new Map();
  const get = (name) => { if (!racks.has(name)) racks.set(name, { switches: [], patch: [] }); return racks.get(name); };
  for (const name of meta.keys()) get(name);
  for (const s of sws) get(s.rack || NONE).switches.push(s);
  for (const p of db.prepare('SELECT * FROM patchpanels ORDER BY rack, sort, id').all()) {
    const d = J(p.ports);
    get(p.rack).patch.push({ id: p.id, name: p.name, sort: p.sort, manual: !!p.manual, label2Name: d.label2Name, ports: d.ports || [] });
  }
  const list = [...racks.entries()].map(([rack, r]) => ({
    rack, meta: meta.get(rack) || null, unassigned: rack === NONE, switches: r.switches,
    units: [...r.patch.map((p) => ({ kind: 'patch', ...p })), ...r.switches.map((s) => ({ kind: 'switch', sort: s.extra?.rack_volgorde ?? 9999, id: s.id }))]
      .sort((a, b) => a.sort - b.sort || (a.kind === 'patch' ? -1 : 1)),
  }));
  return list.sort((a, b) => (a.unassigned - b.unassigned) || a.rack.localeCompare(b.rack, 'nl', { numeric: true }));
}

router.get('/racks', sec.requireUser, (req, res) => res.json(overview()));

const adm = [sec.requireUser, sec.requireAdmin];
const nextSort = (rack) => {
  const a = db.prepare('SELECT MAX(sort) m FROM patchpanels WHERE rack = ?').get(rack).m ?? -1;
  const b = db.prepare(`SELECT MAX(CAST(json_extract(extra, '$.rack_volgorde') AS INTEGER)) m FROM devices WHERE type = 'switch' AND rack = ?`).get(rack).m ?? -1;
  return Math.max(a, b) + 1;
};
const exists = (name) => db.prepare('SELECT 1 FROM racks WHERE name = ?').get(name)
  || db.prepare('SELECT 1 FROM devices WHERE rack = ?').get(name) || db.prepare('SELECT 1 FROM patchpanels WHERE rack = ?').get(name);

router.post('/racks', adm, (req, res) => {
  const name = cleanName(req.body?.name);
  if (!name || name === NONE) return bad(res, 'Geef het rack een naam');
  if (exists(name)) return bad(res, 'Er bestaat al een rack met die naam', 409);
  db.prepare('INSERT INTO racks (name, room_code, units, note) VALUES (?,?,?,?)').run(name, cleanName(req.body.room_code) || null, Math.min(60, Math.max(4, Number(req.body.units) || 42)), cleanName(req.body.note) || null);
  place();
  audit.log(req, 'rack_created', name);
  res.json({ ok: true });
});

router.put('/racks/:name', adm, (req, res) => {
  const old = req.params.name;
  const name = cleanName(req.body?.name) || old;
  if (old === NONE) return bad(res, 'Dit is geen echt rack');
  if (name !== old && exists(name)) return bad(res, 'Er bestaat al een rack met die naam', 409);
  db.transaction(() => {
    db.prepare(`INSERT INTO racks (name) VALUES (?) ON CONFLICT(name) DO NOTHING`).run(old);
    db.prepare('UPDATE racks SET name = ?, room_code = ?, note = ? WHERE name = ?').run(name, cleanName(req.body.room_code) || null, cleanName(req.body.note) || null, old);
    if (name !== old) {
      db.prepare('UPDATE devices SET rack = ? WHERE rack = ?').run(name, old);
      db.prepare('UPDATE patchpanels SET rack = ?, manual = 1 WHERE rack = ?').run(name, old);
    }
  })();
  place();
  audit.log(req, 'rack_changed', old, name !== old ? `→ ${name}` : null);
  res.json({ ok: true });
});

router.delete('/racks/:name', adm, (req, res) => {
  const name = req.params.name;
  if (name === NONE) return bad(res, 'Dit is geen echt rack');
  db.transaction(() => {
    db.prepare('UPDATE devices SET rack = NULL WHERE rack = ?').run(name);
    db.prepare('DELETE FROM patchpanels WHERE rack = ?').run(name);
    db.prepare('DELETE FROM racks WHERE name = ?').run(name);
  })();
  audit.log(req, 'rack_deleted', name);
  res.json({ ok: true });
});

// switch in rack plaatsen (of weghalen met rack = null)
router.put('/racks/:name/switches/:id', adm, (req, res) => {
  const rack = req.params.name === NONE ? null : req.params.name;
  const d = db.prepare(`SELECT id, name FROM devices WHERE id = ? AND type = 'switch'`).get(Number(req.params.id));
  if (!d) return bad(res, 'Switch niet gevonden', 404);
  if (rack) db.prepare('INSERT INTO racks (name) VALUES (?) ON CONFLICT(name) DO NOTHING').run(rack);
  db.prepare(`UPDATE devices SET rack = ?, extra = json_set(COALESCE(extra,'{}'), '$.rack_volgorde', ?) WHERE id = ?`).run(rack, rack ? nextSort(rack) : null, d.id);
  place();
  audit.log(req, 'rack_switch', d.name, rack || 'uit rack');
  res.json({ ok: true });
});

const cleanPorts = (ports, n) => Array.from({ length: n }, (_, i) => {
  const p = (ports || []).find((x) => Number(x.poort) === i + 1) || {};
  return { poort: i + 1, label: cleanName(p.label) || '', label2: cleanName(p.label2) || '' };
});

router.post('/racks/:name/patchpanels', adm, (req, res) => {
  const rack = req.params.name;
  if (rack === NONE) return bad(res, 'Kies eerst een rack');
  const name = cleanName(req.body?.name) || 'Patchpaneel';
  const n = Math.min(48, Math.max(1, Number(req.body?.poorten) || 24));
  db.prepare('INSERT INTO racks (name) VALUES (?) ON CONFLICT(name) DO NOTHING').run(rack);
  const r = db.prepare('INSERT INTO patchpanels (rack, name, sort, ports, manual) VALUES (?,?,?,?,1)').run(rack, name, nextSort(rack), JSON.stringify({ ports: cleanPorts([], n) }));
  audit.log(req, 'patchpanel_created', `${rack} / ${name}`);
  res.json({ id: r.lastInsertRowid });
});

router.put('/patchpanels/:id', adm, (req, res) => {
  const p = db.prepare('SELECT * FROM patchpanels WHERE id = ?').get(Number(req.params.id));
  if (!p) return bad(res, 'Patchpaneel niet gevonden', 404);
  const cur = J(p.ports);
  const n = Math.min(48, Math.max(1, Number(req.body?.poorten) || (cur.ports || []).length || 24));
  const ports = cleanPorts(req.body?.ports || cur.ports, n);
  db.prepare('UPDATE patchpanels SET name = ?, ports = ?, manual = 1 WHERE id = ?')
    .run(cleanName(req.body?.name) || p.name, JSON.stringify({ label2Name: cleanName(req.body?.label2Name) || cur.label2Name, ports }), p.id);
  audit.log(req, 'patchpanel_changed', `${p.rack} / ${p.name}`);
  res.json({ ok: true });
});

router.delete('/patchpanels/:id', adm, (req, res) => {
  const p = db.prepare('SELECT * FROM patchpanels WHERE id = ?').get(Number(req.params.id));
  if (!p) return bad(res, 'Patchpaneel niet gevonden', 404);
  db.prepare('DELETE FROM patchpanels WHERE id = ?').run(p.id);
  audit.log(req, 'patchpanel_deleted', `${p.rack} / ${p.name}`);
  res.json({ ok: true });
});

// volgorde van eenheden: [{kind:'patch'|'switch', id}]
router.put('/racks/:name/order', adm, (req, res) => {
  const units = Array.isArray(req.body?.units) ? req.body.units : [];
  db.transaction(() => units.forEach((u, i) => {
    if (u.kind === 'patch') db.prepare('UPDATE patchpanels SET sort = ?, manual = 1 WHERE id = ? AND rack = ?').run(i, Number(u.id), req.params.name);
    else if (u.kind === 'switch') db.prepare(`UPDATE devices SET extra = json_set(COALESCE(extra,'{}'), '$.rack_volgorde', ?) WHERE id = ? AND rack = ?`).run(i, Number(u.id), req.params.name);
  }))();
  res.json({ ok: true });
});

module.exports = router;
