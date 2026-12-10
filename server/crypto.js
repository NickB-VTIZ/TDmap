const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { SECRETS_KEY, DATA_DIR } = require('./config');

// Sleutel van versie 0.2.0 (bestand .master-key), enkel nog om oude geheimen om te zetten
const LEGACY_FILE = path.join(DATA_DIR, '.master-key');
const LEGACY_KEY = fs.existsSync(LEGACY_FILE) ? Buffer.from(fs.readFileSync(LEGACY_FILE, 'utf8').trim(), 'hex') : null;

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', SECRETS_KEY, iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return 'v2:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

function decryptWith(key, blob) {
  const raw = Buffer.from(String(blob).replace(/^v\d:/, ''), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

function decrypt(blob) {
  if (!blob) return null;
  if (String(blob).startsWith('v1:')) {
    if (!LEGACY_KEY) throw new Error('Oude sleutel ontbreekt');
    return decryptWith(LEGACY_KEY, blob);
  }
  return decryptWith(SECRETS_KEY, blob);
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

module.exports = { encrypt, decrypt, sha256, randomToken, LEGACY_FILE, LEGACY_KEY };
