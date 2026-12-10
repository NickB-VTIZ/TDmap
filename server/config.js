// Minimale configuratie: alles behalve de datamap en poort staat in de app zelf (Instellingen).
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// Leest een geheim bestand in de datamap, of maakt het eenmalig aan (rechten 600).
function secretFile(name, bytes) {
  const f = path.join(DATA_DIR, name);
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(bytes).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(f, 'utf8').trim();
}

// Sleutel voor het versleutelen van wachtwoorden/tokens van koppelingen (AES-256-GCM).
// Optioneel MASTER_KEY als omgevingsvariabele, zodat een back-up van de datamap alleen niet volstaat.
const MASTER_KEY = process.env.MASTER_KEY
  ? crypto.createHash('sha256').update(process.env.MASTER_KEY).digest()
  : Buffer.from(secretFile('.master-key', 32), 'hex');

module.exports = {
  DATA_DIR,
  MASTER_KEY,
  PORT: Number(process.env.PORT || 3080),
  VERSION: require('../package.json').version,
};
