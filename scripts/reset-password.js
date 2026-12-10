// Noodtoegang: wachtwoord van een gebruiker resetten of een beheerder aanmaken.
// Gebruik in de container: docker exec -it tdmap npm run reset-password -- <gebruikersnaam>
const readline = require('readline');
const bcrypt = require('bcryptjs');
const db = require('../server/db');
const settings = require('../server/settings');

const name = String(process.argv[2] || '').trim().toLowerCase();
if (!/^[a-z0-9._-]{3,40}$/.test(name)) { console.error('Gebruik: npm run reset-password -- <gebruikersnaam>'); process.exit(1); }
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.stdoutMuted = true;
rl._writeToOutput = function (s) { if (!rl.stdoutMuted) rl.output.write(s); };
process.stdout.write(`Nieuw wachtwoord voor ${name}: `);
rl.question('', (pw) => {
  rl.close(); process.stdout.write('\n');
  const min = settings.get('password_min_length');
  if (pw.length < min) { console.error(`Minstens ${min} tekens.`); process.exit(1); }
  const hash = bcrypt.hashSync(pw, 12);
  const u = db.prepare('SELECT id FROM users WHERE username = ?').get(name);
  if (u) {
    db.prepare('UPDATE users SET hash = ?, disabled = 0 WHERE id = ?').run(hash, u.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
    console.log(`Wachtwoord van ${name} gewijzigd; alle sessies afgemeld.`);
  } else {
    db.prepare(`INSERT INTO users (username, hash, role, can_view_cameras) VALUES (?,?,'admin',1)`).run(name, hash);
    console.log(`Beheerder ${name} aangemaakt.`);
  }
  db.prepare(`INSERT INTO audit (username, action, target, detail) VALUES ('console','password_reset',?, 'via reset-password')`).run(name);
});
