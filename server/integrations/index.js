// Register van koppelingen + planner
const store = require('./store');
const settings = require('../settings');
const reachability = require('./reachability');

const LIST = [require('./synology'), require('./aruba'), require('./barracuda'), require('./shelly'), require('./loxone'), require('./modbus'), require('./unifi'), require('./camdirect'), require('../alerts').def];
const BY_ID = Object.fromEntries(LIST.map((d) => [d.id, d]));

const running = new Set();

async function run(id, kind = 'sync') {
  const def = BY_ID[id];
  if (!def) throw new Error('Onbekende koppeling');
  const key = kind === 'test' ? `${id}:test` : id;
  if (running.has(key)) throw new Error(kind === 'test' ? 'De vorige test loopt nog; wacht een halve minuut en probeer opnieuw' : 'Deze koppeling is al bezig');
  running.add(key);
  try {
    const cfg = store.getConfig(id);
    const result = await (kind === 'test' ? def.test(cfg) : def.sync(cfg));
    if (kind === 'sync') store.recordRun(id, true, result);
    return result;
  } catch (e) {
    if (kind === 'sync') store.recordRun(id, false, e.message);
    throw e;
  } finally { running.delete(key); }
}

// Planner: elke minuut kijken welke koppelingen aan de beurt zijn
const lastRun = {};
let lastReach = 0;
function start() {
  setInterval(async () => {
    const now = Date.now();
    for (const def of LIST) {
      const cfg = store.getConfig(def.id);
      if (!cfg.enabled || def.fast || def.noSync) continue;
      const every = Math.max(1, Number(cfg.interval_min || 5)) * 60e3;
      if (now - (lastRun[def.id] || 0) < every - 5e3) continue;
      lastRun[def.id] = now;
      run(def.id).catch((e) => console.warn(`[${def.id}] ${e.message}`));
    }
  }, 60e3).unref();

  // Snelle koppelingen (live verkeer): eigen interval in seconden, zonder overlappende runs
  const fastTick = () => {
    for (const def of LIST.filter((d) => d.fast)) {
      const cfg = store.getConfig(def.id);
      if (def.ensure) def.ensure(cfg);
      if (!cfg.enabled) continue;
      const every = Math.max(5, Number(cfg.interval_sec || 15)) * 1000;
      if (Date.now() - (lastRun[def.id] || 0) < every - 500 || running.has(def.id)) continue;
      lastRun[def.id] = Date.now();
      run(def.id).catch(() => {});
    }
  };
  setInterval(fastTick, 2500).unref();

  const tickReach = async () => {
    const sec = settings.get('status_interval_sec');
    if (sec > 0 && Date.now() - lastReach >= sec * 1000 && !running.has('tcp')) {
      lastReach = Date.now(); running.add('tcp');
      try { await reachability.run(); } catch (e) { console.warn('[tcp]', e.message); } finally { running.delete('tcp'); }
    }
  };
  setInterval(tickReach, 15e3).unref();
  setTimeout(tickReach, 5e3).unref();
}

module.exports = { LIST, BY_ID, run, start, store };
