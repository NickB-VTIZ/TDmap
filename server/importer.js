// Importeert NetwerkVTIZ.xlsx naar de toestellenlijst.
// Wachtwoord- en gebruikerskolommen worden bewust NOOIT gelezen.
const ExcelJS = require('exceljs');
const db = require('./db');

const GENERIEK = new Set(['werkplaats', 'berging', 'leslokaal', 'bureel', 'wc', 'room', 'kleedruimte',
  'leerklas', 'gang', 'traphal', 'opslag', 'douches']);

const norm = (s) => String(s ?? '').toLowerCase().replace(/[\s.\-_/]/g, '');

function cellText(v) {
  if (v == null) return null;
  if (typeof v === 'object') {
    if (v.richText) v = v.richText.map((t) => t.text).join('');
    else if (v.text != null) v = v.text;
    else if (v.result != null) v = v.result;
    else return null;
  }
  const s = String(v).trim();
  return s === '' ? null : s;
}

function sheetRows(ws) {
  const rows = [];
  ws.eachRow({ includeEmpty: true }, (row, n) => {
    const vals = [];
    for (let c = 1; c <= ws.columnCount; c++) vals.push(cellText(row.getCell(c).value));
    rows[n - 1] = vals;
  });
  for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
  return rows;
}

// ---------- lokalen opzoeken ----------
function roomIndex(floorId) {
  const rooms = db.prepare('SELECT * FROM rooms WHERE floor_id = ?').all(floorId);
  const byCode = new Map();
  for (const r of rooms) if (!byCode.has(norm(r.code))) byCode.set(norm(r.code), r);
  return { rooms, byCode };
}

// Probeert een locatie-tekst (bv. "F2", "B13", "E04", "Stookplaats D") aan een lokaal te koppelen.
// Probeert meerdere lezingen van een locatie: "A10/A11" -> A10, "B102(garage)" -> B102, "F3 gang" -> F3
function locCandidates(loc) {
  const s = String(loc || '').replace(/\?+/g, '').trim();
  const out = [s];
  const noParen = s.replace(/\(.*?\)/g, '').trim();
  out.push(noParen);
  for (const part of noParen.split(/[\/,]/)) out.push(part.trim(), part.trim().split(/\s+/)[0]);
  return [...new Set(out.filter(Boolean))];
}

function matchRoom(loc, gebouw, idx) {
  if (!loc) return null;
  // "Sporthal D-blok" -> gebouw D
  const blok = /\b([A-G])[\s-]?blok\b/i.exec(String(loc));
  if (blok) gebouw = blok[1].toUpperCase();
  // eerst alle lezingen als lokaalcode, pas daarna op lokaalnaam
  for (const c of locCandidates(loc)) { const r = matchOne(c, gebouw, idx, false); if (r) return r; }
  for (const c of locCandidates(loc)) { const r = matchOne(c, gebouw, idx, true); if (r) return r; }
  return null;
}

function matchOne(loc, gebouw, idx, byName) {
  const n = norm(loc);
  if (idx.byCode.has(n)) return idx.byCode.get(n);

  // korte codes: E04 -> E0.04, F2 -> F0.02, D3 -> D0.03, A004 -> A4
  const m = /^([a-g])0*(\d{1,2})([a-z]?)$/i.exec(String(loc).replace(/\s/g, ''));
  if (m) {
    const L = m[1].toUpperCase(), nr = parseInt(m[2], 10), suf = m[3].toLowerCase();
    const cands = [`${L}0.${String(nr).padStart(2, '0')}${suf}`, `${L}${nr}${suf}`];
    for (const c of cands) if (idx.byCode.has(norm(c))) return idx.byCode.get(norm(c));
    // B13 -> B13a (eerste deel van een gesplitst lokaal)
    if (!suf) {
      const pre = idx.rooms.filter((r) => new RegExp(`^${L}${nr}[a-z]$`, 'i').test(norm(r.code)));
      if (pre.length) return pre.sort((a, b) => a.code.localeCompare(b.code))[0];
    }
  }

  // "Stookplaats X": enkel als er in gebouw X precies één stookplaats is
  const st = /stookplaats\s*([a-g])\b/i.exec(loc);
  if (st) {
    const L = st[1].toUpperCase();
    const c = idx.rooms.filter((r) => r.gebouw === L && /stookplaats/i.test(r.naam || ''));
    return c.length === 1 ? c[0] : null;
  }

  // lokaalnaam in de locatie (bv. "leerlingensecretariaat"), niet-generiek en uniek in het gebouw
  if (!byName) return null;
  const c = idx.rooms.filter((r) => {
    const nn = norm(r.naam);
    return nn.length >= 8 && !GENERIEK.has(nn) && (!gebouw || r.gebouw === gebouw) && n.includes(nn);
  });
  return c.length === 1 ? c[0] : null;
}

// ---------- tabblad Gebouwenbeheer ----------
function typeFromMerk(merk) {
  const m = norm(merk);
  if (m.includes('shelly')) return 'shelly';
  if (m.includes('loxone')) return 'loxone';
  if (m.includes('sma')) return 'sma';
  if (m.includes('siemens') || m.includes('socomec') || m.includes('schneider')) return 'modbus';
  return 'overig';
}

function parseGebouwenbeheer(rows) {
  const head = rows[0].map((h) => norm(h));
  const col = (name) => head.indexOf(name);
  const C = {
    gebouw: col('gebouw'), naam: col('naam'), functie: col('functie'), locatie: col('locatie'),
    merk: col('apparaatmerk'), model: col('apparaattype'), protocol: col('protocol'),
    oud: col('oud'), nieuw: col('nieuw'), patch: col('patchpaneel'), port: col('switchport'),
  };
  const out = [];
  for (const r of rows.slice(1)) {
    const naam = r[C.naam];
    if (!naam || !r[C.merk] || !r[C.nieuw]) continue;
    const oud = r[C.oud];
    const isMac = oud && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(oud);
    let switchName = null, switchPort = r[C.port] || null;
    const sp = switchPort && /^(\S*SW\S*)\s+(.+)$/i.exec(switchPort);
    if (sp) { switchName = sp[1]; switchPort = sp[2]; }
    out.push({
      source_key: `gb:${norm(naam)}`,
      type: typeFromMerk(r[C.merk]),
      name: naam, merk: r[C.merk], model: r[C.model], protocol: r[C.protocol],
      ip: r[C.nieuw], mac: isMac ? oud : null,
      gebouw: r[C.gebouw] === 'X' ? null : r[C.gebouw],
      locatie: r[C.locatie], functie: r[C.functie],
      switch_name: switchName, switch_port: switchPort,
      extra: { oud_ip: !isMac && oud ? oud : undefined, patchpaneel: r[C.patch] || undefined },
    });
  }
  return out;
}

// ---------- switch-tabbladen (B012, F105, E001, Dblok, Ablok) ----------
// Per switch 4 rijen: type (oneven poorten), locatie (oneven), type (even), locatie (even).
// De rij erboven / eronder bevat de poortnummers.
// Patchpanelen: rij "patchN" met labels per poort, eronder eventueel een tweede labelrij (bv. "Label op kabel")
function parsePatchPanels(rows, sheetName) {
  const panels = [];
  for (let i = 0; i < rows.length; i++) {
    const name = rows[i][0];
    if (!name || !/^patch\s*\d*/i.test(name)) continue;
    const r1 = rows[i] || [], r2 = rows[i + 1] || [];
    const second = !r2[0] || /label/i.test(r2[0]);
    const ports = [];
    const n = Math.max(24, r1.length - 1);
    for (let c = 1; c <= Math.min(n, 48); c++) {
      const a = r1[c] ?? null, b = second ? (r2[c] ?? null) : null;
      ports.push({ poort: c, label: a != null ? String(a) : null, label2: b != null ? String(b) : null });
    }
    while (ports.length > 24 && !ports[ports.length - 1].label && !ports[ports.length - 1].label2) ports.pop();
    panels.push({ rack: sheetName, name: String(name).trim(), sort: i, ports, label2Name: second && r2[0] ? String(r2[0]) : null });
  }
  return panels;
}

function parseSwitchSheet(rows, sheetName) {
  const gebouw = (/^([A-G])/i.exec(sheetName) || [])[1]?.toUpperCase() || null;
  const out = [];
  const seenSwitch = new Set();
  for (let i = 0; i < rows.length; i++) {
    const name = rows[i][0];
    if (!name || !/SW\d+$/i.test(name)) continue;
    const typeOdd = rows[i] || [], locOdd = rows[i + 1] || [], typeEven = rows[i + 2] || [], locEven = rows[i + 3] || [];
    const portsOdd = rows[i - 1] || [], portsEven = rows[i + 4] || [];
    const ip = /^\d+\.\d+\.\d+\.\d+$/.test(locOdd[0] || '') ? locOdd[0] : null;
    const model = typeEven[0] && /aruba|cx|cisco|hp/i.test(typeEven[0]) ? typeEven[0] : null;

    let sw = out.find((d) => d.type === 'switch' && d.name === name);
    if (!seenSwitch.has(name)) {
      seenSwitch.add(name);
      sw = {
        source_key: `sw:${norm(name)}`, type: 'switch', name, merk: model ? model.split(' ')[0] : null, model,
        ip, gebouw, locatie: `Rack ${sheetName}`, rack: sheetName, extra: { tabblad: sheetName, rack_volgorde: i, poorten: [] },
      };
      out.push(sw);
    }

    const take = (typeRow, locRow, portRow) => {
      for (let c = 1; c < typeRow.length; c++) {
        const t = typeRow[c];
        if (!t) continue;
        const loc = locRow[c] || null;
        const port = portRow[c] != null ? String(portRow[c]).replace(/\s+/g, ' ') : String(c);
        // alle poortlabels bewaren voor de rackweergave
        if (sw && sw.extra.poorten.length < 96) sw.extra.poorten.push({ poort: port, label: t, locatie: loc && loc !== '?' ? loc : null });
        let type = null, devName = null;
        if (/^ap[_\s]?\d+$/i.test(t)) { type = 'ap'; devName = t.toLowerCase().replace(/[_\s]/, ''); }
        else if (/^ap$/i.test(t)) { type = 'ap'; devName = `AP ${loc || name + ' p' + port}`; }
        else if (/^cam/i.test(t)) { type = 'camera'; devName = `Camera ${loc && loc !== '?' ? loc : name + ' p' + port}`; }
        if (!type) continue;
        out.push({
          source_key: `port:${norm(name)}:${norm(port)}`,
          type, name: devName, gebouw, locatie: loc && loc !== '?' ? loc : null,
          switch_name: name, switch_port: port, extra: { tabblad: sheetName },
        });
      }
    };
    take(typeOdd, locOdd, portsOdd);
    take(typeEven, locEven, portsEven);
    i += 3;
  }
  return out;
}

async function parseWorkbook(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const devices = [];
  const patchpanels = [];
  for (const ws of wb.worksheets) {
    const rows = sheetRows(ws);
    if (/gebouwenbeheer/i.test(ws.name)) devices.push(...parseGebouwenbeheer(rows));
    else if (/camera/i.test(ws.name)) continue; // nog leeg; komt later uit Surveillance Station
    else { devices.push(...parseSwitchSheet(rows, ws.name)); patchpanels.push(...parsePatchPanels(rows, ws.name)); }
  }
  parseWorkbook.lastPatchpanels = patchpanels;
  // dubbele bronsleutels (zelfde switch in twee tabbladen) samenvoegen
  const map = new Map();
  for (const d of devices) if (!map.has(d.source_key)) map.set(d.source_key, d);
  return [...map.values()];
}

// Plaatst toestellen die nog geen positie hebben in hun lokaal (licht verspreid rond het lokaallabel).
// De verdiepingen worden in volgorde doorzocht; de eerste die een passend lokaal heeft, wint.
function autoPlace() {
  const floors = db.prepare('SELECT id FROM floors ORDER BY sort').all().map((f) => ({ id: f.id, idx: roomIndex(f.id) }));
  const todo = db.prepare('SELECT * FROM devices WHERE x IS NULL').all();
  const perRoom = new Map(
    db.prepare('SELECT floor_id, room_code, COUNT(*) n FROM devices WHERE x IS NOT NULL GROUP BY floor_id, room_code').all()
      .map((r) => [`${r.floor_id}|${r.room_code}`, r.n])
  );
  const upd = db.prepare('UPDATE devices SET floor_id=?, x=?, y=?, room_code=?, auto_placed=1 WHERE id=?');
  let placed = 0;
  db.transaction(() => {
    const rackRoom = new Map(db.prepare('SELECT name, room_code FROM racks WHERE room_code IS NOT NULL').all().map((r) => [r.name, r.room_code]));
    for (const d of todo) {
      // switches: lokaal van het rack, anders de racknaam ("Rack F105" → F105)
      const locs = d.type === 'switch' ? [rackRoom.get(d.rack), d.rack, d.locatie].filter(Boolean).map((l) => String(l).replace(/^rack\s+/i, '')) : [d.locatie];
      for (const f of floors) {
        let room = null;
        for (const l of locs) { room = matchRoom(l, d.gebouw, f.idx); if (room) break; }
        if (!room) continue;
        const key = `${f.id}|${room.code}`;
        const k = perRoom.get(key) || 0;
        perRoom.set(key, k + 1);
        const ang = k * 2.4, rad = 55 + 22 * k;
        upd.run(f.id, room.x + Math.cos(ang) * rad, room.y + 45 + Math.sin(ang) * rad * 0.6, room.code, d.id);
        placed++;
        break;
      }
    }
  })();
  return placed;
}

// Upsert: velden uit Excel worden bijgewerkt, posities en notities blijven behouden.
async function importWorkbook(buffer) {
  const devices = await parseWorkbook(buffer);
  const cols = ['type', 'name', 'merk', 'model', 'ip', 'mac', 'gebouw', 'locatie', 'functie', 'protocol', 'switch_name', 'switch_port'];
  // extra wordt samengevoegd (zodat bv. Modbus-registers en Synology-id's blijven), rack enkel ingevuld als het nog leeg is
  const ins = db.prepare(`INSERT INTO devices (source_key, ${cols.join(',')}, rack, extra)
    VALUES (@source_key, ${cols.map((c) => '@' + c).join(',')}, @rack, @extra)
    ON CONFLICT(source_key) DO UPDATE SET ${cols.map((c) => `${c}=excluded.${c}`).join(',')},
      rack=COALESCE(devices.rack, excluded.rack),
      extra=json_patch(COALESCE(devices.extra, '{}'), excluded.extra), updated_at=datetime('now')`);
  let n = 0;
  const dedupe = require('./dedupe');
  db.transaction(() => {
    for (const d of devices) {
      // verwijderd of samengevoegd met een ander toestel (bv. "Camera ZB" = "Ziekenboeg" uit Surveillance Station)
      const rz = dedupe.resolve(d.source_key);
      if (rz?.deleted) continue;
      if (rz?.id) {
        const fill = cols.filter((c) => !['name', 'type'].includes(c));
        db.prepare(`UPDATE devices SET ${fill.map((c) => `${c} = COALESCE(@${c}, ${c})`).join(', ')}, rack = COALESCE(rack, @rack),
          extra = json_patch(COALESCE(extra, '{}'), @extra), updated_at = datetime('now') WHERE id = @id`)
          .run({ ...Object.fromEntries(fill.map((c) => [c, d[c] ?? null])), rack: d.rack || null, extra: JSON.stringify({ ...(d.extra || {}), excel_naam: d.name }), id: rz.id });
        n++;
        continue;
      }
      // Switch uit Excel die Aruba al kent onder een andere naam (zelfde IP): gegevens samenvoegen i.p.v. een dubbel toestel
      if (d.type === 'switch' && d.ip) {
        const twin = db.prepare(`SELECT * FROM devices WHERE type = 'switch' AND ip = ? AND (source_key IS NULL OR source_key != ?)`).get(d.ip, d.source_key);
        if (twin) {
          const ex = { ...(twin.extra ? JSON.parse(twin.extra) : {}), ...(d.extra || {}), excel_naam: d.name };
          db.prepare(`UPDATE devices SET rack = COALESCE(rack, ?), model = COALESCE(model, ?), extra = ? WHERE id = ?`).run(d.rack || null, d.model || null, JSON.stringify(ex), twin.id);
          const dup = db.prepare('SELECT * FROM devices WHERE source_key = ?').get(d.source_key);
          if (dup) {
            if (twin.x == null && dup.x != null) db.prepare('UPDATE devices SET floor_id = ?, x = ?, y = ?, room_code = ?, auto_placed = ? WHERE id = ?').run(dup.floor_id, dup.x, dup.y, dup.room_code, dup.auto_placed, twin.id);
            db.prepare('DELETE FROM devices WHERE id = ?').run(dup.id);
          }
          n++;
          continue;
        }
      }
      const row = { source_key: d.source_key, rack: d.rack || null, extra: JSON.stringify(d.extra || {}) };
      for (const c of cols) row[c] = d[c] ?? null;
      ins.run(row);
      n++;
    }
  })();
  // toestellen op poorten van een samengevoegde switch verwijzen naar de naam uit Aruba
  for (const sw of db.prepare(`SELECT name, extra FROM devices WHERE type = 'switch' AND extra LIKE '%excel_naam%'`).all()) {
    const xn = JSON.parse(sw.extra).excel_naam;
    if (xn && xn !== sw.name) db.prepare('UPDATE devices SET switch_name = ? WHERE switch_name = ?').run(sw.name, xn);
  }
  // patchpanelen per rack vervangen door wat in de Excel staat
  const pps = parseWorkbook.lastPatchpanels || [];
  db.transaction(() => {
    // in de app aangepaste of toegevoegde patchpanelen (manual = 1) blijven staan
    for (const rack of new Set(pps.map((p) => p.rack))) db.prepare('DELETE FROM patchpanels WHERE rack = ? AND COALESCE(manual, 0) = 0').run(rack);
    const ins2 = db.prepare('INSERT INTO patchpanels (rack, name, sort, ports) VALUES (?,?,?,?)');
    const kept = db.prepare('SELECT 1 FROM patchpanels WHERE rack = ? AND name = ? AND manual = 1');
    for (const p of pps) if (!kept.get(p.rack, p.name)) ins2.run(p.rack, p.name, p.sort, JSON.stringify({ label2Name: p.label2Name, ports: p.ports }));
  })();
  const placed = autoPlace();
  return { imported: n, autoPlaced: placed, patchpanels: pps.length };
}

// AP-lijst (naam; locatie; serienummer; opmerking), bv. uit de papieren AP-lijst.
// Koppelt aan bestaande AP's via serienummer, exacte naam of hetzelfde AP-nummer (ap52 = VTIKOBA_AP_52).
function importApList(text) {
  const apNr = (s) => { const m = /(?:^ap|_ap_)0*(\d+)$/i.exec(String(s || '').trim()); return m ? Number(m[1]) : null; };
  const rows = String(text || '').split(/\r?\n/).map((l) => l.split(/[;\t]/).map((x) => x.trim())).filter((r) => r[0] && !/^ap\s*name|^naam/i.test(r[0]));
  const aps = db.prepare(`SELECT * FROM devices WHERE type = 'ap'`).all();
  let updated = 0, created = 0;
  const reset = [];
  const used = new Set();
  db.transaction(() => {
    for (const [name, locatie = '', serial = '', opmerking = ''] of rows) {
      if (!/^[\w .\-]{2,60}$/.test(name)) continue;
      const nr = apNr(name);
      const gebouw = (/\b([A-G])[\s-]?blok\b/i.exec(locatie) || /^([A-G])/i.exec(locatie) || [])[1]?.toUpperCase() || null;
      const nl = (s) => norm(String(s || '').replace(/\(.*?\)/g, '')).replace(/([a-z])0+(\d)/, '$1$2');
      const free = (a) => !used.has(a.id);
      const byNr = nr != null ? aps.filter((a) => free(a) && apNr(a.name) === nr) : [];
      let d = (serial && aps.find((a) => a.serial && a.serial.toUpperCase() === serial.toUpperCase()))
        || aps.find((a) => free(a) && norm(a.name) === norm(name))
        || byNr.find((a) => a.gebouw === gebouw) || byNr[0]
        // generieke AP uit Excel ("AP B13") op dezelfde locatie
        || (locatie && aps.find((a) => free(a) && /^ap\s/i.test(a.name) && a.locatie && nl(a.locatie) === nl(locatie)));
      if (d) used.add(d.id);
      if (d) {
        db.prepare(`UPDATE devices SET name = ?, serial = COALESCE(?, serial), locatie = COALESCE(?, locatie), gebouw = COALESCE(?, gebouw),
          notes = COALESCE(?, notes), updated_at = datetime('now') WHERE id = ?`)
          .run(name, serial || null, locatie || null, gebouw, opmerking || null, d.id);
        if (d.auto_placed && locatie && d.locatie !== locatie) reset.push(d.id); // onbevestigde plaats opnieuw bepalen
        updated++;
      } else if (require('./dedupe').resolve(serial ? `aruba:${serial}` : `aplist:${norm(name)}`)?.deleted) {
        continue;
      } else {
        const info = db.prepare(`INSERT INTO devices (source_key, type, name, serial, locatie, gebouw, notes, merk) VALUES (?, 'ap', ?, ?, ?, ?, ?, 'Aruba')`)
          .run(serial ? `aruba:${serial}` : `aplist:${norm(name)}`, name, serial || null, locatie || null, gebouw, opmerking || null);
        aps.push({ id: info.lastInsertRowid, name, serial });
        created++;
      }
    }
    for (const id of reset) db.prepare('UPDATE devices SET x = NULL, y = NULL, floor_id = NULL, room_code = NULL, auto_placed = 0 WHERE id = ?').run(id);
  })();
  return { rows: rows.length, updated, created, autoPlaced: autoPlace() };
}

module.exports = { importWorkbook, parseWorkbook, matchRoom, roomIndex, importApList, autoPlace };
