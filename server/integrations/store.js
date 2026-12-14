// Opslag van koppelingsinstellingen: gewone velden als JSON, geheimen versleuteld.
const db = require('../db');
const { encrypt, decrypt } = require('../crypto');

function row(id) {
  let r = db.prepare('SELECT * FROM integrations WHERE id = ?').get(id);
  if (!r) {
    db.prepare('INSERT INTO integrations (id) VALUES (?)').run(id);
    r = db.prepare('SELECT * FROM integrations WHERE id = ?').get(id);
  }
  return r;
}

function secretsOf(r) {
  try { return r.secrets ? JSON.parse(decrypt(r.secrets)) : {}; } catch { return {}; }
}

// Volledige config met ontsleutelde geheimen (enkel voor intern gebruik door de koppeling)
function getConfig(id) {
  const r = row(id);
  return { enabled: !!r.enabled, ...JSON.parse(r.config || '{}'), ...secretsOf(r) };
}

// Wat de browser mag zien: geheimen enkel als "ingesteld" of niet
function publicView(def) {
  const r = row(def.id);
  const cfg = JSON.parse(r.config || '{}');
  const sec = secretsOf(r);
  const values = {};
  for (const f of def.fields) values[f.key] = f.type === 'secret' ? { set: !!sec[f.key] } : (cfg[f.key] ?? f.default ?? '');
  return {
    id: def.id, name: def.name, description: def.description, help: def.help, fields: def.fields,
    enabled: !!r.enabled, values, last_run: r.last_run, last_ok: r.last_ok, last_error: r.last_error,
    last_result: r.last_result, canSync: !!def.sync, noSync: !!def.noSync,
  };
}

// Opslaan: leeg geheim = ongewijzigd laten, { clear: true } = wissen
function save(def, input) {
  const r = row(def.id);
  const cfg = JSON.parse(r.config || '{}');
  const sec = secretsOf(r);
  for (const f of def.fields) {
    if (!(f.key in (input.values || {}))) continue;
    const v = input.values[f.key];
    if (f.type === 'secret') {
      if (v && typeof v === 'object' && v.clear) delete sec[f.key];
      else if (typeof v === 'string' && v !== '') sec[f.key] = v;
    } else if (f.type === 'number') cfg[f.key] = v === '' ? null : Number(v);
    else if (f.type === 'bool') cfg[f.key] = !!v;
    else cfg[f.key] = String(v ?? '').trim().slice(0, 4000);
  }
  db.prepare('UPDATE integrations SET enabled = ?, config = ?, secrets = ? WHERE id = ?')
    .run(input.enabled ? 1 : 0, JSON.stringify(cfg), Object.keys(sec).length ? encrypt(JSON.stringify(sec)) : null, def.id);
}

// Geheimen die een koppeling zelf vernieuwt (bv. OAuth-tokens van Aruba)
function updateSecrets(id, patch) {
  const r = row(id);
  const sec = { ...secretsOf(r), ...patch };
  db.prepare('UPDATE integrations SET secrets = ? WHERE id = ?').run(encrypt(JSON.stringify(sec)), id);
}

// Eén gewoon veld bijwerken (bv. het gevonden API-pad)
function saveField(id, key, value) {
  const r = row(id);
  const cfg = JSON.parse(r.config || '{}');
  cfg[key] = value;
  db.prepare('UPDATE integrations SET config = ? WHERE id = ?').run(JSON.stringify(cfg), id);
}

function recordRun(id, ok, result) {
  row(id);
  if (ok) db.prepare(`UPDATE integrations SET last_run = datetime('now'), last_ok = datetime('now'), last_error = NULL, last_result = ? WHERE id = ?`).run(result || null, id);
  else db.prepare(`UPDATE integrations SET last_run = datetime('now'), last_error = ? WHERE id = ?`).run(String(result).slice(0, 500), id);
}

module.exports = { getConfig, publicView, save, updateSecrets, recordRun, saveField };
