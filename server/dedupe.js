// Dubbele toestellen samenvoegen, verwijderen zonder dat een import ze terugbrengt, en suggesties voor dubbels
// (bv. "Camera ZB" uit Excel = "Ziekenboeg" uit Surveillance Station).
const db = require('./db');

db.exec(`
CREATE TABLE IF NOT EXISTS device_aliases (source_key TEXT PRIMARY KEY, device_id INTEGER NOT NULL, name TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS deleted_keys (source_key TEXT PRIMARY KEY, name TEXT, type TEXT, ip TEXT, deleted_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS dup_dismissed (a INTEGER NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a, b));
`);
{
  const cols = db.prepare('PRAGMA table_info(devices)').all().map((c) => c.name);
  if (!cols.includes('ignore_until')) db.exec('ALTER TABLE devices ADD COLUMN ignore_until TEXT');
  if (!cols.includes('ignore_reason')) db.exec('ALTER TABLE devices ADD COLUMN ignore_reason TEXT');
}

const J = (s) => { try { return s ? JSON.parse(s) : {}; } catch { return {}; } };

// Wat moet een import met deze bronsleutel doen? { deleted } of { id } (gekoppeld aan een ander toestel) of null
function resolve(sourceKey) {
  if (!sourceKey) return null;
  if (db.prepare('SELECT 1 FROM deleted_keys WHERE source_key = ?').get(sourceKey)) return { deleted: true };
  const a = db.prepare('SELECT device_id FROM device_aliases WHERE source_key = ?').get(sourceKey);
  if (a && db.prepare('SELECT 1 FROM devices WHERE id = ?').get(a.device_id)) return { id: a.device_id };
  return null;
}

const FILL = ['ip', 'mac', 'serial', 'model', 'merk', 'gebouw', 'locatie', 'functie', 'protocol', 'switch_name', 'switch_port', 'rack'];

// drop samenvoegen in keep. name: optioneel de naam die moet blijven.
function merge(keepId, dropId, name) {
  const keep = db.prepare('SELECT * FROM devices WHERE id = ?').get(keepId);
  const drop = db.prepare('SELECT * FROM devices WHERE id = ?').get(dropId);
  if (!keep || !drop || keep.id === drop.id) throw new Error('Kies twee verschillende toestellen');
  db.transaction(() => {
    const sets = [], vals = { id: keep.id };
    for (const c of FILL) if ((keep[c] == null || keep[c] === '') && drop[c] != null && drop[c] !== '') { sets.push(`${c} = @${c}`); vals[c] = drop[c]; }
    if (keep.x == null && drop.x != null) { sets.push('floor_id = @floor_id, x = @x, y = @y, room_code = @room_code, auto_placed = @auto_placed'); Object.assign(vals, { floor_id: drop.floor_id, x: drop.x, y: drop.y, room_code: drop.room_code, auto_placed: drop.auto_placed }); }
    if (drop.notes && drop.notes !== keep.notes) { sets.push('notes = @notes'); vals.notes = [keep.notes, drop.notes].filter(Boolean).join('\n'); }
    const ex = { ...J(drop.extra), ...J(keep.extra) };
    const finalName = name && String(name).trim() ? String(name).trim().slice(0, 200) : keep.name;
    ex.aliassen = [...new Set([...(J(keep.extra).aliassen || []), ...(J(drop.extra).aliassen || []), keep.name, drop.name].filter((n) => n && n !== finalName))];
    sets.push('extra = @extra', 'name = @name'); vals.extra = JSON.stringify(ex); vals.name = finalName;
    db.prepare(`UPDATE devices SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = @id`).run(vals);
    // bronsleutels van het weggevallen toestel blijven verwijzen naar het behouden toestel
    db.prepare('UPDATE device_aliases SET device_id = ? WHERE device_id = ?').run(keep.id, drop.id);
    if (drop.source_key) db.prepare('INSERT OR REPLACE INTO device_aliases (source_key, device_id, name) VALUES (?,?,?)').run(drop.source_key, keep.id, drop.name);
    // verwijzingen meenemen
    for (const old of [drop.name, keep.name]) if (old !== finalName && keep.type === 'switch') db.prepare('UPDATE devices SET switch_name = ? WHERE switch_name = ?').run(finalName, old);
    if (drop.type === 'switch') db.prepare('UPDATE devices SET switch_name = ? WHERE switch_name = ?').run(finalName, drop.name);
    try {
      db.prepare('UPDATE OR IGNORE sensors SET device_id = ? WHERE device_id = ?').run(keep.id, drop.id);
    } catch { /* monitoring nog niet geladen */ }
    db.prepare('DELETE FROM devices WHERE id = ?').run(drop.id);
    db.prepare('DELETE FROM dup_dismissed WHERE a = ? OR b = ?').run(drop.id, drop.id);
  })();
  return db.prepare('SELECT * FROM devices WHERE id = ?').get(keep.id);
}

// Verwijderen: ook alle bronsleutels onthouden, zodat import/synchronisatie het toestel niet terugbrengt
function remove(id) {
  const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
  if (!d) return null;
  db.transaction(() => {
    const keys = [d.source_key, ...db.prepare('SELECT source_key FROM device_aliases WHERE device_id = ?').all(id).map((r) => r.source_key)].filter(Boolean);
    for (const k of keys) db.prepare('INSERT OR REPLACE INTO deleted_keys (source_key, name, type, ip) VALUES (?,?,?,?)').run(k, d.name, d.type, d.ip);
    db.prepare('DELETE FROM device_aliases WHERE device_id = ?').run(id);
    db.prepare('DELETE FROM devices WHERE id = ?').run(id);
  })();
  return d;
}
function deletedList() { return db.prepare('SELECT * FROM deleted_keys ORDER BY deleted_at DESC').all(); }
function restore(sourceKey) { db.prepare('DELETE FROM deleted_keys WHERE source_key = ?').run(sourceKey); }

// ---------- suggesties ----------
const STOP = new Set(['camera', 'cam', 'ipcam', 'ap', 'accesspoint', 'switch', 'sw', 'shelly', 'loxone', 'modbus', 'meter', 'de', 'het', 'van', 'en', 'lokaal', 'blok', 'binnen', 'buiten', 'gang', 'vtiz', 'vti']);
const tokens = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter((t) => t && !STOP.has(t));
const flat = (s) => tokens(s).join('');
const srcOf = (d) => (d.source_key ? String(d.source_key).split(':')[0] : 'handmatig');
const EXCEL = new Set(['gb', 'sw', 'port', 'ap', 'excel', 'apl']);
const family = (k) => (EXCEL.has(k) ? 'excel' : k);

// "zb" ↔ "ziekenboeg", "lk" ↔ "leraarskamer", "ab" ↔ "atelier bouw": afkorting = beginletter + letters in volgorde
function abbrScore(abbr, full) {
  const a = abbr.toLowerCase(), words = tokens(full);
  if (a.length < 2 || a.length > 5 || !/^[a-z]+$/.test(a) || !words.length) return 0;
  if (words.length >= a.length && words.slice(0, a.length).map((w) => w[0]).join('') === a) return 1; // initialen
  const f = words.join('');
  if (f.length <= a.length + 1 || f[0] !== a[0]) return 0;
  let i = 1;
  for (let j = 1; j < f.length && i < a.length; j++) if (f[j] === a[i]) i++;
  if (i < a.length) return 0;
  // laatste letter van de afkorting liefst na de helft (samenstelling: zieken|boeg)
  return f.indexOf(a[a.length - 1], 1) >= Math.floor(f.length / 3) ? 0.85 : 0.6;
}
function nameScore(a, b) {
  const fa = flat(a), fb = flat(b);
  if (!fa || !fb) return [0, null];
  if (fa === fb) return [1, 'zelfde naam'];
  if (fa.length >= 4 && fb.length >= 4 && (fa.includes(fb) || fb.includes(fa))) return [0.75, 'naam komt voor in de andere'];
  const ta = tokens(a), tb = tokens(b);
  let best = 0;
  for (const x of ta) for (const y of tb) {
    if (x.length <= 5 && y.length > x.length) best = Math.max(best, abbrScore(x, y));
    if (y.length <= 5 && x.length > y.length) best = Math.max(best, abbrScore(y, x));
  }
  for (const x of ta) if (x.length <= 5) best = Math.max(best, abbrScore(x, b));
  for (const y of tb) if (y.length <= 5) best = Math.max(best, abbrScore(y, a));
  if (best) return [best * 0.8, 'afkorting'];
  const inter = ta.filter((t) => tb.includes(t) && t.length > 2).length;
  return inter ? [Math.min(0.6, inter / Math.max(ta.length, tb.length)), 'gemeenschappelijke woorden'] : [0, null];
}

const portNo = (p) => { const m = /(\d+)\s*$/.exec(String(p ?? '')); return m ? String(Number(m[1])) : null; };
const isLive = (d) => !EXCEL.has(srcOf(d)) && srcOf(d) !== 'handmatig';

function suggestions(limit = 200) {
  const devs = db.prepare('SELECT * FROM devices').all();
  const dismissed = new Set(db.prepare('SELECT a, b FROM dup_dismissed').all().map((r) => `${r.a}-${r.b}`));
  const out = [];
  // LLDP: welke buur ziet een switch live op welke poort? (switchnaam|poort → naam van de buur)
  const lldp = new Map();
  for (const s of devs.filter((d) => d.type === 'switch')) {
    const ex = J(s.extra);
    for (const p of (ex.live_ports || [])) {
      if (!p.buur) continue;
      for (const n of [s.name, ex.excel_naam, ex.aruba_naam].filter(Boolean)) lldp.set(`${flat(n) || n.toLowerCase()}|${portNo(p.port)}`, String(p.buur).toLowerCase());
    }
  }
  const byName = new Map(devs.map((d) => [String(d.name).toLowerCase(), d]));
  // per lokaal en type: toestellen uit een live bron (Aruba/UniFi/Synology)
  const liveInRoom = new Map();
  for (const d of devs) if (d.room_code && isLive(d)) { const k = `${d.type}|${d.room_code}`; liveInRoom.set(k, (liveInRoom.get(k) || 0) + 1); }
  for (let i = 0; i < devs.length; i++) for (let j = i + 1; j < devs.length; j++) {
    const a = devs[i], b = devs[j];
    const ta = a.type, tb = b.type;
    if (ta !== tb && !(ta === 'overig' || tb === 'overig')) continue;
    if (family(srcOf(a)) === family(srcOf(b)) && srcOf(a) !== 'handmatig') continue; // zelfde bron: geen dubbel
    const key = a.id < b.id ? `${a.id}-${b.id}` : `${b.id}-${a.id}`;
    if (dismissed.has(key)) continue;
    let score = 0; const why = [];
    if (a.mac && b.mac && a.mac.toLowerCase() === b.mac.toLowerCase()) { score += 80; why.push('zelfde MAC'); }
    if (a.serial && b.serial && a.serial === b.serial) { score += 80; why.push('zelfde serienummer'); }
    if (a.ip && b.ip) { if (a.ip.split(':')[0] === b.ip.split(':')[0]) { score += 60; why.push('zelfde IP'); } else score -= 35; }
    // naam tegen naam, en tegen de locatie/functie uit Excel (camera "ZB" met locatie "Ziekenboeg")
    let best = [0, null];
    for (const [x, y] of [[a.name, b.name], [a.name, b.locatie], [b.name, a.locatie], [a.name, b.functie], [b.name, a.functie], [a.locatie, b.locatie]]) {
      const s = nameScore(x, y); if (s[0] > best[0]) best = s;
    }
    if (best[0]) { score += Math.round(best[0] * 65); why.push(best[1]); }
    // Excel zegt "AP op switch X poort 8" en de switch ziet live op poort 8 dat toestel (LLDP)
    for (const [x, y] of [[a, b], [b, a]]) {
      if (!x.switch_name || !portNo(x.switch_port)) continue;
      const buur = lldp.get(`${flat(x.switch_name) || x.switch_name.toLowerCase()}|${portNo(x.switch_port)}`);
      if (buur && (buur === String(y.name).toLowerCase() || buur.split('.')[0] === String(y.name).toLowerCase())) { score += 75; why.push(`zelfde switchpoort (${x.switch_name} p${portNo(x.switch_port)}, live)`); }
    }
    if (a.room_code && b.room_code && a.room_code === b.room_code) {
      // één toestel uit Excel zonder netwerkgegevens + het enige live toestel van dat type in hetzelfde lokaal
      const [xl, lv] = isLive(a) ? [b, a] : [a, b];
      if (!isLive(xl) && isLive(lv) && !xl.ip && !xl.mac && !xl.serial && liveInRoom.get(`${lv.type}|${lv.room_code}`) === 1) { score += 45; why.push('zelfde lokaal, enige live toestel daar'); }
      else { score += 15; why.push('zelfde lokaal'); }
    }
    if (score >= 35) out.push({ score: Math.min(100, score), why, a: slim(a), b: slim(b) });
  }
  return out.sort((x, y) => y.score - x.score).slice(0, limit);
}
const slim = (d) => ({ id: d.id, name: d.name, type: d.type, ip: d.ip, live: isLive(d), mac: d.mac, model: d.model, merk: d.merk, locatie: d.locatie, room_code: d.room_code,
  placed: d.x != null, bron: srcOf(d), status: d.status });
// Alle zekere voorstellen in één keer: het live toestel (Aruba/UniFi/Synology) blijft, met zijn naam
function mergeAll(min = 70) {
  const done = new Set(); const merged = [];
  for (const p of suggestions(1000).filter((x) => x.score >= min)) {
    if (done.has(p.a.id) || done.has(p.b.id)) continue;
    const [keep, drop] = p.a.live && !p.b.live ? [p.a, p.b] : p.b.live && !p.a.live ? [p.b, p.a] : p.a.placed || !p.b.placed ? [p.a, p.b] : [p.b, p.a];
    try { merge(keep.id, drop.id, keep.name); merged.push(`${drop.name} → ${keep.name}`); done.add(keep.id); done.add(drop.id); } catch { /* overslaan */ }
  }
  return merged;
}
function dismiss(a, b) { db.prepare('INSERT OR IGNORE INTO dup_dismissed (a, b) VALUES (?,?)').run(Math.min(a, b), Math.max(a, b)); }

// ---------- negeren ----------
const isIgnored = (d) => !!(d?.ignore_until && Date.parse(d.ignore_until.replace(' ', 'T') + (d.ignore_until.endsWith('Z') ? '' : 'Z')) > Date.now());

module.exports = { mergeAll, resolve, merge, remove, deletedList, restore, suggestions, dismiss, isIgnored, nameScore, abbrScore };
