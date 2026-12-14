// Algemene instellingen, beheerd in de app (tabel settings).
const db = require('./db');

const SCHEMA = {
  app_name: { label: 'Naam van de app', type: 'text', default: 'TDmap' },
  session_hours: { label: 'Sessieduur (uren)', type: 'number', default: 12, min: 1, max: 168 },
  status_interval_sec: { label: 'Bereikbaarheidscontrole elke (seconden, 0 = uit)', type: 'number', default: 120, min: 0, max: 3600 },
  login_max_attempts: { label: 'Max. mislukte aanmeldingen per 15 min', type: 'number', default: 8, min: 3, max: 50 },
  password_min_length: { label: 'Minimale wachtwoordlengte', type: 'number', default: 12, min: 8, max: 64 },
  vlan_rollen: { label: 'VLAN-kleuren (bv. 10=ap, 20=camera, 30=gebouw, 1=uplink). Leeg = automatisch', type: 'text', default: '' },
  monitor_enabled: { label: 'Monitoring aan (1 = aan, 0 = uit)', type: 'number', default: 1, min: 0, max: 1 },
  monitor_types: { label: 'Monitoring automatisch voor types (bv. shelly, loxone, modbus, sma, switch, camera, ap)', type: 'text', default: 'shelly, loxone, modbus, sma, switch' },
  monitor_interval_sec: { label: 'Monitoring: meten elke (seconden)', type: 'number', default: 60, min: 20, max: 3600 },
  monitor_pings: { label: 'Monitoring: pings per meting (SmokePing)', type: 'number', default: 10, min: 3, max: 20 },
  monitor_warn_ms: { label: 'Waarschuwing vanaf mediaan (ms)', type: 'number', default: 100, min: 1, max: 10000 },
  monitor_warn_loss: { label: 'Waarschuwing vanaf pakketverlies (%)', type: 'number', default: 10, min: 1, max: 100 },
  monitor_down_after: { label: 'Niet bereikbaar na x mislukte metingen', type: 'number', default: 3, min: 1, max: 20 },
  monitor_raw_days: { label: 'Gedetailleerde metingen bewaren (dagen)', type: 'number', default: 3, min: 1, max: 31 },
  audit_retention_days: { label: 'Audit log bewaren (dagen)', type: 'number', default: 365, min: 30, max: 3650 },
};

function get(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  const def = SCHEMA[key]?.default;
  if (!row) return def;
  return SCHEMA[key]?.type === 'number' ? Number(row.value) : row.value;
}

function all() {
  return Object.fromEntries(Object.keys(SCHEMA).map((k) => [k, get(k)]));
}

function update(input) {
  const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const changed = [];
  for (const [k, v] of Object.entries(input || {})) {
    const s = SCHEMA[k];
    if (!s) continue;
    let val = v;
    if (s.type === 'number') {
      val = Number(v);
      if (!Number.isFinite(val) || val < s.min || val > s.max) throw new Error(`${s.label}: waarde tussen ${s.min} en ${s.max}`);
    } else val = String(v).slice(0, 200);
    up.run(k, String(val));
    changed.push(k);
  }
  return changed;
}

module.exports = { SCHEMA, get, all, update };
