// UniFi Network (officiële Integration API v1, API-sleutel). Toestellen (AP's, switches) en clients van het aparte IoT-netwerk.
// Lokaal:  https://<console>/proxy/network/integration/v1/...   (UniFi OS)  of  https://<controller>:8443/integration/v1/... (klassiek)
// Cloud:   https://api.ui.com/v1/connector/consoles/<host-id>/proxy/network/integration/v1/...
const { request, baseUrl } = require('./http');
const { upsert, setStatus } = require('./devices');
const traffic = require('../traffic');

const def = {
  id: 'unifi',
  name: 'UniFi (IoT-netwerk)',
  description: "AP's, switches en clients uit UniFi Network, als apart netwerk op de kaart.",
  help: 'Maak in UniFi Network een API-sleutel: Instellingen › Control Plane › Integrations (Network 9 of nieuwer). Vul het adres van de console in (bv. https://10.20.0.1). Via de cloud: adres https://api.ui.com en de Host-ID van de console.',
  fields: [
    { key: 'url', label: 'Adres console', type: 'url', placeholder: 'https://10.20.0.1' },
    { key: 'api_key', label: 'API-sleutel', type: 'secret' },
    { key: 'host_id', label: 'Host-ID (enkel via api.ui.com)', type: 'text' },
    { key: 'site', label: 'Site (leeg = alle sites)', type: 'text' },
    { key: 'netwerk', label: 'Naam van dit netwerk op de kaart', type: 'text', default: 'IoT' },
    { key: 'verify_tls', label: 'Certificaat controleren', type: 'bool', default: false },
    { key: 'interval_min', label: 'Synchroniseren elke (min.)', type: 'number', default: 5 },
  ],
};

function bases(cfg) {
  const b = baseUrl(cfg.url);
  if (/\/integration\/v1$/.test(b)) return [b];
  if (/api\.ui\.com$/i.test(new URL(b).host)) {
    if (!cfg.host_id) throw new Error('Vul de Host-ID van de console in om via api.ui.com te verbinden');
    return [`${b}/v1/connector/consoles/${encodeURIComponent(String(cfg.host_id).trim()).replace(/%3A/gi, ':')}/proxy/network/integration/v1`];
  }
  return [`${b}/proxy/network/integration/v1`, `${b}/integration/v1`];
}

async function api(cfg, path, base) {
  if (!cfg.api_key) throw new Error('Geen API-sleutel ingevuld');
  try {
    return await request(`${base}${path}`, { headers: { 'X-API-KEY': cfg.api_key, Accept: 'application/json' }, verifyTls: cfg.verify_tls === true, timeout: 12000 });
  } catch (e) {
    if (e.status === 401 || e.status === 403) throw Object.assign(new Error('API-sleutel geweigerd (401/403). Controleer de sleutel en de rechten van het account.'), { status: e.status });
    throw e;
  }
}

// Eerste werkende basis-URL zoeken
async function resolve(cfg) {
  let last;
  for (const b of bases(cfg)) {
    try { const r = await api(cfg, '/sites?limit=200', b); return { base: b, sites: r?.data || [] }; }
    catch (e) { last = e; if (e.status && e.status !== 404) throw e; }
  }
  throw last?.status === 404 ? new Error('Integration API niet gevonden. Is UniFi Network versie 9 of nieuwer?') : last;
}

async function all(cfg, base, path) {
  const out = [];
  for (let offset = 0; offset < 20000; offset += 200) {
    const r = await api(cfg, `${path}${path.includes('?') ? '&' : '?'}offset=${offset}&limit=200`, base);
    out.push(...(r?.data || []));
    if (!r?.data?.length || out.length >= (r.totalCount ?? out.length)) break;
  }
  return out;
}

const pick = (o, ...k) => { for (const x of k) if (o?.[x] != null && o[x] !== '') return o[x]; return null; };

function pickSites(cfg, sites) {
  const want = String(cfg.site || '').trim().toLowerCase();
  return want ? sites.filter((s) => [s.id, s.name, s.internalReference].some((v) => String(v || '').toLowerCase() === want)) : sites;
}

def.test = async (cfg) => {
  const { base, sites } = await resolve(cfg);
  const use = pickSites(cfg, sites);
  if (!use.length) throw new Error(`Site "${cfg.site}" niet gevonden. Beschikbaar: ${sites.map((s) => s.name).join(', ')}`);
  const devs = await api(cfg, `/sites/${use[0].id}/devices?limit=1`, base);
  return `Verbonden (${base.includes('api.ui.com') ? 'cloud' : 'lokaal'}). Sites: ${use.map((s) => s.name).join(', ')}. ${devs?.totalCount ?? '?'} toestellen in ${use[0].name}.`;
};

def.sync = async (cfg) => {
  const { base, sites } = await resolve(cfg);
  const net = cfg.netwerk || 'IoT';
  let nDev = 0, nCl = 0, created = 0;
  const idMap = new Map(); // unifi-id → tdmap-id
  const macMap = new Map(); // mac → tdmap-id
  const allClients = [];
  let nLinked = 0;
  for (const site of pickSites(cfg, sites)) {
    const devs = await all(cfg, base, `/sites/${site.id}/devices`);
    for (const d of devs) {
      const f = (d.features || []).map((x) => String(typeof x === 'object' ? x.name || x.type : x).toLowerCase());
      const type = f.some((x) => x.includes('accesspoint')) ? 'ap' : f.some((x) => x.includes('switch')) ? 'switch' : 'overig';
      const mac = pick(d, 'macAddress', 'mac');
      const r = upsert({ source_key: `unifi:${mac || d.id}`, type, name: d.name || mac, ip: pick(d, 'ipAddress', 'ip'), mac, model: d.model, merk: 'Ubiquiti',
        extra: { netwerk: net, unifi_id: d.id, site: site.name, firmware: d.firmwareVersion } });
      if (r.created) created++;
      idMap.set(d.id, r.id);
      if (mac) macMap.set(String(mac).toLowerCase(), r.id);
      const state = String(d.state || '').toUpperCase();
      let metrics;
      if (devs.length <= 60) {
        try {
          const s = await api(cfg, `/sites/${site.id}/devices/${d.id}/statistics/latest`, base);
          metrics = { uptime_s: s?.uptimeSec, cpu_pct: s?.cpuUtilizationPct, geheugen_pct: s?.memoryUtilizationPct };
        } catch { /* statistiek niet beschikbaar */ }
      }
      setStatus(r.id, state === 'ONLINE' ? 'online' : state === 'OFFLINE' ? 'offline' : state ? 'warning' : 'unknown', 'unifi', d.state || null, metrics);
      nDev++;
    }
    // Clients: eerst de uitgebreide lijst (stat/sta: AP-MAC, SSID, signaal, VLAN), anders de Integration API
    let list = null;
    try {
      const legacy = base.replace(/\/integration\/v1$/, '/api');
      const r = await api(cfg, `/s/${encodeURIComponent(site.internalReference || 'default')}/stat/sta`, legacy);
      if (Array.isArray(r?.data)) {
        list = r.data.map((c) => ({
          ip: c.ip || c.last_ip, mac: c.mac, name: c.name || c.hostname || c.oui || null,
          device_id: macMap.get(String(c.is_wired ? c.sw_mac : c.ap_mac || '').toLowerCase()) || null,
          port: c.is_wired && c.sw_port != null ? String(c.sw_port) : null,
          type: c.is_wired ? 'WIRED' : 'WIRELESS', ssid: c.essid || null, vlan: c.vlan ?? null, signaal: c.signal ?? c.rssi ?? null,
          os: c.os_name || c.dev_cat || null, fabrikant: c.oui || null, sinds: c.assoc_time ? new Date(c.assoc_time * 1000).toISOString() : null,
          netwerk: net, bron: 'unifi',
        }));
      }
    } catch { /* niet beschikbaar: Integration API gebruiken */ }
    if (!list) {
      try {
        const cl = await all(cfg, base, `/sites/${site.id}/clients`);
        list = cl.map((c) => ({
          ip: pick(c, 'ipAddress', 'ip'), mac: pick(c, 'macAddress', 'mac'), name: pick(c, 'name', 'hostname'),
          device_id: idMap.get(pick(c, 'uplinkDeviceId', 'apId', 'uplinkId')) || macMap.get(String(pick(c.access || {}, 'apMacAddress', 'apMac') || '').toLowerCase()) || null,
          type: c.type || null, ssid: pick(c.access || {}, 'ssid', 'wlanName') || null, netwerk: net, sinds: c.connectedAt || null, bron: 'unifi',
        }));
      } catch (e) { console.warn('[unifi] clients:', e.message); }
    }
    if (list) {
      allClients.push(...list);
      nCl += list.length;
      nLinked += list.filter((c) => c.device_id).length;
    }
  }
  traffic.setClients(allClients, 'unifi');
  return `${nDev} UniFi-toestellen en ${nCl} clients (${nLinked} aan een AP/switch gekoppeld) bijgewerkt, ${created} nieuw.`;
};

module.exports = def;
