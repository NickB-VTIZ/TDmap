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
function matchRoom(loc, gebouw, idx) {
  if (!loc) return null;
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
        ip, gebouw, locatie: `Rack ${sheetName}`, rack: sheetName, extra: { tabblad: sheetName, poorten: [] },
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
  for (const ws of wb.worksheets) {
    const rows = sheetRows(ws);
    if (/gebouwenbeheer/i.test(ws.name)) devices.push(...parseGebouwenbeheer(rows));
    else if (/camera/i.test(ws.name)) continue; // nog leeg; komt later uit Surveillance Station
    else devices.push(...parseSwitchSheet(rows, ws.name));
  }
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
    for (const d of todo) {
      for (const f of floors) {
        const room = matchRoom(d.locatie, d.gebouw, f.idx);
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
  db.transaction(() => {
    for (const d of devices) {
      const row = { source_key: d.source_key, rack: d.rack || null, extra: JSON.stringify(d.extra || {}) };
      for (const c of cols) row[c] = d[c] ?? null;
      ins.run(row);
      n++;
    }
  })();
  const placed = autoPlace();
  return { imported: n, autoPlaced: placed };
}

module.exports = { importWorkbook, parseWorkbook, matchRoom, roomIndex };
