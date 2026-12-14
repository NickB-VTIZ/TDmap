// Database: SQLite in één bestand, volledig versleuteld met SQLCipher (AES-256).
// Er is geen netwerkverbinding naar de database; zonder MASTER_PASSWORD is het bestand onleesbaar.
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3-multiple-ciphers');
const { DATA_DIR, DB_KEY, VERSION } = require('./config');

const FILE = path.join(DATA_DIR, 'tdmap.db');
const HEX = DB_KEY.toString('hex');

function isPlaintext(f) {
  if (!fs.existsSync(f) || fs.statSync(f).size < 16) return false;
  const fd = fs.openSync(f, 'r'); const b = Buffer.alloc(16); fs.readSync(fd, b, 0, 16, 0); fs.closeSync(fd);
  return b.toString('latin1').startsWith('SQLite format 3');
}

// Onversleutelde database van een vorige versie: eenmalig versleutelen
if (isPlaintext(FILE)) {
  const plain = new Database(FILE);
  plain.pragma('journal_mode = DELETE');
  plain.pragma("cipher = 'sqlcipher'");
  plain.pragma(`hexrekey = '${HEX}'`);
  plain.close();
  console.log('Bestaande database is nu versleuteld.');
}

// Versiewissel (app dashboard): eerst een kopie van de (versleutelde) database maken, max. 5 bewaren
(function backupOnVersionChange() {
  const mark = path.join(DATA_DIR, '.version');
  const prev = fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').trim() : null;
  if (prev === VERSION || !fs.existsSync(FILE)) { if (!prev) fs.writeFileSync(mark, VERSION); return; }
  try {
    const dir = path.join(DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const base = path.join(dir, `tdmap-v${prev || 'onbekend'}-${stamp}.db`);
    fs.copyFileSync(FILE, base);
    for (const ext of ['-wal', '-shm']) if (fs.existsSync(FILE + ext)) fs.copyFileSync(FILE + ext, base + ext);
    const old = fs.readdirSync(dir).filter((f) => /^tdmap-v.*\.db$/.test(f)).sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs);
    for (const f of old.slice(5)) for (const ext of ['', '-wal', '-shm']) fs.rmSync(path.join(dir, f + ext), { force: true });
    console.log(`Versie ${prev} → ${VERSION}: kopie van de database in data/backups/`);
  } catch (e) { console.warn('Back-up bij versiewissel mislukt:', e.message); }
  fs.writeFileSync(mark, VERSION);
})();

const db = new Database(FILE);
db.pragma("cipher = 'sqlcipher'");
db.pragma(`hexkey = '${HEX}'`);
try { db.prepare('SELECT COUNT(*) FROM sqlite_master').get(); }
catch {
  console.error('\nTDmap kan de database niet openen: MASTER_PASSWORD klopt niet met deze database.\n');
  process.exit(1);
}
db.pragma('journal_mode = WAL');
db.pragma('secure_delete = ON');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','viewer')),
  can_view_cameras INTEGER DEFAULT 0,
  disabled INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  last_login TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  ip TEXT, user_agent TEXT
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  enabled INTEGER DEFAULT 0,
  config TEXT DEFAULT '{}',      -- gewone velden (JSON)
  secrets TEXT,                  -- versleutelde JSON met wachtwoorden/tokens
  last_run TEXT, last_ok TEXT, last_error TEXT, last_result TEXT
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY,
  ts TEXT DEFAULT (datetime('now')),
  username TEXT, action TEXT NOT NULL, target TEXT, detail TEXT, ip TEXT
);
CREATE TABLE IF NOT EXISTS floors (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  image TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  sort INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY,
  floor_id TEXT NOT NULL REFERENCES floors(id) ON DELETE CASCADE,
  code TEXT NOT NULL, naam TEXT, opp TEXT, gebouw TEXT,
  x REAL NOT NULL, y REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY,
  source_key TEXT UNIQUE,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  merk TEXT, model TEXT, ip TEXT, mac TEXT, serial TEXT,
  gebouw TEXT, locatie TEXT, functie TEXT, protocol TEXT,
  switch_name TEXT, switch_port TEXT,
  floor_id TEXT REFERENCES floors(id),
  x REAL, y REAL, room_code TEXT,
  auto_placed INTEGER DEFAULT 0,
  notes TEXT,
  extra TEXT,
  status TEXT DEFAULT 'unknown',   -- online | offline | warning | unknown
  status_source TEXT, status_detail TEXT, last_seen TEXT,
  metrics TEXT,                    -- JSON met live waarden
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_devices_floor ON devices(floor_id);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit(ts);
`);

function seedFloors() {
  const floors = require('./floors.json');
  const insFloor = db.prepare('INSERT INTO floors (id, name, image, width, height, sort) VALUES (?,?,?,?,?,?)');
  const insRoom = db.prepare('INSERT INTO rooms (floor_id, code, naam, opp, gebouw, x, y) VALUES (?,?,?,?,?,?,?)');
  for (const f of floors) {
    if (db.prepare('SELECT 1 FROM floors WHERE id = ?').get(f.id)) continue;
    const plan = require('./' + f.rooms);
    db.transaction(() => {
      insFloor.run(f.id, f.name, f.image, plan.width, plan.height, f.sort);
      for (const r of plan.rooms) insRoom.run(f.id, r.code, r.naam, r.opp, r.gebouw, r.x, r.y);
    })();
    console.log(`Verdieping "${f.name}" toegevoegd (${plan.rooms.length} lokalen).`);
  }
}
seedFloors();

// Migraties
const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
if (!cols('users').includes('is_system')) db.exec('ALTER TABLE users ADD COLUMN is_system INTEGER DEFAULT 0');
if (!cols('devices').includes('rack')) db.exec('ALTER TABLE devices ADD COLUMN rack TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS patchpanels (
  id INTEGER PRIMARY KEY, rack TEXT NOT NULL, name TEXT NOT NULL, sort INTEGER DEFAULT 0, ports TEXT NOT NULL
)`);
if (!cols('patchpanels').includes('manual')) db.exec('ALTER TABLE patchpanels ADD COLUMN manual INTEGER DEFAULT 0');
db.exec(`CREATE TABLE IF NOT EXISTS racks (
  name TEXT PRIMARY KEY, room_code TEXT, units INTEGER DEFAULT 42, note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
)`);
for (const [c, t] of [['floor_id', 'TEXT'], ['x', 'REAL'], ['y', 'REAL']]) if (!cols('racks').includes(c)) db.exec(`ALTER TABLE racks ADD COLUMN ${c} ${t}`);

// Geheimen van koppelingen uit versie 0.2.0 omzetten naar de sleutel uit het masterwachtwoord
{
  const { encrypt, decrypt, LEGACY_FILE, LEGACY_KEY } = require('./crypto');
  const old = db.prepare(`SELECT id, secrets FROM integrations WHERE secrets LIKE 'v1:%'`).all();
  for (const r of old) {
    try { db.prepare('UPDATE integrations SET secrets = ? WHERE id = ?').run(encrypt(decrypt(r.secrets)), r.id); }
    catch { db.prepare('UPDATE integrations SET secrets = NULL WHERE id = ?').run(r.id); console.warn(`Geheimen van ${r.id} konden niet omgezet worden; vul ze opnieuw in.`); }
  }
  if (LEGACY_KEY) { fs.unlinkSync(LEGACY_FILE); console.log('Oude sleutel (.master-key) verwijderd.'); }
}

module.exports = db;
