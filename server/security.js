// Beveiliging: headers, CSRF-bescherming, sessies, rechten, rate limiting.
const fs = require('fs');
const path = require('path');
const db = require('./db');
const settings = require('./settings');
const { sha256, randomToken } = require('./crypto');

const { DATA_DIR } = require('./config');

const COOKIE = 'tdmap_sid';

// --- security headers (zonder extra afhankelijkheden) ---
function headers(req, res, next) {
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "connect-src 'self'", "font-src 'self'",
    "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
}

// --- CSRF: elke wijzigende API-call moet de eigen header dragen en van dezelfde origin komen ---
function csrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || !req.path.startsWith('/api/')) return next();
  if (req.get('X-TDmap') !== '1') return res.status(403).json({ error: 'Ongeldige aanvraag' });
  const origin = req.get('Origin');
  if (origin) {
    const host = req.get('X-Forwarded-Host') || req.get('Host');
    try { if (new URL(origin).host !== host) return res.status(403).json({ error: 'Ongeldige origin' }); }
    catch { return res.status(403).json({ error: 'Ongeldige origin' }); }
  }
  next();
}

// --- rate limiting (in geheugen) ---
const buckets = new Map();
function hit(key, windowMs) {
  const now = Date.now();
  const arr = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  buckets.set(key, arr);
  return arr.length;
}
function count(key, windowMs) {
  const now = Date.now();
  return (buckets.get(key) || []).filter((t) => now - t < windowMs).length;
}
function clear(key) { buckets.delete(key); }
setInterval(() => { const now = Date.now(); for (const [k, a] of buckets) if (!a.some((t) => now - t < 3600e3)) buckets.delete(k); }, 600e3).unref();

// --- sessies (ondoorzichtig token, enkel de hash staat in de database) ---
function createSession(req, res, user) {
  const token = randomToken(32);
  const hours = settings.get('session_hours');
  db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at, ip, user_agent) VALUES (?,?,datetime('now', ?),?,?)`)
    .run(sha256(token), user.id, `+${hours} hours`, req.ip, String(req.get('User-Agent') || '').slice(0, 200));
  db.prepare(`UPDATE users SET last_login = datetime('now') WHERE id = ?`).run(user.id);
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/', maxAge: hours * 3600e3 });
}

function destroySession(req, res) {
  const t = req.cookies?.[COOKIE];
  if (t) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(t));
  res.clearCookie(COOKIE, { path: '/' });
}

function loadUser(req, res, next) {
  const t = req.cookies?.[COOKIE];
  if (t) {
    const row = db.prepare(`SELECT u.id, u.username, u.role, u.can_view_cameras, u.disabled, u.is_system FROM sessions s
      JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > datetime('now')`).get(sha256(t));
    if (row && !row.disabled) req.user = { ...row, can_view_cameras: !!row.can_view_cameras || row.role === 'admin' };
  }
  next();
}

const requireUser = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Niet aangemeld' }));
const requireAdmin = (req, res, next) => (req.user?.role === 'admin' ? next() : res.status(403).json({ error: 'Enkel voor beheerders' }));
const requireCameras = (req, res, next) => (req.user?.can_view_cameras ? next() : res.status(403).json({ error: 'Geen toegang tot camerabeelden' }));

function pruneSessions() { db.prepare(`DELETE FROM sessions WHERE expires_at <= datetime('now')`).run(); }

// --- eerste installatie: kan enkel met het masterwachtwoord ---
function needsSetup() { return db.prepare('SELECT COUNT(*) n FROM users WHERE is_system = 0').get().n === 0; }
// oude installatiecode van versie 0.2.0 opruimen
const OLD_SETUP = path.join(DATA_DIR, 'setup-code.txt');
if (fs.existsSync(OLD_SETUP)) fs.unlinkSync(OLD_SETUP);

// Systeemgebruiker voor noodtoegang met het masterwachtwoord (kan niet gewoon aanmelden)
function masterUser() {
  let u = db.prepare('SELECT * FROM users WHERE is_system = 1').get();
  if (!u) {
    db.prepare(`INSERT INTO users (username, hash, role, can_view_cameras, is_system) VALUES ('noodtoegang', '!', 'admin', 1, 1)`).run();
    u = db.prepare('SELECT * FROM users WHERE is_system = 1').get();
  }
  return u;
}

function checkPassword(pw) {
  const min = settings.get('password_min_length');
  if (typeof pw !== 'string' || pw.length < min) return `Wachtwoord moet minstens ${min} tekens lang zijn`;
  if (pw.length > 200) return 'Wachtwoord is te lang';
  return null;
}

module.exports = {
  headers, csrf, hit, count, clear, createSession, destroySession, loadUser,
  requireUser, requireAdmin, requireCameras, pruneSessions, needsSetup, masterUser, checkPassword,
};
