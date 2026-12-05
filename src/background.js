// GeoSwitch service worker.
//
// Loop: ask the location services -> decide (pure logic in lib/core.js) -> apply:
//   1. declarativeNetRequest rule that blocks every NEW request to listed domains,
//   2. a status record in storage.local, which a small content script in each listed
//      tab watches in order to cut off connections that are ALREADY open,
//   3. the toolbar badge.

import {
  GEO_SOURCES,
  buildRules,
  contentScriptMatches,
  decide,
  describe,
  flagEmoji,
  hostMatches,
  normalizeSettings,
} from './lib/core.js';

const GUARD_FILE = 'src/content/guard.js';
const RELAY_FILE = 'src/content/relay.js';
const GUARD_ID = 'geoswitch-guard';
const RELAY_ID = 'geoswitch-relay';
const ALARM = 'geoswitch-tick';
const FETCH_TIMEOUT_MS = 5000;
const RETRY_DELAY_MS = 1500;
const EVENT_CHECK_GAP_MS = 3000; // tab/network events never trigger checks closer together than this
const FRESH_MS = 30_000; // cached answers younger than this are reused when only settings changed
const KEEP_ALIVE_MS = 20_000;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function countryName(code) {
  if (!code) return '';
  try {
    return new Intl.DisplayNames([chrome.i18n.getUILanguage(), 'en'], { type: 'region' }).of(code) || code;
  } catch {
    return code;
  }
}

const getSettings = async () => normalizeSettings(await chrome.storage.sync.get(null));
const getStatus = async () => (await chrome.storage.local.get('status')).status ?? null;

function isListedUrl(url, domains) {
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && hostMatches(u.hostname, domains);
  } catch {
    return false;
  }
}

// Runs one job at a time, so a settings change and a check result never interleave.
let chain = Promise.resolve();
function serial(job) {
  const run = chain.then(() => job());
  chain = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------------------
// 1. Asking the location services
// ---------------------------------------------------------------------------

async function querySource(src) {
  try {
    const res = await fetch(src.url, {
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { country, ip } = src.parse(await res.text());
    return { source: src.id, country, ip };
  } catch (e) {
    return { source: src.id, country: null, ip: null, error: String(e?.message || e).slice(0, 120) };
  }
}

const queryAll = () => Promise.all(GEO_SOURCES.map(querySource));

let inflight = null;
let lastCheckAt = 0;

/** Check where the browser exits from, decide, and apply. Shares one run if one is already going. */
function runCheck() {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const settings = await getSettings();
      if (!settings.enabled) {
        const prev = await getStatus();
        return await commit(settings, prev?.answers ?? []);
      }
      let answers = await queryAll();
      if (!answers.some((a) => a.country)) {
        await sleep(RETRY_DELAY_MS); // one quick retry before declaring "nobody answered"
        answers = await queryAll();
      }
      lastCheckAt = Date.now();
      return await commit(settings, answers);
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

// ---------------------------------------------------------------------------
// 2. Applying a decision
// ---------------------------------------------------------------------------

function commit(settings, answers) {
  return serial(async () => {
    const prev = await getStatus();
    const decision = decide(answers, settings);
    const name = countryName(decision.country);
    const { headline, detail } = describe(decision, name);
    const status = {
      ...decision,
      countryName: name,
      flag: flagEmoji(decision.country),
      headline,
      detail,
      answers: answers.map(({ source, country, ip, error }) => ({ source, country, ip, error })),
      checkedAt: Date.now(),
    };
    await Promise.all([chrome.storage.local.set({ status }), reconcile(settings, status, prev)]);
    return status;
  });
}

let appliedRules = null;
async function syncRules(domains) {
  const key = JSON.stringify(domains);
  if (key === appliedRules) return;
  const have = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: have.map((r) => r.id),
    addRules: buildRules(domains),
  });
  appliedRules = key;
}

/** Keep the content scripts (guard + relay) registered for exactly the listed domains. */
async function syncScripts(settings, { forceInject = false } = {}) {
  const domains = settings.enabled ? settings.domains : [];
  const matches = contentScriptMatches(domains);
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [GUARD_ID, RELAY_ID] });
  const same = domains.length
    ? existing.length === 2 && existing.every((s) => JSON.stringify(s.matches) === JSON.stringify(matches))
    : existing.length === 0;
  if (!same) {
    if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) });
    if (domains.length) {
      const common = { matches, allFrames: true, runAt: 'document_start', persistAcrossSessions: true };
      await chrome.scripting.registerContentScripts([
        { ...common, id: GUARD_ID, js: [GUARD_FILE], world: 'MAIN' },
        { ...common, id: RELAY_ID, js: [RELAY_FILE], world: 'ISOLATED' },
      ]);
    }
  }
  if (domains.length && (!same || forceInject)) await injectIntoOpenTabs(domains);
}

/** Registered scripts only affect pages loaded from now on; tabs already open get the files injected. */
async function injectIntoOpenTabs(domains) {
  const tabs = await chrome.tabs.query({});
  await Promise.all(
    tabs
      .filter((t) => t.id != null && isListedUrl(t.url, domains))
      .map(async (t) => {
        const target = { tabId: t.id, allFrames: true };
        try {
          await chrome.scripting.executeScript({ target, files: [GUARD_FILE], world: 'MAIN' });
          await chrome.scripting.executeScript({ target, files: [RELAY_FILE], world: 'ISOLATED' });
        } catch {
          // Error pages, the Web Store, discarded tabs: nothing to cut off there.
        }
      }),
  );
}

/** After blocking ends: listed tabs that show Chrome's "blocked" error page get reloaded. Others recover by themselves. */
async function reloadBlockedTabs(domains) {
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    if (t.id == null || !isListedUrl(t.url, domains)) continue;
    try {
      await chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => true });
    } catch (e) {
      if (/error page/i.test(String(e?.message))) chrome.tabs.reload(t.id);
    }
  }
}

const BADGES = {
  blocked: { text: 'STOP', color: '#d93025' },
  ok: { text: 'OK', color: '#188038' },
  off: { text: 'OFF', color: '#6b7280' },
  unsure: { text: '?', color: '#b06000' },
};

async function setBadge(settings, status) {
  const kind = !settings.enabled ? 'off' : status.blocked ? 'blocked' : status.reason === 'unknown-open' ? 'unsure' : 'ok';
  const b = BADGES[kind];
  await Promise.all([
    chrome.action.setBadgeText({ text: b.text }),
    chrome.action.setBadgeBackgroundColor({ color: b.color }),
    chrome.action.setBadgeTextColor?.({ color: '#ffffff' }),
    chrome.action.setTitle({ title: `GeoSwitch: ${status.headline}` }),
  ]);
}

async function reconcile(settings, status, prev) {
  const shouldBlock = settings.enabled && status.blocked && settings.domains.length > 0;
  let rulesError = null;
  try {
    await syncRules(shouldBlock ? settings.domains : []);
  } catch (e) {
    rulesError = String(e?.message || e).slice(0, 200);
    console.error('GeoSwitch: could not update blocking rules', e);
  }
  await chrome.storage.local.set({ rulesError });
  try {
    await syncScripts(settings);
  } catch (e) {
    console.error('GeoSwitch: could not update page guard', e);
  }
  await setBadge(settings, status);
  if (prev?.blocked && !status.blocked) await reloadBlockedTabs(settings.domains);
}

// ---------------------------------------------------------------------------
// 3. Timing: check every few seconds, and stay awake to do it
// ---------------------------------------------------------------------------

let loopTimer = null;
let keepAliveTimer = null;
let loopGen = 0;

async function lastCheck() {
  if (lastCheckAt) return lastCheckAt;
  return (await getStatus())?.checkedAt ?? 0;
}

/** (Re)start the timer loop. Any extension API call resets Chrome's 30 s idle timer, which keeps the worker alive. */
async function ensureLoop() {
  const gen = ++loopGen; // a newer call cancels older loops
  clearTimeout(loopTimer);
  clearInterval(keepAliveTimer);
  loopTimer = keepAliveTimer = null;
  const settings = await getSettings();
  if (!settings.enabled || gen !== loopGen) return;

  keepAliveTimer = setInterval(() => chrome.runtime.getPlatformInfo(), KEEP_ALIVE_MS);
  const schedule = (seconds) => {
    loopTimer = setTimeout(async () => {
      if (gen !== loopGen) return;
      try {
        await runCheck();
      } catch (e) {
        console.error('GeoSwitch: check failed', e);
      }
      if (gen === loopGen) schedule((await getSettings()).intervalSec);
    }, seconds * 1000);
  };
  schedule(settings.intervalSec);
}

/** The alarm fires every 30 s even if the worker was shut down: revive the loop and catch up on a missed check. */
async function onTick() {
  const settings = await getSettings();
  if (!settings.enabled) return;
  if (!loopTimer) await ensureLoop();
  if (Date.now() - (await lastCheck()) > settings.intervalSec * 1000 * 1.5) runCheck();
}

async function checkSoon() {
  if (Date.now() - (await lastCheck()) > EVENT_CHECK_GAP_MS) runCheck();
}

async function checkIfListed(tab) {
  if (!tab?.url) return;
  const settings = await getSettings();
  if (settings.enabled && isListedUrl(tab.url, settings.domains)) checkSoon();
}

async function onSettingsChanged() {
  const settings = await getSettings();
  await ensureLoop();
  const prev = await getStatus();
  const fresh = prev?.answers?.length && Date.now() - (prev.checkedAt ?? 0) < FRESH_MS;
  if (!settings.enabled || fresh) await commit(settings, prev?.answers ?? []);
  else await runCheck();
}

async function start({ inject = false } = {}) {
  if (!(await chrome.alarms.get(ALARM))) await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
  await ensureLoop();
  const settings = await getSettings();
  if (inject) await syncScripts(settings, { forceInject: true });
  if (settings.enabled) checkSoon();
}

// ---------------------------------------------------------------------------
// Wiring (listeners must be registered synchronously, at the top level)
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => start({ inject: true }));
chrome.runtime.onStartup.addListener(() => start({ inject: true }));
chrome.alarms.onAlarm.addListener((a) => a.name === ALARM && onTick());
chrome.storage.onChanged.addListener((_, area) => area === 'sync' && onSettingsChanged());

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || msg?.type !== 'check-now') return false;
  runCheck()
    .then((status) => sendResponse({ ok: true, status }))
    .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true; // answer asynchronously
});

// A listed tab was opened, navigated or focused: look again right away.
chrome.tabs.onActivated.addListener(({ tabId }) => chrome.tabs.get(tabId).then(checkIfListed, () => {}));
chrome.tabs.onUpdated.addListener((_id, info, tab) => (info.url || info.status === 'loading') && checkIfListed(tab));
chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  checkIfListed(tab);
});

// The connection changed (offline/online, or the browser noticed a different network).
self.addEventListener('online', checkSoon);
self.addEventListener('offline', checkSoon);
globalThis.navigator?.connection?.addEventListener?.('change', checkSoon);

// Runs every time the worker wakes up, whatever woke it.
start();
