// Clients per AP/switch en details per client (verkeer, laatste verbindingen, blokkeringen).
const dns = require('dns').promises;
const traffic = require('./traffic');
const fwlogs = require('./fwlogs');
const ipfix = require('./ipfix');
const entra = require('./entra');

const rdns = new Map(); // ip -> { name, t }
async function lookup(ip) {
  const c = rdns.get(ip);
  if (c && Date.now() - c.t < 3600e3) return c.name;
  let name = null;
  try { name = (await Promise.race([dns.reverse(ip), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1500))]))[0] || null; } catch { /* geen naam */ }
  rdns.set(ip, { name, t: Date.now() });
  if (rdns.size > 50000) rdns.clear();
  return name;
}
async function withNames(list) {
  const ips = [...new Set(list.map((x) => x.remote).filter(Boolean))].slice(0, 40);
  const names = new Map(await Promise.all(ips.map(async (ip) => [ip, await lookup(ip)])));
  return list.map((x) => ({ ...x, host: names.get(x.remote) || null }));
}

function bpsByIp() {
  const v = traffic.view(true);
  return new Map((v.top || []).concat(...Object.values(v.devices || {}).map((d) => d.clients || [])).map((c) => [c.ip, c]));
}

function forDevice(id) {
  const rates = bpsByIp();
  const { perClient } = fwlogs.summary(15);
  return traffic.clientsOf(id).map((c) => ({
    ip: c.ip, mac: c.mac, name: c.name, type: c.type, ssid: c.ssid, vlan: c.vlan, signaal: c.signaal, os: c.os, fabrikant: c.fabrikant,
    sinds: c.sinds, netwerk: c.netwerk, bron: c.bron, poort: c.port, entra: entra.lookup(c.name),
    bps: rates.get(c.ip)?.bps || 0, apps: rates.get(c.ip)?.apps || [],
    blocks: perClient.get(c.ip) ? perClient.get(c.ip).blocked + perClient.get(c.ip).threat + perClient.get(c.ip).malware : 0,
  })).sort((a, b) => b.bps - a.bps || b.blocks - a.blocks || String(a.name || a.ip).localeCompare(String(b.name || b.ip)));
}

async function detail(ip) {
  const c = traffic.clientByIp(ip);
  const { connections, blocks } = fwlogs.forClient(ip);
  return {
    client: c ? { ip, name: c.name, mac: c.mac, ssid: c.ssid, vlan: c.vlan, signaal: c.signaal, os: c.os, fabrikant: c.fabrikant, bron: c.bron, sinds: c.sinds, type: c.type, poort: c.port,
      netwerk: c.netwerk, entra: entra.lookup(c.name), ap: (() => { const id = traffic.clientDeviceId ? traffic.clientDeviceId(c) : null; const d = id && require('./db').prepare('SELECT id, name, room_code FROM devices WHERE id = ?').get(id); return d || null; })() } : { ip },
    bps: bpsByIp().get(ip)?.bps || 0,
    destinations: await withNames(ipfix.destinations(ip)),
    connections: await withNames(connections),
    blocks: await withNames(blocks.map((b) => ({ t: b.t, kind: b.kind, remote: b.remote, port: b.port, service: b.service, rule: b.rule, info: b.info, code: b.code, proto: b.proto }))),
    syslog: fwlogs.stats.packets > 0, ipfix: (ipfix.stats?.packets || 0) > 0,
  };
}

module.exports = { forDevice, detail };
