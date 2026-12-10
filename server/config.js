// Configuratie. Enkel MASTER_PASSWORD is verplicht (in .env); al de rest staat in Instellingen in de app.
//
// Uit het masterwachtwoord worden met scrypt twee sleutels afgeleid:
//  - DB_KEY:      versleutelt het volledige databasebestand (SQLCipher, AES-256)
//  - SECRETS_KEY: versleutelt daarbovenop de wachtwoorden/tokens van koppelingen (AES-256-GCM)
// Het masterwachtwoord geeft ook noodtoegang als beheerder (wordt gelogd).
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const MASTER = process.env.MASTER_PASSWORD || '';
if (MASTER.length < 16) {
  console.error('\nTDmap start niet: zet MASTER_PASSWORD (minstens 16 tekens) in .env.');
  console.error('Tip: openssl rand -base64 24\n');
  process.exit(1);
}

// Salt is niet geheim, maar uniek per installatie
const saltFile = path.join(DATA_DIR, '.salt');
if (!fs.existsSync(saltFile)) fs.writeFileSync(saltFile, crypto.randomBytes(16).toString('hex'), { mode: 0o600 });
const SALT = Buffer.from(fs.readFileSync(saltFile, 'utf8').trim(), 'hex');

// scrypt N=2^17: ~0,3 s per poging, maakt offline raden van het masterwachtwoord traag
const root = crypto.scryptSync(MASTER, SALT, 64, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
const derive = (label) => Buffer.from(crypto.hkdfSync('sha256', root, SALT, label, 32));

module.exports = {
  DATA_DIR,
  PORT: Number(process.env.PORT || 3080),
  VERSION: require('../package.json').version,
  DB_KEY: derive('tdmap-db'),
  SECRETS_KEY: derive('tdmap-secrets'),
  MASTER_CHECK: derive('tdmap-master-login'), // om het masterwachtwoord bij noodlogin te vergelijken
  // Vergelijkt een ingegeven wachtwoord met het masterwachtwoord (asynchroon, tijdsconstant)
  checkMaster: (pw) => new Promise((resolve) => {
    crypto.scrypt(String(pw || '').slice(0, 512), SALT, 64, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }, (err, r) => {
      if (err) return resolve(false);
      const k = Buffer.from(crypto.hkdfSync('sha256', r, SALT, 'tdmap-master-login', 32));
      resolve(crypto.timingSafeEqual(k, module.exports.MASTER_CHECK));
    });
  }),
};
