import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COUNTRY_CODES,
  DEFAULT_SETTINGS,
  GEO_SOURCES,
  INTERVAL_CHOICES,
  MAX_DOMAINS,
  RESOURCE_TYPES,
  RULE_ID,
  addDomain,
  buildRules,
  cleanCountry,
  contentScriptMatches,
  decide,
  describe,
  flagEmoji,
  hostMatches,
  isCountryForbidden,
  normalizeDomain,
  normalizeSettings,
  parseCloudflareTrace,
  parseCountryIs,
  parseGeoJs,
} from '../../src/lib/core.js';

const settings = (over = {}) => normalizeSettings({ ...DEFAULT_SETTINGS, ...over });
const ans = (country, ip = '203.0.113.7', source = 's') => ({ source, country, ip });

// ---------------------------------------------------------------- domains

test('normalizeDomain accepts plain domains and normalises them', () => {
  for (const [input, want] of [
    ['example.com', 'example.com'],
    ['  Example.COM  ', 'example.com'],
    ['a.b.example.co.uk', 'a.b.example.co.uk'],
    ['example.com.', 'example.com'],
    ['my-site.io', 'my-site.io'],
    ['xn--bcher-kva.example', 'xn--bcher-kva.example'],
    ['bücher.example', 'xn--bcher-kva.example'],
    ['site1.example.org', 'site1.example.org'],
  ]) {
    assert.deepEqual(normalizeDomain(input), { ok: true, domain: want }, input);
  }
});

test('normalizeDomain rejects URLs, paths, wildcards, ports, IPs and other junk', () => {
  const bad = [
    '',
    '   ',
    'https://example.com',
    'http://example.com/',
    'ftp://example.com',
    'example.com/path',
    'example.com/',
    'example.com?x=1',
    'example.com#top',
    'example.com\\foo',
    '*.example.com',
    'ex*mple.com',
    '*',
    'example.com:8080',
    'user@example.com',
    'user:pw@example.com',
    '[::1]',
    '::1',
    '2001:db8::1',
    '127.0.0.1',
    '192.168.1.10',
    '8.8.8.8',
    '127.1',
    '1.2.3',
    '0x7f.0x1',
    '2130706433',
    'localhost',
    'intranet',
    '.example.com',
    'example..com',
    'exa mple.com',
    'example.123',
    'example.c',
    '-bad.example.com',
    'bad-.example.com',
    'under_score.example.com',
    `${'a'.repeat(64)}.com`,
    `${'a.'.repeat(130)}com`,
    null,
    undefined,
    42,
    {},
  ];
  for (const input of bad) {
    const r = normalizeDomain(input);
    assert.equal(r.ok, false, `should reject ${JSON.stringify(input)}`);
    assert.equal(typeof r.error, 'string');
    assert.ok(r.error.length > 0);
  }
});

test('normalizeDomain refuses domains the location check itself depends on', () => {
  for (const d of ['cloudflare.com', 'www.cloudflare.com', 'country.is', 'api.country.is', 'geojs.io', 'get.geojs.io']) {
    assert.equal(normalizeDomain(d).ok, false, d);
  }
  // Unrelated subdomains of those are fine.
  assert.equal(normalizeDomain('blog.cloudflare.com').ok, true);
  assert.equal(normalizeDomain('notcloudflare.com').ok, true);
});

test('addDomain rejects duplicates, bad input, and overly long lists', () => {
  const a = addDomain([], 'Example.com');
  assert.deepEqual(a.domains, ['example.com']);
  assert.equal(addDomain(a.domains, 'example.com').ok, false);
  assert.equal(addDomain(a.domains, 'http://x.com').ok, false);

  const full = Array.from({ length: MAX_DOMAINS }, (_, i) => `d${i}.com`);
  assert.equal(addDomain(full, 'one-more.com').ok, false);

  const longNames = Array.from({ length: 90 }, (_, i) => `${'x'.repeat(60)}${i}.example.com`);
  const r = addDomain(longNames, 'another-long-name-here.example.com');
  assert.equal(r.ok, false, 'stays under the 8 KB sync item limit');
});

test('hostMatches covers the domain and every subdomain, but not look-alikes', () => {
  const d = ['example.com', 'foo.org'];
  assert.ok(hostMatches('example.com', d));
  assert.ok(hostMatches('www.example.com', d));
  assert.ok(hostMatches('a.b.example.com', d));
  assert.ok(hostMatches('EXAMPLE.com.', d));
  assert.ok(!hostMatches('notexample.com', d));
  assert.ok(!hostMatches('example.com.evil.net', d));
  assert.ok(!hostMatches('example.org', d));
  assert.ok(!hostMatches('', d));
  assert.ok(!hostMatches(undefined, d));
});

test('contentScriptMatches builds patterns that include subdomains', () => {
  assert.deepEqual(contentScriptMatches(['example.com', 'a.org']), ['*://*.example.com/*', '*://*.a.org/*']);
});

// -------------------------------------------------------------- countries

test('country list is complete and well formed', () => {
  assert.equal(COUNTRY_CODES.length, 250, '249 ISO codes + XK');
  assert.equal(new Set(COUNTRY_CODES).size, COUNTRY_CODES.length, 'no duplicates');
  for (const c of COUNTRY_CODES) assert.match(c, /^[A-Z]{2}$/);
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  for (const c of COUNTRY_CODES) assert.notEqual(names.of(c), c, `${c} should have a display name`);
});

test('cleanCountry only accepts known two-letter codes', () => {
  assert.equal(cleanCountry('de'), 'DE');
  assert.equal(cleanCountry(' US '), 'US');
  for (const bad of ['XX', 'T1', 'ZZ', 'USA', '', null, undefined, 5, 'Unknown']) assert.equal(cleanCountry(bad), null, String(bad));
});

test('flagEmoji', () => {
  assert.equal(flagEmoji('DE'), '\u{1F1E9}\u{1F1EA}');
  assert.equal(flagEmoji('us'), '\u{1F1FA}\u{1F1F8}');
  assert.equal(flagEmoji(null), '\u{1F310}');
  assert.equal(flagEmoji('XX'), '\u{1F310}');
});

test('isCountryForbidden: block-list and allow-list modes', () => {
  const blockDE = settings({ mode: 'block', countries: ['DE', 'FR'] });
  assert.ok(isCountryForbidden('DE', blockDE));
  assert.ok(!isCountryForbidden('US', blockDE));

  const allowUS = settings({ mode: 'allow', countries: ['US', 'CA'] });
  assert.ok(!isCountryForbidden('US', allowUS));
  assert.ok(isCountryForbidden('DE', allowUS));

  assert.ok(!isCountryForbidden('DE', settings({ mode: 'block', countries: [] })), 'empty block list blocks nothing');
  assert.ok(isCountryForbidden('DE', settings({ mode: 'allow', countries: [] })), 'empty allow list allows nothing');
});

// --------------------------------------------------------------- decision

test('decide: not blocking when every service reports an allowed country', () => {
  const s = settings({ mode: 'block', countries: ['DE'] });
  const d = decide([ans('US'), ans('US'), ans('US')], s);
  assert.equal(d.blocked, false);
  assert.equal(d.reason, 'allowed');
  assert.equal(d.country, 'US');
  assert.equal(d.answered, 3);
});

test('decide: blocks when ANY service reports a forbidden country', () => {
  const s = settings({ mode: 'block', countries: ['DE'] });
  const d = decide([ans('US', '1.1.1.1', 'a'), ans('DE', '2.2.2.2', 'b'), ans('US', '3.3.3.3', 'c')], s);
  assert.equal(d.blocked, true);
  assert.equal(d.reason, 'blocked-country');
  assert.equal(d.country, 'DE');
  assert.equal(d.ip, '2.2.2.2');
  assert.equal(d.conflict, true);
  assert.deepEqual(d.countries, ['US', 'DE']);
});

test('decide: one answering service is enough', () => {
  const s = settings({ mode: 'block', countries: ['DE'] });
  const d = decide([{ source: 'a', country: null, ip: null }, ans('DE'), { source: 'c', country: null, ip: null }], s);
  assert.equal(d.blocked, true);
  assert.equal(d.answered, 1);
});

test('decide: allow-only mode blocks everything outside the list', () => {
  const s = settings({ mode: 'allow', countries: ['US'] });
  assert.equal(decide([ans('US'), ans('US')], s).blocked, false);
  const d = decide([ans('US'), ans('GB')], s);
  assert.equal(d.blocked, true);
  assert.equal(d.reason, 'not-allowed');
  assert.equal(d.country, 'GB');
});

test('decide: fails closed (default) or open when nobody answers', () => {
  const none = [{ source: 'a', country: null, ip: null }, { source: 'b', country: null, ip: null }];
  const closed = decide(none, settings({ failClosed: true }));
  assert.equal(closed.blocked, true);
  assert.equal(closed.reason, 'unknown-closed');
  const open = decide(none, settings({ failClosed: false }));
  assert.equal(open.blocked, false);
  assert.equal(open.reason, 'unknown-open');
  assert.equal(decide([], settings({ failClosed: true })).blocked, true);
  assert.equal(decide(undefined, settings({ failClosed: false })).blocked, false);
});

test('decide: junk country values count as "no answer"', () => {
  const s = settings({ mode: 'allow', countries: ['US'], failClosed: false });
  const d = decide([ans('XX'), ans('T1'), ans('')], s);
  assert.equal(d.answered, 0);
  assert.equal(d.blocked, false);
});

test('decide: protection off never blocks', () => {
  const s = settings({ enabled: false, mode: 'block', countries: ['DE'] });
  const d = decide([ans('DE')], s);
  assert.equal(d.blocked, false);
  assert.equal(d.reason, 'off');
  assert.equal(decide([], settings({ enabled: false, failClosed: true })).blocked, false);
});

test('describe gives a clear headline for every reason', () => {
  const s = settings({ mode: 'block', countries: ['DE'] });
  const blocked = describe(decide([ans('DE'), ans('US')], s), 'Germany');
  assert.equal(blocked.headline, 'Blocked: you are in Germany');
  assert.match(blocked.detail, /on your block list/);
  assert.match(blocked.detail, /disagree/);

  const allowed = describe(decide([ans('US')], s), 'United States');
  assert.equal(allowed.headline, 'Not blocking: you are in United States');

  const notAllowed = describe(decide([ans('DE')], settings({ mode: 'allow', countries: ['US'] })), 'Germany');
  assert.match(notAllowed.detail, /not on your allowed list/);

  assert.match(describe(decide([], settings({ failClosed: true }))).headline, /^Blocked/);
  assert.match(describe(decide([], settings({ failClosed: false }))).headline, /^Not blocking/);
  assert.equal(describe(decide([ans('DE')], settings({ enabled: false }))).headline, 'Protection is off');
});

// --------------------------------------------------------------- settings

test('normalizeSettings repairs bad stored data', () => {
  const s = normalizeSettings({
    enabled: 'yes',
    mode: 'nonsense',
    countries: ['de', 'DE', 'xx', 5, 'fr'],
    domains: ['Example.com', 'example.com', 'http://bad.com', '1.2.3.4', 'ok.org'],
    failClosed: 1,
    intervalSec: 7,
    extra: 'dropped',
  });
  assert.deepEqual(s, {
    enabled: true,
    mode: 'block',
    countries: ['DE', 'FR'],
    domains: ['example.com', 'ok.org'],
    failClosed: true,
    intervalSec: 15,
  });
  assert.deepEqual(normalizeSettings(null), { ...DEFAULT_SETTINGS });
  assert.deepEqual(normalizeSettings(undefined).domains, []);
  for (const i of INTERVAL_CHOICES) assert.equal(normalizeSettings({ intervalSec: i }).intervalSec, i);
});

// ------------------------------------------------------------ DNR + parsing

test('buildRules covers every resource type, including main_frame, websocket, xhr and ping', () => {
  assert.deepEqual(buildRules([]), []);
  const [rule, ...rest] = buildRules(['example.com', 'foo.org']);
  assert.equal(rest.length, 0);
  assert.equal(rule.id, RULE_ID);
  assert.equal(rule.action.type, 'block');
  assert.deepEqual(rule.condition.requestDomains, ['example.com', 'foo.org']);
  for (const t of ['main_frame', 'sub_frame', 'xmlhttprequest', 'websocket', 'ping', 'media', 'script', 'image', 'other']) {
    assert.ok(rule.condition.resourceTypes.includes(t), t);
  }
  assert.deepEqual(rule.condition.resourceTypes, [...RESOURCE_TYPES]);
});

test('location parsers understand the real service formats', () => {
  const trace = 'fl=1291f80\nh=www.cloudflare.com\nip=160.79.106.230\nts=1796507392.000\nloc=US\ntls=TLSv1.3\nwarp=off\n';
  assert.deepEqual(parseCloudflareTrace(trace), { country: 'US', ip: '160.79.106.230' });
  assert.deepEqual(parseCloudflareTrace('ip=2001:db8::1\nloc=T1\n'), { country: null, ip: '2001:db8::1' });
  assert.deepEqual(parseCloudflareTrace('garbage'), { country: null, ip: null });

  assert.deepEqual(parseCountryIs('{"ip":"160.79.106.231","country":"US"}'), { country: 'US', ip: '160.79.106.231' });
  assert.deepEqual(parseCountryIs('{"country":"zz"}'), { country: null, ip: null });
  assert.throws(() => parseCountryIs('<html>'));

  const geo = '{"country":"US","country_3":"USA","ip":"160.79.106.230","name":"United States"}\n';
  assert.deepEqual(parseGeoJs(geo), { country: 'US', ip: '160.79.106.230' });
  assert.deepEqual(parseGeoJs('[{"country":"DE","ip":"9.9.9.9"}]'), { country: 'DE', ip: '9.9.9.9' });
});

test('there are three independent https location sources', () => {
  assert.equal(GEO_SOURCES.length, 3);
  assert.equal(new Set(GEO_SOURCES.map((s) => new URL(s.url).hostname)).size, 3);
  for (const s of GEO_SOURCES) {
    assert.ok(s.url.startsWith('https://'));
    assert.equal(typeof s.parse, 'function');
  }
});
