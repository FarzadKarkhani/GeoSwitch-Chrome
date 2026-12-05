// GeoSwitch decision logic. Pure functions only: no chrome.* calls, no network,
// no DOM. Everything here runs unchanged in Node (unit tests) and in the
// extension (service worker + popup).

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const RULE_ID = 1;
export const MAX_DOMAINS = 200;
// chrome.storage.sync allows 8 KB per item; stay safely under it.
export const MAX_DOMAINS_BYTES = 6500;
export const INTERVAL_CHOICES = Object.freeze([10, 15, 30, 60]);
export const MODES = Object.freeze(['block', 'allow']);

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  mode: 'block', // 'block' = block these countries, 'allow' = allow only these
  countries: [],
  domains: [],
  failClosed: true,
  intervalSec: 15,
});

// ISO 3166-1 alpha-2 (249 officially assigned codes) + XK (Kosovo, used by most
// geo databases).
export const COUNTRY_CODES = Object.freeze(
  (
    'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ ' +
    'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
    'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
    'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ ' +
    'NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW ' +
    'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ ' +
    'UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW'
  ).split(' '),
);

const COUNTRY_SET = new Set(COUNTRY_CODES);

/** Resource types a block rule must cover. DNR leaves main_frame out unless it is listed. */
export const RESOURCE_TYPES = Object.freeze([
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'webtransport',
  'webbundle',
  'other',
]);

// ---------------------------------------------------------------------------
// Countries
// ---------------------------------------------------------------------------

/** Returns an upper-case ISO code if `value` is a known country, otherwise null. */
export function cleanCountry(value) {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return COUNTRY_SET.has(code) ? code : null;
}

/** Flag emoji for a country code (a globe when unknown). */
export function flagEmoji(code) {
  const c = cleanCountry(code);
  if (!c) return '\u{1F310}';
  return String.fromCodePoint(...[...c].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
}

/** True when `code` is a country the user does not want, under the chosen rule. */
export function isCountryForbidden(code, settings) {
  const listed = settings.countries.includes(code);
  return settings.mode === 'allow' ? !listed : listed;
}

// ---------------------------------------------------------------------------
// Location services (parsers are pure so they can be tested with fixtures)
// ---------------------------------------------------------------------------

function cleanIp(value) {
  if (typeof value !== 'string') return null;
  const ip = value.trim();
  return /^[0-9a-fA-F:.]{3,45}$/.test(ip) ? ip : null;
}

/** Cloudflare `cdn-cgi/trace`: plain `key=value` lines, we use `loc` and `ip`. */
export function parseCloudflareTrace(text) {
  const map = {};
  for (const line of String(text).split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) map[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { country: cleanCountry(map.loc), ip: cleanIp(map.ip) };
}

/** api.country.is: `{"ip":"1.2.3.4","country":"US"}` */
export function parseCountryIs(text) {
  const j = JSON.parse(text);
  return { country: cleanCountry(j?.country), ip: cleanIp(j?.ip) };
}

/** get.geojs.io country endpoint: `{"country":"US","ip":"1.2.3.4",...}` (or a one-item array). */
export function parseGeoJs(text) {
  let j = JSON.parse(text);
  if (Array.isArray(j)) j = j[0];
  return { country: cleanCountry(j?.country), ip: cleanIp(j?.ip) };
}

// Three independent services, so one wrong or unreachable database cannot decide alone.
// (ipinfo.io works too, but its anonymous quota is too small for a check every few seconds.)
export const GEO_SOURCES = Object.freeze([
  { id: 'cloudflare', url: 'https://www.cloudflare.com/cdn-cgi/trace', parse: parseCloudflareTrace },
  { id: 'country.is', url: 'https://api.country.is/', parse: parseCountryIs },
  { id: 'geojs', url: 'https://get.geojs.io/v1/ip/country.json', parse: parseGeoJs },
]);

const GEO_HOSTS = GEO_SOURCES.map((s) => new URL(s.url).hostname);

// ---------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------

const fail = (error) => ({ ok: false, error });
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD = /^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/**
 * Validate and normalise one domain typed by the user.
 * Accepts `example.com` (and international names, stored as punycode).
 * Rejects URLs, paths, ports, wildcards, e-mail-like text, IP addresses and single words.
 * @returns {{ok: true, domain: string} | {ok: false, error: string}}
 */
export function normalizeDomain(input) {
  if (typeof input !== 'string') return fail('Type a domain like example.com.');
  let s = input.trim().toLowerCase();
  if (!s) return fail('Type a domain like example.com.');
  if (/\s/.test(s)) return fail('A domain has no spaces.');
  if (s.includes('://')) return fail('Just the domain, please: example.com (no http:// or https://).');
  if (/[/?#\\]/.test(s)) return fail('Just the domain, please: no paths or query strings.');
  if (s.includes('*')) return fail('No wildcards needed: example.com already covers every subdomain.');
  if (s.includes('@')) return fail('That looks like an e-mail address, not a domain.');
  if (s.includes(':') || s.includes('[')) return fail('No ports or IPv6 addresses, just a name like example.com.');
  if (s.endsWith('.')) s = s.slice(0, -1);
  if (s.startsWith('.')) return fail('Leave out the leading dot: example.com.');
  if (s.includes('..')) return fail('That is not a valid domain.');

  let host;
  try {
    host = new URL(`http://${s}`).hostname; // converts international names to punycode
  } catch {
    return fail('That is not a valid domain.');
  }
  if (IPV4.test(host)) return fail('IP addresses are not supported, use a domain name.');

  const labels = host.split('.');
  if (labels.length < 2) return fail('Use a full domain such as example.com.');
  if (host.length > 253) return fail('That domain is too long.');
  if (!labels.every((l) => LABEL.test(l))) return fail('That is not a valid domain name.');
  if (!TLD.test(labels[labels.length - 1])) return fail('The ending (like .com) must be letters, not numbers.');

  // The location check itself needs these hosts. Blocking them would lock you out of recovery.
  if (GEO_HOSTS.some((h) => h === host || h.endsWith(`.${host}`))) {
    return fail('GeoSwitch needs this domain to find your country, so it cannot be blocked.');
  }
  return { ok: true, domain: host };
}

/** Add a domain to a list. Returns the new list, or an error message. */
export function addDomain(list, input) {
  const r = normalizeDomain(input);
  if (!r.ok) return r;
  if (list.includes(r.domain)) return fail(`${r.domain} is already on your list.`);
  if (list.length >= MAX_DOMAINS) return fail(`The list is full (${MAX_DOMAINS} sites).`);
  const next = [...list, r.domain];
  if (JSON.stringify(next).length > MAX_DOMAINS_BYTES) return fail('The list is too long to sync. Remove a site first.');
  return { ok: true, domain: r.domain, domains: next };
}

/** Does `host` equal one of the listed domains or sit below one of them? */
export function hostMatches(host, domains) {
  if (typeof host !== 'string' || !host) return false;
  const h = host.toLowerCase().replace(/\.$/, '');
  return domains.some((d) => h === d || h.endsWith(`.${d}`));
}

/** Match patterns for content scripts: each covers the domain and all its subdomains. */
export function contentScriptMatches(domains) {
  return domains.map((d) => `*://*.${d}/*`);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** Make any stored value safe: unknown keys dropped, bad values replaced by defaults. */
export function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const countries = [...new Set((Array.isArray(r.countries) ? r.countries : []).map(cleanCountry).filter(Boolean))].sort();
  const domains = [];
  for (const d of Array.isArray(r.domains) ? r.domains : []) {
    const n = normalizeDomain(d);
    if (n.ok && !domains.includes(n.domain) && domains.length < MAX_DOMAINS) domains.push(n.domain);
  }
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULT_SETTINGS.enabled,
    mode: MODES.includes(r.mode) ? r.mode : DEFAULT_SETTINGS.mode,
    countries,
    domains,
    failClosed: typeof r.failClosed === 'boolean' ? r.failClosed : DEFAULT_SETTINGS.failClosed,
    intervalSec: INTERVAL_CHOICES.includes(r.intervalSec) ? r.intervalSec : DEFAULT_SETTINGS.intervalSec,
  };
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

/**
 * Decide whether to block, given what each location service said.
 * Rule: if ANY service reports a forbidden country, block. If none answered,
 * block only when fail-closed is on.
 *
 * @param {Array<{source: string, country: string|null, ip: string|null}>} answers
 * @param {ReturnType<typeof normalizeSettings>} settings
 */
export function decide(answers, settings) {
  const list = Array.isArray(answers) ? answers : [];
  const valid = list.filter((a) => a && cleanCountry(a.country));
  const anyIp = list.find((a) => a && cleanIp(a.ip))?.ip ?? null;
  const base = { mode: settings.mode, answered: valid.length, total: list.length, conflict: false, countries: [] };

  if (!settings.enabled) {
    return { ...base, blocked: false, reason: 'off', country: valid[0]?.country ?? null, ip: valid[0]?.ip ?? anyIp };
  }
  if (valid.length === 0) {
    return {
      ...base,
      blocked: settings.failClosed,
      reason: settings.failClosed ? 'unknown-closed' : 'unknown-open',
      country: null,
      ip: anyIp,
    };
  }

  const seen = [...new Set(valid.map((a) => a.country))];
  const conflict = seen.length > 1;
  const bad = valid.find((a) => isCountryForbidden(a.country, settings));
  if (bad) {
    return {
      ...base,
      blocked: true,
      reason: settings.mode === 'allow' ? 'not-allowed' : 'blocked-country',
      country: bad.country,
      ip: bad.ip ?? anyIp,
      conflict,
      countries: seen,
    };
  }
  return { ...base, blocked: false, reason: 'allowed', country: valid[0].country, ip: valid[0].ip ?? anyIp, conflict, countries: seen };
}

/** Human-readable headline and explanation for a decision. `name` is the country's display name. */
export function describe(decision, name) {
  const who = name || decision.country || 'an unknown country';
  const note =
    decision.conflict && decision.blocked
      ? ` The location services disagree (${decision.countries.join(', ')}); GeoSwitch blocks when any one of them says forbidden.`
      : '';
  switch (decision.reason) {
    case 'off':
      return { headline: 'Protection is off', detail: 'GeoSwitch is paused, so no site is blocked.' };
    case 'blocked-country':
      return { headline: `Blocked: you are in ${who}`, detail: `${who} is on your block list.${note}` };
    case 'not-allowed':
      return { headline: `Blocked: you are in ${who}`, detail: `${who} is not on your allowed list.${note}` };
    case 'allowed':
      return {
        headline: `Not blocking: you are in ${who}`,
        detail: decision.mode === 'allow' ? `${who} is on your allowed list.` : `${who} is not on your block list.`,
      };
    case 'unknown-closed':
      return {
        headline: 'Blocked: location unknown',
        detail: 'No location service answered, and "fail closed" is on, so listed sites stay blocked until one does.',
      };
    case 'unknown-open':
      return {
        headline: 'Not blocking: location unknown',
        detail: 'No location service answered, and "fail closed" is off, so nothing is blocked.',
      };
    default:
      return { headline: 'Checking…', detail: '' };
  }
}

// ---------------------------------------------------------------------------
// Network rules
// ---------------------------------------------------------------------------

/**
 * declarativeNetRequest rules that block every request to the listed domains
 * (and their subdomains), for every resource type including websockets and pings.
 */
export function buildRules(domains) {
  if (!domains.length) return [];
  return [
    {
      id: RULE_ID,
      priority: 1,
      action: { type: 'block' },
      condition: { requestDomains: [...domains], resourceTypes: [...RESOURCE_TYPES] },
    },
  ];
}
