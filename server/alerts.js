// Meldingen bij statuswijzigingen van sensoren (webhook: generiek/Slack/Google Chat, Microsoft Teams, ntfy).
const store = require('./integrations/store');
const { request } = require('./integrations/http');

const ICON = { down: '🔴', warning: '🟠', up: '🟢', paused: '⏸️', unknown: '⚪' };
const TXT = { down: 'NIET BEREIKBAAR', warning: 'WAARSCHUWING', up: 'opnieuw in orde', paused: 'gepauzeerd', unknown: 'onbekend' };

const recent = new Map(); // sensor -> tijd laatste melding (tegen spam bij flapperen)

async function send(cfg, title, text, level) {
  if (!cfg.webhook_url) throw new Error('Geen webhook-adres ingevuld');
  const fmt = String(cfg.format || 'generiek').toLowerCase();
  let body, headers = {};
  if (fmt === 'teams') {
    body = { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: {
      $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
      body: [{ type: 'TextBlock', text: title, weight: 'Bolder', size: 'Medium', color: level === 'down' ? 'Attention' : level === 'warning' ? 'Warning' : 'Good', wrap: true },
        { type: 'TextBlock', text, wrap: true }] } }] };
  } else if (fmt === 'ntfy') {
    body = text; headers = { Title: encodeURIComponent(title).length === title.length ? title : 'TDmap', Priority: level === 'down' ? 'high' : 'default', Tags: level === 'down' ? 'red_circle' : level === 'warning' ? 'orange_circle' : 'green_circle' };
  } else {
    body = { text: `${title}\n${text}`, title, message: text, level };
  }
  await request(cfg.webhook_url, { method: 'POST', headers: { ...(typeof body === 'string' ? { 'Content-Type': 'text/plain; charset=utf-8' } : {}), ...headers },
    body, timeout: 10000, raw: true })
    .then(async (r) => { if (!r.ok) throw new Error(`Webhook antwoordt HTTP ${r.status}`); await r.arrayBuffer().catch(() => {}); });
}

async function notify({ device, sensor, from, to, message }) {
  const cfg = store.getConfig('meldingen');
  if (!cfg.enabled || !cfg.webhook_url) return;
  if (require('./dedupe').isIgnored(device)) return; // bewust genegeerd (onderhoud, defect, …)
  if (to === 'warning' && !cfg.warnings) return;
  if (to === 'up' && from === 'warning' && !cfg.warnings) return;
  const key = `${sensor.id}:${to}`;
  if (Date.now() - (recent.get(key) || 0) < 10 * 60e3) return; // max. 1 melding per 10 min per sensor/status
  recent.set(key, Date.now());
  const what = sensor.kind === 'ping' ? 'ping' : sensor.kind === 'tcp' ? `poort ${sensor.target}` : sensor.target;
  const title = `${ICON[to] || ''} ${device.name}: ${TXT[to] || to}`;
  const text = `${what} · ${message}${device.ip ? ` · ${device.ip}` : ''}${device.room_code ? ` · lokaal ${device.room_code}` : ''}`;
  await send(cfg, title, text, to);
}

const def = {
  id: 'meldingen',
  name: 'Meldingen (monitoring)',
  description: 'Bericht naar Teams, Slack, Google Chat of ntfy als een sensor uitvalt of terug in orde is.',
  help: "Teams: maak in het kanaal een workflow 'Post to a channel when a webhook request is received' en plak het adres. ntfy: https://ntfy.sh/<geheim-onderwerp>. Generiek: JSON met text/title/message/level.",
  noSync: true,
  fields: [
    { key: 'webhook_url', label: 'Webhook-adres', type: 'secret' },
    { key: 'format', label: 'Formaat (generiek, teams, ntfy)', type: 'text', default: 'teams' },
    { key: 'warnings', label: 'Ook waarschuwingen melden', type: 'bool', default: false },
  ],
};
def.test = async (cfg) => { await send(cfg, '🟢 TDmap: testmelding', 'Meldingen van de monitoring komen hier binnen.', 'up'); return 'Testmelding verstuurd.'; };
def.sync = async () => 'Niets te synchroniseren.';

module.exports = { notify, def };
