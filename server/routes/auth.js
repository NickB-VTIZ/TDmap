const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const sec = require('../security');
const settings = require('../settings');
const audit = require('../audit');
const { checkMaster } = require('../config');

const r = express.Router();
const WINDOW = 15 * 60e3;
// vaste hash zodat een onbestaande gebruiker even lang duurt als een fout wachtwoord
const DUMMY = bcrypt.hashSync('tdmap-dummy-wachtwoord', 12);

const me = (u) => ({ username: u.username, role: u.role, can_view_cameras: u.can_view_cameras });

r.get('/setup', (req, res) => res.json({ needsSetup: sec.needsSetup(), appName: settings.get('app_name') }));

r.post('/setup', async (req, res) => {
  if (!sec.needsSetup()) return res.status(409).json({ error: 'De app is al ingesteld' });
  if (sec.hit(`setup:${req.ip}`, WINDOW) > 5) return res.status(429).json({ error: 'Te veel pogingen' });
  const { master, username, password } = req.body || {};
  if (!(await checkMaster(master))) { audit.log(req, 'setup_failed', null, 'fout masterwachtwoord'); return res.status(403).json({ error: 'Masterwachtwoord klopt niet' }); }
  if (!sec.needsSetup()) return res.status(409).json({ error: 'De app is al ingesteld' });
  const u = String(username || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(u)) return res.status(400).json({ error: 'Gebruikersnaam: 3-40 tekens (a-z, 0-9, . _ -)' });
  const pwErr = sec.checkPassword(password);
  if (pwErr) return res.status(400).json({ error: pwErr });
  const info = db.prepare(`INSERT INTO users (username, hash, role, can_view_cameras) VALUES (?,?, 'admin', 1)`).run(u, bcrypt.hashSync(password, 12));
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  req.user = user;
  audit.log(req, 'setup', u, 'eerste beheerder aangemaakt');
  sec.createSession(req, res, user);
  res.json(me({ ...user, can_view_cameras: true }));
});

r.post('/login', (req, res) => {
  const { username, password } = req.body || {};
  const u = String(username || '').trim().toLowerCase().slice(0, 60);
  const max = settings.get('login_max_attempts');
  if (sec.count(`login:${req.ip}:${u}`, WINDOW) >= max || sec.count(`loginip:${req.ip}`, WINDOW) >= max * 4) {
    audit.log(req, 'login_blocked', u);
    return res.status(429).json({ error: 'Te veel mislukte pogingen. Probeer over 15 minuten opnieuw.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE username = ? AND is_system = 0').get(u);
  const ok = bcrypt.compareSync(String(password || ''), user ? user.hash : DUMMY);
  if (!user || !ok || user.disabled) {
    sec.hit(`login:${req.ip}:${u}`, WINDOW); sec.hit(`loginip:${req.ip}`, WINDOW);
    audit.log(req, 'login_failed', u);
    return res.status(401).json({ error: 'Onjuiste gebruikersnaam of wachtwoord' });
  }
  sec.clear(`login:${req.ip}:${u}`);
  req.user = user;
  sec.createSession(req, res, user);
  audit.log(req, 'login', u);
  res.json(me({ ...user, can_view_cameras: !!user.can_view_cameras || user.role === 'admin' }));
});

// Noodtoegang: aanmelden als beheerder met het masterwachtwoord. Streng beperkt en altijd gelogd.
r.post('/login/master', async (req, res) => {
  if (sec.count(`master:${req.ip}`, WINDOW) >= 5 || sec.count('master:all', 3600e3) >= 20) {
    audit.log(req, 'master_login_blocked');
    return res.status(429).json({ error: 'Te veel pogingen. Probeer later opnieuw.' });
  }
  if (!(await checkMaster(req.body?.password))) {
    sec.hit(`master:${req.ip}`, WINDOW); sec.hit('master:all', 3600e3);
    audit.log(req, 'master_login_failed');
    return res.status(401).json({ error: 'Masterwachtwoord klopt niet' });
  }
  const user = sec.masterUser();
  req.user = user;
  sec.createSession(req, res, user);
  audit.log(req, 'master_login', 'noodtoegang', 'aangemeld met masterwachtwoord');
  console.warn(`[TDmap] Noodtoegang met masterwachtwoord gebruikt vanaf ${req.ip}`);
  res.json(me({ ...user, can_view_cameras: true }));
});

r.post('/logout', (req, res) => { sec.destroySession(req, res); res.json({ ok: true }); });

r.get('/me', sec.requireUser, (req, res) => res.json({ ...me(req.user), is_system: !!req.user.is_system, appName: settings.get('app_name') }));

r.post('/me/password', sec.requireUser, (req, res) => {
  const { current, password } = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (user.is_system) return res.status(400).json({ error: 'De noodtoegang heeft geen eigen wachtwoord; wijzig MASTER_PASSWORD in .env' });
  if (!bcrypt.compareSync(String(current || ''), user.hash)) return res.status(400).json({ error: 'Huidig wachtwoord klopt niet' });
  const pwErr = sec.checkPassword(password);
  if (pwErr) return res.status(400).json({ error: pwErr });
  db.prepare('UPDATE users SET hash = ? WHERE id = ?').run(bcrypt.hashSync(password, 12), user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id); // overal afmelden
  sec.createSession(req, res, user);
  audit.log(req, 'password_changed', user.username);
  res.json({ ok: true });
});

// ---------- gebruikersbeheer (admin) ----------
const users = express.Router();
users.use(sec.requireUser, sec.requireAdmin);
users.get('/', (req, res) => {
  res.json(db.prepare(`SELECT id, username, role, can_view_cameras, disabled, created_at, last_login,
    (SELECT COUNT(*) FROM sessions s WHERE s.user_id = users.id AND s.expires_at > datetime('now')) AS sessions
    FROM users WHERE is_system = 0 ORDER BY username`).all());
});
users.post('/', (req, res) => {
  const { username, password, role = 'viewer', can_view_cameras = false } = req.body || {};
  const u = String(username || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(u)) return res.status(400).json({ error: 'Gebruikersnaam: 3-40 tekens (a-z, 0-9, . _ -)' });
  if (!['admin', 'viewer'].includes(role)) return res.status(400).json({ error: 'Ongeldige rol' });
  const pwErr = sec.checkPassword(password);
  if (pwErr) return res.status(400).json({ error: pwErr });
  try {
    db.prepare('INSERT INTO users (username, hash, role, can_view_cameras) VALUES (?,?,?,?)').run(u, bcrypt.hashSync(password, 12), role, can_view_cameras ? 1 : 0);
  } catch { return res.status(409).json({ error: 'Gebruikersnaam bestaat al' }); }
  audit.log(req, 'user_created', u, `rol ${role}${can_view_cameras ? ', camerabeelden' : ''}`);
  res.json({ ok: true });
});
users.patch('/:id', (req, res) => {
  const id = Number(req.params.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND is_system = 0').get(id);
  if (!user) return res.status(404).json({ error: 'Niet gevonden' });
  const b = req.body || {};
  const admins = db.prepare(`SELECT COUNT(*) n FROM users WHERE role='admin' AND disabled=0 AND is_system=0`).get().n;
  const losesAdmin = user.role === 'admin' && !user.disabled && ((b.role && b.role !== 'admin') || b.disabled);
  if (losesAdmin && admins <= 1) return res.status(400).json({ error: 'Er moet minstens één actieve beheerder blijven' });
  if (b.role && !['admin', 'viewer'].includes(b.role)) return res.status(400).json({ error: 'Ongeldige rol' });
  if ('password' in b) {
    const pwErr = sec.checkPassword(b.password);
    if (pwErr) return res.status(400).json({ error: pwErr });
    db.prepare('UPDATE users SET hash = ? WHERE id = ?').run(bcrypt.hashSync(b.password, 12), id);
  }
  if (b.role) db.prepare('UPDATE users SET role = ? WHERE id = ?').run(b.role, id);
  if ('can_view_cameras' in b) db.prepare('UPDATE users SET can_view_cameras = ? WHERE id = ?').run(b.can_view_cameras ? 1 : 0, id);
  if ('disabled' in b) db.prepare('UPDATE users SET disabled = ? WHERE id = ?').run(b.disabled ? 1 : 0, id);
  if (b.password || b.disabled || b.role || b.logout) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  audit.log(req, 'user_changed', user.username, Object.keys(b).filter((k) => k !== 'password').concat('password' in b ? ['wachtwoord'] : []).join(', '));
  res.json({ ok: true });
});
users.delete('/:id', (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: 'Je kunt jezelf niet verwijderen' });
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND is_system = 0').get(id);
  if (!user) return res.status(404).json({ error: 'Niet gevonden' });
  if (user.role === 'admin' && db.prepare(`SELECT COUNT(*) n FROM users WHERE role='admin' AND disabled=0 AND is_system=0`).get().n <= 1)
    return res.status(400).json({ error: 'Er moet minstens één actieve beheerder blijven' });
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  audit.log(req, 'user_deleted', user.username);
  res.json({ ok: true });
});

module.exports = { auth: r, users };
