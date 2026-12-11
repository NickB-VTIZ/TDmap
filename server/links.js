// Verbindingen tussen toestellen afleiden uit: Excel (switch_name/switch_port), poortlabels en live LLDP-buren (Aruba).
const db = require('./db');

const J = (s) => { try { return s ? JSON.parse(s) : {}; } catch { return {}; } };
const portNr = (p) => String(parseInt(String(p).split('/').pop(), 10));
const norm = (s) => String(s || '').trim().toLowerCase();

function compute() {
  const devs = db.prepare('SELECT id, name, type, ip, mac, switch_name, switch_port, floor_id, x, y, extra FROM devices').all().map((d) => ({ ...d, extra: J(d.extra) }));
  const byName = new Map();
  for (const d of devs) {
    for (const n of [d.name, d.extra.excel_naam, d.extra.aruba_naam]) if (n && !byName.has(norm(n))) byName.set(norm(n), d);
    if (d.ip && !byName.has(d.ip)) byName.set(d.ip, d);
  }
  const switches = devs.filter((d) => d.type === 'switch');
  const links = new Map(); // key "a-b"
  const add = (sw, target, port, via) => {
    if (!target || target.id === sw.id) return;
    const [a, b] = sw.id < target.id ? [sw.id, target.id] : [target.id, sw.id];
    const key = `${a}-${b}`;
    const cur = links.get(key);
    if (cur) { if (!cur.via.includes(via)) cur.via.push(via); return; }
    links.set(key, { from: sw.id, to: target.id, port: port ?? null, kind: target.type === 'switch' ? 'uplink' : target.type, via: [via] });
  };
  for (const sw of switches) {
    const names = new Set([sw.name, sw.extra.excel_naam, sw.extra.aruba_naam].filter(Boolean).map(norm));
    for (const d of devs) if (d.switch_name && names.has(norm(d.switch_name))) add(sw, d, d.switch_port ? portNr(d.switch_port) : null, 'excel');
    for (const p of (sw.extra.live_ports || [])) {
      if (!p.buur) continue;
      const t = byName.get(norm(p.buur)) || byName.get(norm(String(p.buur).split('.')[0]));
      add(sw, t, portNr(p.port), 'live');
    }
    // poortlabels die naar een andere switch verwijzen (bv. "VTIZSW01" op een SFP-poort)
    for (const p of (sw.extra.poorten || [])) {
      const t = byName.get(norm(p.label));
      if (t && t.type === 'switch') add(sw, t, portNr(p.poort), 'excel');
    }
  }
  return [...links.values()];
}

module.exports = { compute };
