// The popup, driven like a person would: typing, clicking, picking.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startLab } from './lab.mjs';

describe('GeoSwitch popup', { concurrency: false }, () => {
  let lab;
  let dir;
  let popup;
  const sync = () => lab.getSw().then((sw) => sw.evaluate(() => chrome.storage.sync.get(null)));
  const addDomain = async (text) => {
    await popup.locator('#domain-input').fill(text);
    await popup.locator('#domain-form button').click();
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'geoswitch-popup-'));
    lab = await startLab({ userDataDir: dir });
    lab.setCountry('US');
    popup = await lab.openPopup();
  });
  after(async () => {
    await lab?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('shows where you are, your IP, and why nothing is blocked', async () => {
    await popup.locator('#check').click();
    await popup.locator('#country').getByText('United States').waitFor();
    assert.equal(await popup.locator('#flag').textContent(), '\u{1F1FA}\u{1F1F8}');
    assert.equal(await popup.locator('#ip').textContent(), 'IP 203.0.113.9');
    assert.equal(await popup.locator('#pill').textContent(), 'Not blocking');
    assert.match(await popup.locator('#why').textContent(), /not on your block list/);
    assert.match(await popup.locator('#why').textContent(), /Add a site/);
  });

  it('rejects URLs, wildcards, IPs, paths and single words with a clear message', async () => {
    const cases = [
      ['https://example.com', /no http/i],
      ['example.com/path', /no paths/i],
      ['*.example.com', /wildcard/i],
      ['192.168.0.1', /IP address/i],
      ['localhost', /full domain/i],
      ['example.com:8080', /ports/i],
    ];
    for (const [input, message] of cases) {
      await addDomain(input);
      assert.match(await popup.locator('#domain-error').textContent(), message, input);
    }
    assert.deepEqual((await sync()).domains ?? [], []);
  });

  it('adds a domain (normalised) and refuses duplicates', async () => {
    await addDomain('  Example.TEST ');
    await popup.locator('#domains li', { hasText: 'example.test' }).waitFor();
    assert.deepEqual((await sync()).domains, ['example.test']);
    assert.equal(await popup.locator('#domain-error').isHidden(), true);
    await addDomain('example.test');
    assert.match(await popup.locator('#domain-error').textContent(), /already/);
  });

  it('shows the country dropdown on top of the cards below it', async () => {
    await popup.locator('#country-input').fill('un');
    const last = popup.locator('#suggest li').nth(2); // a row that sits over the Sites card
    await last.waitFor();
    const onTop = await last.evaluate((li) => {
      const r = li.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return li.contains(hit);
    });
    assert.equal(onTop, true, 'the suggestion is not covered by the Sites card');
    await popup.locator('#country-input').fill('');
    await popup.locator('#country-input').blur();
  });

  it('picks countries by typing, and flips between the two rules', async () => {
    await popup.locator('#country-input').fill('germ');
    await popup.locator('#suggest li', { hasText: 'Germany' }).waitFor();
    await popup.locator('#country-input').press('Enter');
    await popup.locator('#chips .chip', { hasText: 'Germany' }).waitFor();
    assert.deepEqual((await sync()).countries, ['DE']);

    await popup.locator('.seg label', { hasText: 'Allow only these' }).click(); // US is not on the allow list
    await popup.locator('#pill').getByText('Blocked').waitFor();
    assert.match(await popup.locator('#why').textContent(), /not on your allowed list/);
    assert.match(await popup.locator('#mode-hint').textContent(), /unless you are in one of these/);
    assert.equal((await sync()).mode, 'allow');

    await popup.locator('.seg label', { hasText: 'Block these' }).click(); // Germany only: US is fine again
    await popup.locator('#pill').getByText('Not blocking').waitFor();
  });

  it('shows Blocked with the country when the connection moves to a blocked country', async () => {
    lab.setCountry('DE');
    await popup.locator('#check').click();
    await popup.locator('#country').getByText('Germany').waitFor();
    assert.equal(await popup.locator('#pill').textContent(), 'Blocked');
    assert.match(await popup.locator('#why').textContent(), /Germany is on your block list/);
    assert.equal(await popup.locator('#hero').getAttribute('class'), 'hero state-blocked');
    assert.equal(await (await lab.getSw()).evaluate(() => chrome.action.getBadgeText({})), 'STOP');
  });

  it('has a Protection switch and a small Settings section', async () => {
    await popup.locator('.switch').click();
    await popup.locator('#pill').getByText('Protection off').waitFor();
    assert.equal((await sync()).enabled, false);
    await popup.locator('.switch').click();
    await popup.locator('#pill').getByText('Blocked').waitFor();

    assert.equal(await popup.locator('details.settings').evaluate((d) => d.open), false, 'collapsed by default');
    await popup.locator('details.settings summary').click();
    await popup.locator('#fail-closed').uncheck();
    await popup.locator('#interval').selectOption('30');
    const s = await sync();
    assert.equal(s.failClosed, false);
    assert.equal(s.intervalSec, 30);
  });

  it('removes countries and sites', async () => {
    await popup.getByRole('button', { name: 'Remove Germany' }).click();
    await popup.getByRole('button', { name: 'Remove example.test' }).click();
    await popup.locator('#domains .empty').waitFor();
    const s = await sync();
    assert.deepEqual(s.countries, []);
    assert.deepEqual(s.domains, []);
  });
});
