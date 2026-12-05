// Takes the README screenshots with the real extension in headless Chromium: node tests/e2e/screenshots.mjs
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, startLab } from './lab.mjs';

const out = join(ROOT, 'docs', 'screenshots');
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), 'geoswitch-shots-'));
const lab = await startLab({ userDataDir: dir, contextOptions: { deviceScaleFactor: 2 } });

async function popupShot(name, { open = false } = {}) {
  const page = await lab.context.newPage();
  await page.setViewportSize({ width: 380, height: 900 });
  await page.goto(`chrome-extension://${lab.extId}/src/popup/popup.html`);
  await page.locator('#check').click();
  await page.locator('#check:not([disabled])').waitFor();
  if (open) await page.locator('details.settings summary').click();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  await page.locator('body').screenshot({ path: join(out, `${name}.png`) });
  await page.close();
  console.log(`docs/screenshots/${name}.png`);
}

try {
  // 1. Popup, connection in an allowed country.
  lab.setCountry('US');
  await lab.set({ enabled: true, mode: 'block', countries: ['DE', 'RU'], domains: ['example.com', 'news.example.org', 'video.example.net'], failClosed: true, intervalSec: 15 });
  await lab.until(async () => (await lab.status())?.country === 'US');
  await popupShot('popup-allowed');

  // 2. Popup, connection in a blocked country.
  lab.setCountry('DE');
  await lab.set({ intervalSec: 15 });
  const p = await lab.openPopup();
  await p.locator('#check').click();
  await p.close();
  await lab.until(async () => (await lab.status())?.blocked === true);
  await popupShot('popup-blocked', { open: true });

  // 3. The notice on an already-open tab of a listed site.
  lab.setCountry('US');
  await lab.set({ domains: ['example.test'], countries: ['DE'] });
  await lab.until(async () => (await lab.status())?.blocked === false);
  const app = await lab.context.newPage();
  await app.setViewportSize({ width: 1000, height: 620 });
  await app.goto(lab.url());
  await app.waitForTimeout(800);
  lab.setCountry('DE');
  await lab.until(() => app.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.hasAttribute('data-geoswitch')), { what: 'notice on the open tab' });
  await app.waitForTimeout(300);
  await app.screenshot({ path: join(out, 'blocked-tab.png') });
  console.log('docs/screenshots/blocked-tab.png');
} finally {
  await lab.close();
  rmSync(dir, { recursive: true, force: true });
}
