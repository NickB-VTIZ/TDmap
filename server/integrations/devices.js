// Hulpfuncties om toestellen bij te werken vanuit koppelingen.
const db = require('../db');

const norm = (s) => String(s ?? '').toLowerCase().replace(/[\s.\-_/]/g, '');

function setStatus(id, status, source, detail = null, metrics = undefined) {
  const sets = ['status = @status', 'status_source = @source', 'status_detail = @detail'];
  if (status === 'online') sets.push(`last_seen = datetime('now')`);
  if (metrics !== undefined) sets.push('metrics = @metrics');
  db.prepare(`UPDATE devices SET ${sets.join(', ')} WHERE id = @id`)
    .run({ id, status, source, detail, metrics: metrics === undefined ? undefined : JSON.stringify(metrics) });
}

// Zoekt een bestaand toestel (op bronsleutel, serienummer, MAC of naam) of maakt er een aan.
function upsert({ source_key, type, name, ip, mac, serial, model, merk, extra }) {
  // verwijderd door een beheerder → niet opnieuw aanmaken; samengevoegd → het behouden toestel bijwerken
  const res = require('../dedupe').resolve(source_key);
  if (res?.deleted) return { id: null, created: false, skipped: true };
  let d = res?.id ? db.prepare('SELECT * FROM devices WHERE id = ?').get(res.id) : db.prepare('SELECT * FROM devices WHERE source_key = ?').get(source_key);
  if (!d && serial) d = db.prepare('SELECT * FROM devices WHERE serial = ?').get(serial);
  if (!d && mac) d = db.prepare('SELECT * FROM devices WHERE lower(mac) = lower(?)').get(mac);
  if (!d && name) d = db.prepare('SELECT * FROM devices WHERE type = ?').all(type).find((x) => norm(x.name) === norm(name));
  if (!d && ip) d = db.prepare('SELECT * FROM devices WHERE type = ? AND ip = ?').get(type, ip);
  if (d) {
    const ex = { ...(d.extra ? JSON.parse(d.extra) : {}), ...(extra || {}) };
    db.prepare(`UPDATE devices SET ip = COALESCE(@ip, ip), mac = COALESCE(@mac, mac), serial = COALESCE(@serial, serial),
      model = COALESCE(@model, model), merk = COALESCE(@merk, merk), extra = @extra, updated_at = datetime('now') WHERE id = @id`)
      .run({ id: d.id, ip: ip || null, mac: mac || null, serial: serial || null, model: model || null, merk: merk || null, extra: JSON.stringify(ex) });
    return { id: d.id, created: false };
  }
  const info = db.prepare(`INSERT INTO devices (source_key, type, name, ip, mac, serial, model, merk, extra)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(source_key, type, name, ip || null, mac || null, serial || null, model || null, merk || null, JSON.stringify(extra || {}));
  return { id: info.lastInsertRowid, created: true };
}

module.exports = { setStatus, upsert, norm };
