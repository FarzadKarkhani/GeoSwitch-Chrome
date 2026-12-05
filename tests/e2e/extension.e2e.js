// End-to-end: the real, unpacked extension in headless Chromium. Run with `npm run e2e`.
// Countries are flipped by changing what the fake location services answer (see lab.mjs).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startLab } from './lab.mjs';

const ALL = ['sameFetch', 'extFetch', 'sameXhr', 'extXhr', 'sameWs', 'extWs', 'sameSse', 'extSse'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const counters = (page) => page.evaluate(() => ({ ...window.__c }));
// The notice lives in a closed shadow root, so ask the page what is on top at the centre of the screen.
const overlayUp = (page) =>
  page.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.hasAttribute('data-geoswitch') ?? false);
const badge = (lab) => lab.getSw().then((sw) => sw.evaluate(() => chrome.action.getBadgeText({})));
const step = (msg) => console.log(`    · ${msg}`);

describe('GeoSwitch in a real browser', { concurrency: false }, () => {
  let lab;
  let dir;
  let app; // the already-open tab of the listed site
  const blockedTabs = [];

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'geoswitch-e2e-'));
    lab = await startLab({ userDataDir: dir });
    lab.setCountry('US');
    await lab.set({ enabled: true, domains: ['example.test'], mode: 'block', countries: ['DE'], failClosed: true, intervalSec: 10 });
    await lab.until(async () => (await lab.status())?.country === 'US', { what: 'first location check' });
  });

  after(async () => {
    await lab?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('lets a listed site load while the country is allowed', async () => {
    app = await lab.context.newPage();
    await app.goto(lab.url());
    await lab.until(async () => {
      const c = await counters(app);
      return ALL.every((k) => c[k] >= 3);
    }, { what: 'every channel (fetch, XHR, WebSocket, SSE; own domain and a backend on another domain) delivering data' });
    assert.equal(await overlayUp(app), false);
    assert.equal(await badge(lab), 'OK');
    const s = await lab.status();
    assert.equal(s.blocked, false);
    assert.equal(s.answered, 3);
  });

  it('cuts off the already-open tab within 15 s of a forbidden country, with no reload', async () => {
    lab.setCountry('DE');
    const t = await lab.until(() => overlayUp(app), { what: 'blocked notice on the open tab' });
    step(`notice on screen ${(t / 1000).toFixed(1)} s after the country flipped`);
    assert.ok(t < 15000, `took ${t} ms`);

    assert.equal(await app.evaluate(() => window.__marker), 'still-the-same-page', 'the page was not reloaded');
    assert.equal(await badge(lab), 'STOP');
    const s = await lab.status();
    assert.equal(s.blocked, true);
    assert.equal(s.reason, 'blocked-country');
    assert.equal(s.country, 'DE');

    // Nothing may keep flowing: not on the listed domain, and not to the UNLISTED backend either
    // (only the page guard can stop that one).
    await lab.until(() => lab.site.wsOpen === 0 && lab.site.sseOpen === 0, { timeout: 8000, what: 'server sees every WebSocket and SSE stream closed' });
    const before = await counters(app);
    const hits = lab.site.hits;
    await sleep(2500);
    const after = await counters(app);
    for (const k of ALL) assert.equal(after[k], before[k], `${k} must not grow while blocked`);
    assert.equal(lab.site.hits, hits, 'no request reached the server while blocked');
    assert.equal(lab.site.wsOpen + lab.site.sseOpen, 0);
    assert.ok(after.extFetchErr > before.extFetchErr, 'refused calls fail like network errors');
  });

  it('blocks new tabs, subdomains, and every kind of request to a listed domain', async () => {
    for (const host of ['app.example.test', 'deep.sub.app.example.test', 'example.test']) {
      const tab = await lab.context.newPage();
      await assert.rejects(tab.goto(lab.url(host)), /ERR_BLOCKED_BY_CLIENT/, host);
      blockedTabs.push(tab);
    }

    // An unlisted site keeps working, but cannot reach listed domains.
    const plain = await lab.context.newPage();
    await plain.goto(lab.url('plain.example.org'));
    await lab.until(async () => (await counters(plain)).extFetch >= 2, { what: 'unlisted site still working' });
    const r = await plain.evaluate(async (base) => {
      const settle = (p) => p.then(() => 'reached', () => 'blocked');
      const xhr = new Promise((res) => {
        const x = new XMLHttpRequest();
        x.open('GET', `${base}/api/ping`);
        x.onload = () => res('reached');
        x.onerror = () => res('blocked');
        x.send();
      });
      const ws = new Promise((res) => {
        const s = new WebSocket(`${base.replace('http', 'ws')}/ws`);
        s.onopen = () => (s.close(), res('reached'));
        s.onerror = () => res('blocked');
      });
      navigator.sendBeacon(`${base}/beacon`, 'x');
      return { fetch: await settle(fetch(`${base}/api/ping`)), xhr: await xhr, ws: await ws };
    }, lab.url('app.example.test'));
    assert.deepEqual(r, { fetch: 'blocked', xhr: 'blocked', ws: 'blocked' });
    await sleep(500);
    assert.equal(lab.site.beacons, 0, 'sendBeacon (ping) is blocked too');
    await plain.close();
  });

  it('lets everything recover when the country is allowed again: open tab and new tabs', async () => {
    lab.setCountry('US');
    const t = await lab.until(async () => !(await overlayUp(app)), { what: 'notice gone from the open tab' });
    step(`notice gone ${(t / 1000).toFixed(1)} s after the country flipped back`);
    assert.ok(t < 15000, `took ${t} ms`);
    assert.equal(await app.evaluate(() => window.__marker), 'still-the-same-page', 'recovered without a reload');
    assert.equal(await badge(lab), 'OK');

    const c0 = await counters(app);
    await lab.until(async () => {
      const c = await counters(app);
      return ALL.every((k) => c[k] > c0[k]);
    }, { timeout: 12000, what: 'every channel flowing again (apps reconnect by themselves)' });

    // Tabs that were showing Chrome's "blocked" page get reloaded for you.
    for (const tab of blockedTabs) {
      await lab.until(() => tab.url().startsWith('http://'), { timeout: 10000, what: `blocked tab reloaded (${tab.url()})` });
      assert.equal(await tab.title(), 'Fake app');
    }
    await Promise.all(blockedTabs.map((t) => t.close()));
    blockedTabs.length = 0;
  });

  it('blocks when ANY single location service reports a forbidden country', async () => {
    lab.setCountry('DE', 'geojs');
    const t1 = await lab.until(() => overlayUp(app), { what: 'blocked after one service says DE' });
    step(`blocked ${(t1 / 1000).toFixed(1)} s after ONE of three services said DE`);
    const s = await lab.status();
    assert.equal(s.blocked, true);
    assert.equal(s.conflict, true, 'services disagree');
    assert.deepEqual([...s.countries].sort(), ['DE', 'US']);
    lab.setCountry('US');
    const t2 = await lab.until(async () => !(await overlayUp(app)), { what: 'recovered' });
    step(`recovered ${(t2 / 1000).toFixed(1)} s after it said US again`);
  });

  it('fails closed when no service answers, and fail-closed can be turned off', async () => {
    for (const id of Object.keys(lab.geo.countries)) lab.geo.down.add(id);
    const t = await lab.until(() => overlayUp(app), { what: 'blocked while nobody answers' });
    step(`blocked ${(t / 1000).toFixed(1)} s after every service went down`);
    const s = await lab.status();
    assert.equal(s.reason, 'unknown-closed');
    assert.equal(s.answered, 0);

    await lab.set({ failClosed: false });
    await lab.until(async () => !(await overlayUp(app)), { timeout: 8000, what: 'fail-closed off lifts the block' });
    assert.equal((await lab.status()).reason, 'unknown-open');
    assert.equal(await badge(lab), '?');

    lab.geo.down.clear();
    await lab.set({ failClosed: true });
    await lab.until(async () => (await lab.status())?.reason === 'allowed', { what: 'services back' });
  });

  it('supports "allow only these countries"', async () => {
    await lab.set({ mode: 'allow', countries: ['US'] });
    await sleep(1500);
    assert.equal((await lab.status()).blocked, false, 'US is on the allow list');
    lab.setCountry('FR');
    const t3 = await lab.until(() => overlayUp(app), { what: 'blocked outside the allow list' });
    step(`blocked ${(t3 / 1000).toFixed(1)} s after moving outside the allow list`);
    assert.equal((await lab.status()).reason, 'not-allowed');
    lab.setCountry('US');
    await lab.until(async () => !(await overlayUp(app)), { what: 'recovered' });
    await lab.set({ mode: 'block', countries: ['DE'] });
  });

  it('checks right away when a listed tab is opened, instead of waiting for the timer', async () => {
    await lab.set({ intervalSec: 60 });
    await sleep(4000); // longer than the minimum gap between event-driven checks
    lab.setCountry('DE');
    const fresh = await lab.context.newPage();
    await fresh.goto(lab.url('other.example.test')).catch(() => {});
    const t4 = await lab.until(async () => (await lab.status())?.blocked === true, { timeout: 9000, what: 'blocked soon after opening a listed tab' });
    step(`blocked ${t4} ms after the listed tab finished loading (timer was set to 60 s)`);
    await fresh.close();
    lab.setCountry('US');
    await lab.set({ intervalSec: 10 });
    await lab.until(async () => (await lab.status())?.blocked === false, { what: 'recovered' });
    await lab.until(async () => !(await overlayUp(app)), { what: 'notice gone' });
  });

  it('"Protection off" lifts the block at once and stops all location checks', async () => {
    lab.setCountry('DE');
    await lab.until(() => overlayUp(app), { what: 'blocked' });
    await lab.set({ enabled: false });
    await lab.until(async () => !(await overlayUp(app)), { timeout: 6000, what: 'notice gone after switching protection off' });
    assert.equal(await badge(lab), 'OFF');
    const tab = await lab.context.newPage();
    await tab.goto(lab.url('app.example.test')); // would fail if the rule were still installed
    await tab.close();
    const hits = { ...lab.geo.hits };
    await sleep(12000);
    assert.deepEqual(lab.geo.hits, hits, 'no location queries while protection is off');

    await lab.set({ enabled: true });
    await lab.until(() => overlayUp(app), { timeout: 20000, what: 'blocked again after switching protection on' });
  });

  it('keeps rules and settings across a browser restart', async () => {
    assert.equal((await lab.status()).blocked, true);
    await lab.restartBrowser();
    const sw = await lab.getSw();
    const rules = await sw.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
    assert.equal(rules.length, 1, 'the blocking rule is still installed');
    assert.deepEqual(rules[0].condition.requestDomains, ['example.test']);
    const tab = await lab.context.newPage();
    await assert.rejects(tab.goto(lab.url()), /ERR_BLOCKED_BY_CLIENT/);

    // The new worker takes over: when the country is fine again, the tab recovers by itself.
    lab.setCountry('US');
    await lab.until(() => tab.url().startsWith('http://'), { timeout: 25000, what: 'tab reloaded after the restart' });
    const s = await lab.status();
    assert.equal(s.blocked, false);
    assert.equal(await badge(lab), 'OK');
    await tab.close();
  });

  it('cuts off a tab that was already open when its site is added to the list', async () => {
    await lab.set({ domains: [], mode: 'block', countries: ['DE'] });
    lab.setCountry('DE');
    await lab.until(async () => (await lab.status())?.blocked === true, { what: 'blocked (but nothing is listed yet)' });
    app = await lab.context.newPage();
    await app.goto(lab.url()); // not listed yet, so it loads and starts talking
    await lab.until(async () => (await counters(app)).extFetch >= 3, { what: 'the unlisted-for-now app working' });
    assert.equal(await overlayUp(app), false);

    await lab.set({ domains: ['example.test'] }); // now it is listed, while the country is already forbidden
    await lab.until(() => overlayUp(app), { timeout: 8000, what: 'notice on a tab that was open before the site was listed' });
    const a = await counters(app);
    await sleep(2000);
    const b = await counters(app);
    // New requests are refused. (Sockets and streams opened BEFORE the guard existed cannot be closed
    // from outside; that is a documented limit, so they are not asserted here.)
    assert.equal(b.extFetch, a.extFetch);
    assert.equal(b.extXhr, a.extXhr);
    assert.equal(b.sameFetch, a.sameFetch);
    lab.setCountry('US');
    await lab.until(async () => !(await overlayUp(app)), { what: 'recovered' });
  });
});
