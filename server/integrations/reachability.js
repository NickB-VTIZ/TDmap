// Ingebouwde bereikbaarheidscontrole: TCP-verbinding naar typische poorten per toesteltype.
// Geeft elk toestel met een IP een live status, ook zonder andere koppelingen.
const net = require('net');
const db = require('../db');
const { setStatus } = require('./devices');

const PORTS = { camera: [554, 80, 443], ap: [443, 22], switch: [443, 22, 80], shelly: [80], loxone: [80, 443], modbus: [502, 80], sma: [502, 443, 80], overig: [80, 443, 22] };
// statusbronnen die nauwkeuriger zijn dan een TCP-test: die laten we staan als ze recent zijn
const BETTER = ['synology', 'aruba', 'shelly', 'loxone', 'modbus', 'unifi'];

function tcp(host, port, timeout = 1500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeout, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

async function check(d) {
  const [host, p] = String(d.ip).split(':');
  for (const port of p ? [Number(p)] : PORTS[d.type] || PORTS.overig) if (await tcp(host, port)) return port;
  return null;
}

async function run() {
  const list = db.prepare(`SELECT id, type, ip, source_key, status_source, updated_at FROM devices WHERE ip IS NOT NULL AND ip != ''`).all()
    .filter((d) => /^[\w.-]+(:\d+)?$/.test(d.ip));
  const enabled = new Set(db.prepare('SELECT id FROM integrations WHERE enabled = 1').all().map((r) => r.id));
  let monitored = new Set();
  try { if (require('../settings').get('monitor_enabled')) monitored = new Set(db.prepare(`SELECT device_id FROM sensors WHERE kind = 'ping' AND enabled = 1`).all().map((r) => r.device_id)); } catch { /* tabel bestaat nog niet */ }
  let up = 0;
  for (let i = 0; i < list.length; i += 20) {
    await Promise.all(list.slice(i, i + 20).map(async (d) => {
      if (BETTER.includes(d.status_source) && enabled.has(d.status_source)) return;
      // toestellen uit een koppeling (bv. UniFi op een apart netwerk) krijgen hun status van die koppeling
      if (monitored.has(d.id)) return; // ping-sensor van de monitoring bepaalt de status
      const src = String(d.source_key || '').split(':')[0];
      if (BETTER.includes(src) && enabled.has(src)) return;
      const port = await check(d);
      if (port) up++;
      setStatus(d.id, port ? 'online' : 'offline', 'tcp', port ? `poort ${port} open` : 'geen antwoord');
    }));
  }
  return { checked: list.length, up };
}

module.exports = { run };
