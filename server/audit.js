const db = require('./db');
const settings = require('./settings');

const ins = db.prepare('INSERT INTO audit (username, action, target, detail, ip) VALUES (?,?,?,?,?)');

function log(req, action, target = null, detail = null) {
  try {
    ins.run(req?.user?.username || null, action, target, detail ? String(detail).slice(0, 500) : null, req?.ip || null);
  } catch (e) { console.error('audit', e.message); }
}

function prune() {
  db.prepare(`DELETE FROM audit WHERE ts < datetime('now', ?)`).run(`-${settings.get('audit_retention_days')} days`);
}

module.exports = { log, prune };
