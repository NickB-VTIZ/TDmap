// Modbus TCP: Siemens Logo!, Socomec Countis, Schneider PM5000, SMA-omvormers.
// Per toestel stel je in het detailpaneel een registerlijst in (of kies een sjabloon).
const ModbusRTU = require('modbus-serial');
const db = require('../db');
const { setStatus } = require('./devices');

// Sjablonen: controleer altijd de registertabel van jouw model/firmware.
const PRESETS = {
  sma: { label: 'SMA Sunny Tripower/Boy (unit 3)', registers: [
    { name: 'AC-vermogen', address: 30775, type: 'holding', datatype: 'int32', unit: 'W', unitId: 3 },
    { name: 'Totale opbrengst', address: 30529, type: 'holding', datatype: 'uint32', unit: 'Wh', unitId: 3 },
    { name: 'Dagopbrengst', address: 30535, type: 'holding', datatype: 'uint32', unit: 'Wh', unitId: 3 },
  ] },
  pm5000: { label: 'Schneider PM5000 (controleren)', registers: [
    { name: 'Actief vermogen totaal', address: 3059, type: 'holding', datatype: 'float32', unit: 'kW' },
    { name: 'Spanning L1-N', address: 3027, type: 'holding', datatype: 'float32', unit: 'V' },
    { name: 'Stroom gemiddeld', address: 3009, type: 'holding', datatype: 'float32', unit: 'A' },
  ] },
  logo: { label: 'Siemens Logo! (voorbeeld VM-adressen)', registers: [
    { name: 'VW0 (voorbeeld)', address: 0, type: 'holding', datatype: 'uint16', unit: '' },
  ] },
  countis: { label: 'Socomec Countis E48 (vul registers in)', registers: [
    { name: 'Vermogen (zie handleiding)', address: 0, type: 'holding', datatype: 'int32', unit: 'W' },
  ] },
};

const def = {
  id: 'modbus',
  name: 'Modbus TCP (Logo!, meters, SMA)',
  description: 'Leest de ingestelde registers van Modbus- en SMA-toestellen.',
  help: 'Stel per toestel de registers in via het detailpaneel (Bewerken > Modbus-registers). Zonder registerlijst wordt enkel gecontroleerd of poort 502 antwoordt.',
  fields: [
    { key: 'port', label: 'Standaardpoort', type: 'number', default: 502 },
    { key: 'timeout_ms', label: 'Time-out (ms)', type: 'number', default: 3000 },
    { key: 'interval_min', label: 'Uitlezen elke (min.)', type: 'number', default: 1 },
  ],
  presets: PRESETS,
};

function decode(buf, datatype, swap) {
  const b = swap && buf.length >= 4 ? Buffer.concat([buf.subarray(2, 4), buf.subarray(0, 2)]) : buf;
  switch (datatype) {
    case 'int16': return b.readInt16BE(0);
    case 'uint32': return b.readUInt32BE(0);
    case 'int32': return b.readInt32BE(0);
    case 'float32': return b.readFloatBE(0);
    default: return b.readUInt16BE(0);
  }
}

async function readDevice(d, cfg) {
  const ex = d.extra ? JSON.parse(d.extra) : {};
  const regs = Array.isArray(ex.modbus) ? ex.modbus : [];
  let [host, port] = String(d.ip).split(':');
  port = Number(port || ex.modbus_port || cfg.port || 502);
  const client = new ModbusRTU();
  client.setTimeout(Number(cfg.timeout_ms || 3000));
  await client.connectTCP(host, { port });
  try {
    const out = {};
    for (const r of regs.slice(0, 30)) {
      client.setID(Number(r.unitId ?? ex.modbus_unit ?? 1));
      const count = ['uint32', 'int32', 'float32'].includes(r.datatype) ? 2 : 1;
      const fn = r.type === 'input' ? 'readInputRegisters' : 'readHoldingRegisters';
      try {
        const res = await client[fn](Number(r.address), count);
        let v = decode(res.buffer, r.datatype, r.swap) * (r.scale ?? 1);
        v = Math.round(v * 1000) / 1000;
        out[`${r.name}${r.unit ? ` (${r.unit})` : ''}`] = v;
      } catch (e) { out[r.name] = `fout: ${e.message}`; }
    }
    return out;
  } finally { client.close(() => {}); }
}

const targets = () => db.prepare(`SELECT * FROM devices WHERE type IN ('modbus','sma') AND ip IS NOT NULL AND ip != ''`).all();

def.test = async (cfg) => {
  const list = targets();
  if (!list.length) return 'Geen Modbus-toestellen met IP-adres.';
  const d = list[0];
  await readDevice({ ...d, extra: '{}' }, cfg);
  return `Poort ${cfg.port || 502} van ${d.name} antwoordt. ${list.length} toestellen worden uitgelezen.`;
};

def.sync = async (cfg) => {
  let ok = 0, fail = 0;
  for (const d of targets()) {
    try {
      const m = await readDevice(d, cfg);
      setStatus(d.id, Object.values(m).some((v) => String(v).startsWith('fout')) ? 'warning' : 'online', 'modbus', null, m);
      ok++;
    } catch (e) { setStatus(d.id, 'offline', 'modbus', e.message); fail++; }
  }
  return `${ok} bereikbaar, ${fail} niet bereikbaar.`;
};

module.exports = def;
