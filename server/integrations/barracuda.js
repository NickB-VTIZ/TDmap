// Barracuda CloudGen Firewall (F-serie)
//  - Live verkeer via IPFIX: de firewall stuurt flow-records naar TDmap (UDP 4739). Aanbevolen.
//  - REST API (X-API-Token, poort 8443): verbindingstest en status van de box en de firewalldienst.
//    De REST API van firmware 9.0 biedt geen lijst met live sessies, daarom IPFIX voor het verkeer.
const { request, baseUrl } = require('./http');
const traffic = require('../traffic');
const ipfix = require('../ipfix');
const fwlogs = require('../fwlogs');
const fwsnmp = require('../fwsnmp');

const def = {
  id: 'barracuda',
  name: 'Barracuda CloudGen Firewall',
  description: 'Live internetverkeer per client, opgeteld per access point of switch op de kaart.',
  help: 'Drie bronnen, elk optioneel: IPFIX (live verkeer per client, UDP 4739), Syslog (geblokkeerde verbindingen en dreigingen per client, UDP 5514) en SNMP (WAN-bandbreedte en CPU). REST API toont de status. Clients worden aan hun AP/switch gekoppeld via de clientlijst van Aruba Central. Zie de README voor de instellingen en host firewall-regels op de Barracuda.',
  fast: true,
  fields: [
    { key: 'ipfix_port', label: 'IPFIX UDP-poort (in de container)', type: 'number', default: 4739 },
    { key: 'exporter_ip', label: 'IP van de firewall (afzender IPFIX)', type: 'text', placeholder: '10.10.254.253' },
    { key: 'window_sec', label: 'Gemiddelde over (seconden)', type: 'number', default: 120 },
    { key: 'little_endian', label: 'Byte order LittleEndian', type: 'bool', default: false },
    { key: 'url', label: 'REST API-adres (optioneel)', type: 'url', placeholder: 'https://10.10.254.253:8443' },
    { key: 'token', label: 'X-API-Token (optioneel)', type: 'secret' },
    { key: 'verify_tls', label: 'Certificaat REST API controleren', type: 'bool', default: false },
    { key: 'interval_sec', label: 'Kaart verversen elke (seconden)', type: 'number', default: 15 },
    { key: 'syslog_enabled', label: 'Syslog ontvangen (beveiliging)', type: 'bool', default: false },
    { key: 'syslog_port', label: 'Syslog UDP-poort (in de container)', type: 'number', default: 5514 },
    { key: 'snmp_enabled', label: 'SNMP uitlezen (WAN en CPU)', type: 'bool', default: false },
    { key: 'snmp_host', label: 'SNMP-adres firewall', type: 'text', placeholder: '10.10.254.253' },
    { key: 'snmp_community', label: 'SNMP-community (v2c)', type: 'secret' },
    { key: 'wan_interfaces', label: 'WAN-interfaces (namen, komma)', type: 'text', placeholder: 'bv. p4, dhcp' },
  ],
};

const get = (cfg, path, timeout = 8000) => request(`${baseUrl(cfg.url)}${path}`, {
  headers: { 'X-API-Token': cfg.token || '', Accept: 'application/json' }, verifyTls: cfg.verify_tls === true, timeout,
});

async function restStatus(cfg) {
  try {
    const box = await get(cfg, '/rest/control/v1/box');
    let fw = '';
    try {
      const list = await get(cfg, '/rest/control/v1/service-container');
      const name = (list?.services || []).find((s) => /-NGFW$|firewall/i.test(s));
      if (name) { const s = await get(cfg, `/rest/control/v1/service-container/${encodeURIComponent(name)}`); fw = `, firewalldienst ${name}: ${s.state}`; }
    } catch { /* optioneel */ }
    return `REST API ok (box ${box.serverState || box.systemState || '?'}${fw}).`;
  } catch (e) {
    if (e.status === 401 || e.status === 403) return 'REST API: token geweigerd.';
    return `REST API niet bereikbaar: ${e.message}.`;
  }
}

const ago = (iso) => (iso ? `${Math.round((Date.now() - new Date(iso)) / 1000)} s geleden` : 'nog nooit');

def.test = async (cfg) => {
  const parts = [];
  if (cfg.url && cfg.token) parts.push(await restStatus(cfg));
  const s = ipfix.stats;
  if (!cfg.enabled) parts.push('Zet de koppeling op Actief om de IPFIX-ontvanger te starten.');
  else if (s.error) parts.push(`IPFIX-ontvanger kan niet starten: ${s.error}.`);
  else if (!s.packets) parts.push(`IPFIX-ontvanger luistert op UDP ${cfg.ipfix_port || 4739}, maar heeft nog niets ontvangen${s.rejected ? ` (${s.rejected} pakketten van een ander IP geweigerd)` : ''}. Controleer de collector op de firewall, de poort in docker-compose en de host firewall-regel.`);
  else parts.push(`IPFIX: ${s.packets} pakketten van ${s.lastExporter}, laatst ${ago(s.lastPacket)}; ${s.templates} templates, ${s.records} records${s.templates ? '' : ' (wacht op templates, dat kan enkele minuten duren)'}.`);
  if (cfg.syslog_enabled) {
    const l = fwlogs.stats;
    parts.push(l.error ? `Syslog kan niet starten: ${l.error}.` : l.packets
      ? `Syslog: ${l.packets} berichten van ${l.lastSender}, laatst ${ago(l.lastPacket)}; ${l.parsed} geblokkeerde verbindingen of dreigingen herkend.`
      : `Syslog luistert op UDP ${cfg.syslog_port || 5514}, nog niets ontvangen.`);
  }
  if (cfg.snmp_enabled) {
    try {
      const st = await fwsnmp.poll({ host: cfg.snmp_host || cfg.exporter_ip, community: cfg.snmp_community, wanInterfaces: cfg.wan_interfaces });
      parts.push(`SNMP ok: ${st.interfaces.length} interfaces (${st.interfaces.map((i) => i.name + (i.alias ? ` "${i.alias}"` : '') + (i.up ? '' : ' (down)')).join(', ')})${st.cpu != null ? `, CPU ${st.cpu}%` : ''}.${cfg.wan_interfaces ? '' : ' Vul bij WAN-interfaces de naam van je internetlijn(en) in.'}`);
    } catch (e) { parts.push(`SNMP: ${e.message}.`); }
  }
  return parts.join(' ');
};

let lastSnmp = 0;
def.sync = async (cfg) => {
  if (cfg.snmp_enabled && Date.now() - lastSnmp > 30e3) {
    lastSnmp = Date.now();
    fwsnmp.poll({ host: cfg.snmp_host || cfg.exporter_ip, community: cfg.snmp_community, wanInterfaces: cfg.wan_interfaces }).catch(() => {});
  }
  const per = ipfix.rates(Math.max(30, Number(cfg.window_sec) || 120));
  const st = traffic.ingestPerIp(per, per.size);
  return `${per.size} clients, ${(st.total_bps / 1e6).toFixed(1)} Mbit/s naar internet.`;
};

// Wordt elke paar seconden opgeroepen door de planner: houdt de UDP-listener in lijn met de instellingen
def.ensure = (cfg) => {
  const allowFrom = (cfg.exporter_ip || '').trim() || null;
  ipfix.ensure({ enabled: !!cfg.enabled, port: Number(cfg.ipfix_port) || 4739, allowFrom, littleEndian: !!cfg.little_endian });
  fwlogs.ensure({ enabled: !!cfg.enabled && !!cfg.syslog_enabled, port: Number(cfg.syslog_port) || 5514, allowFrom });
};

module.exports = def;
