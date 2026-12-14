// Entra ID-toestellen (CSV-export uit het Entra-portaal: Toestellen › Alle toestellen › Downloaden).
// Koppelt de hostnaam van een client (Aruba/UniFi) aan de eigenaar, het model en de compliance.
const db = require('./db');

db.exec(`
CREATE TABLE IF NOT EXISTS entra_devices (
  id TEXT PRIMARY KEY, device_id TEXT, name TEXT NOT NULL, name_lc TEXT NOT NULL, owner TEXT, model TEXT, os TEXT, os_version TEXT,
  trust TEXT, managed INTEGER, compliant INTEGER, enabled INTEGER, mdm TEXT, registered TEXT, last_signin TEXT
);
CREATE INDEX IF NOT EXISTS entra_name ON entra_devices(name_lc);
CREATE INDEX IF NOT EXISTS entra_owner ON entra_devices(owner);
`);

// CSV met aanhalingstekens, komma of puntkomma
function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const first = text.slice(0, text.indexOf('\n'));
  const sep = (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ';' : ',';
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; continue; }
    if (c === '"') q = true;
    else if (c === sep) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some((x) => x !== '')) rows.push(row); row = []; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); if (row.some((x) => x !== '')) rows.push(row); }
  return rows;
}

const bool = (v) => (/^true$/i.test(v) ? 1 : /^false$/i.test(v) ? 0 : null);

function importCsv(buf) {
  const rows = parseCsv(buf.toString('utf8'));
  if (rows.length < 2) throw new Error('Leeg bestand');
  const head = rows[0].map((h) => h.trim());
  const col = (n) => head.findIndex((h) => h.toLowerCase() === n.toLowerCase());
  const need = ['id', 'displayName', 'owner'];
  for (const n of need) if (col(n) < 0) throw new Error(`Kolom "${n}" ontbreekt. Exporteer de toestellen uit Entra (Toestellen › Alle toestellen › Downloaden).`);
  const C = Object.fromEntries(['id', 'deviceId', 'displayName', 'owner', 'model', 'operatingSystem', 'operatingSystemVersion', 'trustType', 'isManaged', 'isCompliant', 'accountEnabled', 'mdm', 'registrationDateTime', 'approximateLastSignInDateTime'].map((n) => [n, col(n)]));
  const v = (r, n) => (C[n] >= 0 ? String(r[C[n]] ?? '').trim() : '');
  const ins = db.prepare(`INSERT OR REPLACE INTO entra_devices (id, device_id, name, name_lc, owner, model, os, os_version, trust, managed, compliant, enabled, mdm, registered, last_signin)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  let n = 0;
  db.transaction(() => {
    db.prepare('DELETE FROM entra_devices').run();
    for (const r of rows.slice(1)) {
      const name = v(r, 'displayName'), id = v(r, 'id');
      if (!name || !id) continue;
      ins.run(id, v(r, 'deviceId') || null, name.slice(0, 200), name.toLowerCase().slice(0, 200), v(r, 'owner').slice(0, 200) || null, v(r, 'model').slice(0, 120) || null,
        v(r, 'operatingSystem') || null, v(r, 'operatingSystemVersion') || null, v(r, 'trustType') || null, bool(v(r, 'isManaged')), bool(v(r, 'isCompliant')),
        bool(v(r, 'accountEnabled')), v(r, 'mdm') || null, v(r, 'registrationDateTime') || null, v(r, 'approximateLastSignInDateTime') || null);
      n++;
    }
    db.prepare(`INSERT INTO settings (key, value) VALUES ('entra_import', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(JSON.stringify({ at: new Date().toISOString(), count: n, owners: db.prepare('SELECT COUNT(DISTINCT owner) c FROM entra_devices WHERE owner IS NOT NULL').get().c }));
  })();
  cache.clear();
  return status();
}

function status() {
  const r = db.prepare(`SELECT value FROM settings WHERE key = 'entra_import'`).get();
  const s = r ? JSON.parse(r.value) : null;
  return s ? { ...s, age_days: Math.floor((Date.now() - Date.parse(s.at)) / 86400e3) } : null;
}

// Hostnaam → Entra-toestel (bij dubbele namen: ingeschakeld en meest recent aangemeld)
const cache = new Map();
const byName = db.prepare(`SELECT * FROM entra_devices WHERE name_lc = ? ORDER BY enabled DESC, last_signin DESC LIMIT 1`);
function lookup(hostname) {
  if (!hostname) return null;
  const k = String(hostname).trim().toLowerCase().split('.')[0];
  if (!k) return null;
  if (cache.has(k)) return cache.get(k);
  const r = byName.get(k) || null;
  const out = r ? { owner: r.owner, toestel: r.name, model: r.model, os: [r.os, r.os_version].filter(Boolean).join(' '), compliant: r.compliant, managed: r.managed, mdm: r.mdm, laatst: r.last_signin } : null;
  if (cache.size > 20000) cache.clear();
  cache.set(k, out);
  return out;
}

// Zoeken op persoon of toestelnaam
function search(q, limit = 15) {
  const like = `%${String(q).toLowerCase().replace(/[%_]/g, '')}%`;
  return db.prepare(`SELECT name, owner, model, os, compliant, last_signin FROM entra_devices WHERE (lower(owner) LIKE ? OR name_lc LIKE ?) AND COALESCE(enabled, 1) = 1
    ORDER BY (lower(owner) LIKE ?) DESC, last_signin DESC LIMIT ?`).all(like, like, like, limit);
}

module.exports = { importCsv, status, lookup, search, parseCsv };
