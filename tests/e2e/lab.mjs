// A self-contained test lab for the real extension in real (headless) Chromium.
//
//  * Fake location services answer at the REAL hostnames (www.cloudflare.com, api.country.is,
//    get.geojs.io): Chromium is told to resolve them to a local HTTPS server. The extension code
//    under test is exactly what ships; only the network is faked. Flip a country with setCountry().
//  * A fake web app lives on app.example.test (listed in the tests). It talks to its backend over
//    fetch, XHR, WebSocket and Server-Sent Events, both on its own domain and on an UNLISTED domain
//    (backend.example.org), so the tests can tell apart "network rule blocked it" from "page guard cut it".
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TMP = join(ROOT, '.e2e-tmp');

const SOURCES = { 'www.cloudflare.com': 'cloudflare', 'api.country.is': 'country.is', 'get.geojs.io': 'geojs' };

function makeCert() {
  mkdirSync(TMP, { recursive: true });
  const dir = mkdtempSync(join(TMP, 'cert-')); // one per lab, so parallel test files never share half-written files
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '3', '-subj', '/CN=geoswitch-test'], { stdio: 'ignore' });
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

// The page served by the fake app. Counters live in window.__c so tests can watch them.
const appPage = (backendPort) => `<!doctype html><meta charset="utf-8"><title>Fake app</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:640px;margin:48px auto;padding:0 20px;color:#1e293b}
h1{margin:0 0 4px}p{color:#64748b}.card{margin-top:24px;padding:16px 18px;border:1px solid #e2e8f0;border-radius:12px;background:#f8fafc}</style>
<h1 id="title">Fake app</h1><p>A pretend web app that keeps talking to its backend without ever navigating.</p>
<div class="card"><b>Live feed</b><br>Messages keep arriving over fetch, XHR, WebSocket and Server-Sent Events.</div>
<script>
  const EXT = 'http://backend.example.org:${backendPort}';
  const c = (window.__c = { sameFetch: 0, extFetch: 0, extFetchErr: 0, sameXhr: 0, extXhr: 0, extXhrErr: 0,
                            sameWs: 0, extWs: 0, extWsOpen: 0, extWsClose: 0, sameSse: 0, extSse: 0 });
  window.__marker = 'still-the-same-page';
  const tick = (fn, ms) => setInterval(fn, ms);
  tick(() => fetch('/api/ping').then(r => r.ok && c.sameFetch++).catch(() => {}), 300);
  tick(() => fetch(EXT + '/api/ping').then(r => r.ok && c.extFetch++).catch(() => c.extFetchErr++), 300);
  tick(() => { const x = new XMLHttpRequest(); x.open('GET', '/api/ping'); x.onload = () => c.sameXhr++; x.send(); }, 300);
  tick(() => { const x = new XMLHttpRequest(); x.open('GET', EXT + '/api/ping'); x.onload = () => c.extXhr++; x.onerror = () => c.extXhrErr++; x.send(); }, 300);
  function ws(url, key) {
    const s = new WebSocket(url);
    s.onopen = () => { if (key === 'extWs') c.extWsOpen++; };
    s.onmessage = () => c[key]++;
    s.onclose = () => { if (key === 'extWs') c.extWsClose++; setTimeout(() => ws(url, key), 700); };
  }
  ws('ws://' + location.host + '/ws', 'sameWs');
  ws(EXT.replace('http', 'ws') + '/ws', 'extWs');
  function sse(url, key) {
    const e = new EventSource(url);
    e.onmessage = () => c[key]++;
    e.onerror = () => { e.close(); setTimeout(() => sse(url, key), 700); };
  }
  sse('/sse', 'sameSse');
  sse(EXT + '/sse', 'extSse');
</script>`;

export async function startLab({ extensionPath = ROOT, userDataDir, headless = true, contextOptions = {} } = {}) {
  // ---- fake location services -------------------------------------------------
  const geo = {
    countries: { cloudflare: 'US', 'country.is': 'US', geojs: 'US' },
    down: new Set(),
    hits: { cloudflare: 0, 'country.is': 0, geojs: 0 },
  };
  const geoServer = https.createServer(makeCert(), (req, res) => {
    const id = SOURCES[(req.headers.host ?? '').split(':')[0]];
    if (!id) return res.writeHead(404).end();
    geo.hits[id]++;
    if (geo.down.has(id)) return res.writeHead(503).end('down');
    const loc = geo.countries[id];
    const ip = '203.0.113.9';
    res.setHeader('cache-control', 'no-store');
    if (id === 'cloudflare') return res.end(`fl=1\nh=www.cloudflare.com\nip=${ip}\nts=1\nloc=${loc}\ntls=TLSv1.3\n`);
    if (id === 'country.is') return res.setHeader('content-type', 'application/json').end(JSON.stringify({ ip, country: loc }));
    return res.setHeader('content-type', 'application/json').end(JSON.stringify({ country: loc, country_3: 'XXX', ip, name: loc }));
  });
  const geoPort = await listen(geoServer);

  // ---- fake web app + backend -------------------------------------------------
  const site = { hits: 0, beacons: 0, sseOpen: 0, wsOpen: 0 };
  let backendPort = 0;
  const handler = (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    res.setHeader('access-control-allow-origin', '*');
    if (pathname === '/api/ping') {
      site.hits++;
      return res.setHeader('content-type', 'application/json').end('{"ok":true}');
    }
    if (pathname === '/beacon') {
      site.beacons++;
      return res.writeHead(204).end();
    }
    if (pathname === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      site.sseOpen++;
      const t = setInterval(() => res.write('data: tick\n\n'), 200);
      res.on('close', () => {
        clearInterval(t);
        site.sseOpen--;
      });
      return undefined;
    }
    return res.setHeader('content-type', 'text/html').end(appPage(backendPort));
  };
  const siteServer = http.createServer(handler);
  const wss = new WebSocketServer({ noServer: true });
  siteServer.on('upgrade', (req, socket, head) =>
    wss.handleUpgrade(req, socket, head, (ws) => {
      site.wsOpen++;
      const t = setInterval(() => ws.readyState === 1 && ws.send('tick'), 200);
      ws.on('close', () => {
        clearInterval(t);
        site.wsOpen--;
      });
    }),
  );
  const sitePort = await listen(siteServer);
  backendPort = sitePort; // one server answers for every host name

  // ---- browser with the unpacked extension --------------------------------------
  const rules = [
    'MAP example.test 127.0.0.1',
    'MAP *.example.test 127.0.0.1',
    'MAP *.example.org 127.0.0.1',
    ...Object.keys(SOURCES).map((h) => `MAP ${h} 127.0.0.1:${geoPort}`),
  ].join(', ');
  let context;
  let sw;
  let extId;
  async function launch() {
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium', // the full browser in "new headless" mode: the only mode that loads extensions
      headless,
      viewport: { width: 1000, height: 700 },
      ...contextOptions,
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        `--host-resolver-rules=${rules}`,
        '--ignore-certificate-errors',
        '--no-proxy-server',
      ],
    });
    [sw] = context.serviceWorkers();
    sw ??= await context.waitForEvent('serviceworker');
    extId = new URL(sw.url()).host;
  }
  await launch();

  const lab = {
    get context() {
      return context;
    },
    get extId() {
      return extId;
    },
    geo,
    site,
    sitePort,
    get sw() {
      return context.serviceWorkers().find((w) => w.url().includes(extId)) ?? sw;
    },
    /** Quit the browser and start it again on the same profile (settings, rules and scripts must survive). */
    async restartBrowser() {
      await context.close();
      await launch();
    },
    url: (host = 'app.example.test', path = '/') => `http://${host}:${sitePort}${path}`,
    /** Make the location services say `code` (all of them, or just one when `only` is given). */
    setCountry(code, only) {
      for (const id of Object.keys(geo.countries)) if (!only || only === id) geo.countries[id] = code;
    },
    async getSw() {
      let w = this.sw;
      for (let i = 0; i < 50 && !w; i++) {
        await new Promise((r) => setTimeout(r, 100));
        w = this.sw;
      }
      return w ?? context.waitForEvent('serviceworker');
    },
    /** Change settings the way the popup does (storage.sync); the worker reacts to the change. */
    async set(patch) {
      await (await this.getSw()).evaluate((p) => chrome.storage.sync.set(p), patch);
    },
    async status() {
      return (await this.getSw()).evaluate(async () => (await chrome.storage.local.get('status')).status ?? null);
    },
    async openPopup() {
      const page = await context.newPage();
      await page.goto(`chrome-extension://${extId}/src/popup/popup.html`);
      return page;
    },
    /** Poll until `fn()` is truthy; returns elapsed ms. */
    async until(fn, { timeout = 25000, every = 200, what = 'condition' } = {}) {
      const t0 = Date.now();
      let last;
      while (Date.now() - t0 < timeout) {
        last = await fn();
        if (last) return Date.now() - t0;
        await new Promise((r) => setTimeout(r, every));
      }
      throw new Error(`timed out after ${timeout} ms waiting for: ${what}`);
    },
    async close() {
      await context.close().catch(() => {});
      await new Promise((r) => geoServer.close(r));
      siteServer.closeAllConnections?.();
      await new Promise((r) => siteServer.close(r));
    },
  };
  return lab;
}
