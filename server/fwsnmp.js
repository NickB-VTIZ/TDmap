// SNMP-poller voor de Barracuda: bandbreedte per interface (IF-MIB, 64-bit tellers) en CPU (HOST-RESOURCES-MIB).
const snmp = require('net-snmp');

const OID = {
  ifName: '1.3.6.1.2.1.31.1.1.1.1', ifAlias: '1.3.6.1.2.1.31.1.1.1.18', ifOper: '1.3.6.1.2.1.2.2.1.8',
  ifHCIn: '1.3.6.1.2.1.31.1.1.1.6', ifHCOut: '1.3.6.1.2.1.31.1.1.1.10', ifSpeed: '1.3.6.1.2.1.31.1.1.1.15',
  cpu: '1.3.6.1.2.1.25.3.3.1.2', sysUpTime: '1.3.6.1.2.1.1.3.0', sysDescr: '1.3.6.1.2.1.1.1.0',
};

let prev = null; // { t, counters: { idx: { in, out } } }
let state = { updated: null, interfaces: [], wan: null, cpu: null, error: null };

function walk(session, oid) {
  return new Promise((resolve, reject) => {
    const out = {};
    session.subtree(oid, 50, (vbs) => {
      for (const vb of vbs) {
        if (snmp.isVarbindError(vb)) continue;
        const idx = vb.oid.slice(oid.length + 1);
        out[idx] = vb.type === snmp.ObjectType.Counter64 ? toBig(vb.value) : Buffer.isBuffer(vb.value) ? vb.value.toString() : vb.value;
      }
    }, (err) => (err ? reject(err) : resolve(out)));
  });
}

// Counter64 komt als Buffer van variabele lengte
function toBig(buf) { let v = 0n; for (const b of buf) v = (v << 8n) | BigInt(b); return v; }

async function poll({ host, community, wanInterfaces }) {
  if (!host) throw new Error('Geen IP voor SNMP ingesteld');
  if (!community) throw new Error('Geen SNMP-community ingesteld');
  const [h, p] = String(host).trim().split(':');
  const session = snmp.createSession(h, community, { version: snmp.Version2c, timeout: 4000, retries: 1, port: Number(p) || 161 });
  try {
    const [names, alias, oper, inC, outC, speed] = await Promise.all([OID.ifName, OID.ifAlias, OID.ifOper, OID.ifHCIn, OID.ifHCOut, OID.ifSpeed].map((o) => walk(session, o)));
    let cpu = null;
    try { const c = Object.values(await walk(session, OID.cpu)).map(Number).filter(Number.isFinite); if (c.length) cpu = Math.round(c.reduce((a, b) => a + b, 0) / c.length); } catch { /* niet ondersteund */ }
    const now = Date.now();
    const counters = {};
    const ifs = [];
    for (const idx of Object.keys(names)) {
      const inV = BigInt(inC[idx] ?? 0), outV = BigInt(outC[idx] ?? 0);
      counters[idx] = { in: inV, out: outV };
      let inBps = null, outBps = null;
      if (prev && prev.counters[idx] && now > prev.t) {
        const dt = (now - prev.t) / 1000;
        const dIn = inV - prev.counters[idx].in, dOut = outV - prev.counters[idx].out;
        if (dIn >= 0n) inBps = Math.round(Number(dIn) * 8 / dt);
        if (dOut >= 0n) outBps = Math.round(Number(dOut) * 8 / dt);
      }
      ifs.push({ idx, name: String(names[idx]), alias: alias[idx] ? String(alias[idx]) : '', up: Number(oper[idx]) === 1, speed_mbps: Number(speed[idx]) || null, in_bps: inBps, out_bps: outBps });
    }
    prev = { t: now, counters };
    const wanSet = new Set(String(wanInterfaces || '').split(/[,\s]+/).filter(Boolean).map((x) => x.toLowerCase()));
    const wanIfs = ifs.filter((i) => wanSet.has(i.name.toLowerCase()) || (i.alias && wanSet.has(i.alias.toLowerCase())));
    const wan = wanIfs.length && wanIfs.some((i) => i.in_bps != null)
      ? { in_bps: wanIfs.reduce((a, i) => a + (i.in_bps || 0), 0), out_bps: wanIfs.reduce((a, i) => a + (i.out_bps || 0), 0), interfaces: wanIfs.map((i) => i.name) }
      : null;
    state = { updated: new Date().toISOString(), interfaces: ifs.filter((i) => !/^lo$/.test(i.name)), wan, cpu, error: null };
    return state;
  } catch (e) {
    state = { ...state, error: e.message };
    throw new Error(/timed out|RequestTimedOut/i.test(e.message) ? `Geen SNMP-antwoord van ${host} (SNMP-dienst, toegelaten peers of community controleren)` : e.message);
  } finally { session.close(); }
}

module.exports = { poll, state: () => state };
