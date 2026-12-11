// HTTP-hulp voor koppelingen: timeout, optioneel zelfondertekende certificaten, JSON.
const { Agent, fetch } = require('undici');

const insecure = new Agent({ connect: { rejectUnauthorized: false } });
const secure = new Agent();

async function request(url, { method = 'GET', headers = {}, body, form, timeout = 10000, verifyTls = true, raw = false, signal } = {}) {
  // bij raw (streams) geldt de timeout enkel tot de headers binnen zijn
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeout);
  if (signal) signal.addEventListener('abort', () => ctl.abort(), { once: true });
  const opt = { method, headers: { ...headers }, dispatcher: verifyTls ? secure : insecure, signal: ctl.signal };
  if (form) {
    opt.body = new URLSearchParams(form).toString();
    opt.headers['Content-Type'] = 'application/x-www-form-urlencoded';
  } else if (body !== undefined) {
    opt.body = typeof body === 'string' ? body : JSON.stringify(body);
    opt.headers['Content-Type'] ??= 'application/json';
  }
  let res;
  try {
    res = await fetch(url, opt);
    if (raw) clearTimeout(timer);
  } catch (e) {
    clearTimeout(timer);
    const c = e.cause?.code || (ctl.signal.reason?.name === 'TimeoutError' ? 'TimeoutError' : e.name);
    const fail = (msg) => Object.assign(new Error(msg), { code: c });
    if (c === 'TimeoutError' || c === 'UND_ERR_CONNECT_TIMEOUT') throw fail(`Geen antwoord binnen ${timeout / 1000}s (${new URL(url).host})`);
    if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/.test(c)) throw fail('TLS-certificaat niet vertrouwd. Zet "Certificaat controleren" uit voor een zelfondertekend certificaat.');
    if (c === 'ECONNREFUSED') throw fail(`Verbinding geweigerd door ${new URL(url).host}`);
    if (c === 'EHOSTUNREACH' || c === 'ENETUNREACH') throw fail(`${new URL(url).hostname} is niet bereikbaar vanaf deze server`);
    throw fail(`Verbinding mislukt (${c || e.message})`);
  }
  if (raw) return res;
  let text;
  try { text = await res.text(); } finally { clearTimeout(timer); }
  let data = text;
  try { data = JSON.parse(text); } catch { /* geen JSON */ }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}${typeof data === 'object' && data?.error_description ? ': ' + data.error_description : ''}`);
    err.status = res.status; err.data = data; err.headers = res.headers;
    throw err;
  }
  return data;
}

// Basis-URL normaliseren en enkel http(s) toelaten
function baseUrl(u) {
  const url = new URL(String(u || '').trim());
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Alleen http:// of https:// is toegelaten');
  return url.origin + url.pathname.replace(/\/+$/, '');
}

module.exports = { request, baseUrl };
