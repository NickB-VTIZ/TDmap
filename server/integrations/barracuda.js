// Barracuda CloudGen Firewall (F-serie)
//  - Live verkeer via IPFIX: de firewall stuurt flow-records naar TDmap (UDP 4739). Aanbevolen.
//  - REST API (X-API-Token, poort 8443): verbindingstest en status van de box en de firewalldienst.
//    De REST API van firmware 9.0 biedt geen lijst met live sessies, daarom IPFIX voor het verkeer.
const { request, baseUrl } = require('./http');
const traffic = require('../traffic');
const ipfix = require('../ipfix');

const def = {
  id: 'barracuda',
  name: 'Barracuda CloudGen Firewall',
  description: 'Live internetverkeer per client, opgeteld per access point of switch op de kaart.',
  help: 'Verkeer komt binnen via IPFIX: zet op de firewall IPFIX-export aan naar het IP van de NAS, UDP-poort hieronder, byte order BigEndian, intermediate flow report elke minuut. Het adres en token van de REST API zijn optioneel (verbindingstest en status). Clients worden aan hun AP/switch gekoppeld via de clientlijst van Aruba Central.',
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
  return parts.join(' ');
};

def.sync = async (cfg) => {
  const per = ipfix.rates(Math.max(30, Number(cfg.window_sec) || 120));
  const st = traffic.ingestPerIp(per, per.size);
  return `${per.size} clients, ${(st.total_bps / 1e6).toFixed(1)} Mbit/s naar internet.`;
};

// Wordt elke paar seconden opgeroepen door de planner: houdt de UDP-listener in lijn met de instellingen
def.ensure = (cfg) => ipfix.ensure({
  enabled: !!cfg.enabled, port: Number(cfg.ipfix_port) || 4739, allowFrom: (cfg.exporter_ip || '').trim() || null, littleEndian: !!cfg.little_endian,
});

module.exports = def;
