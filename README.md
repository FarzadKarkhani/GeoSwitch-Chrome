# GeoSwitch for Chrome

A small Chrome extension that **blocks the sites on your list while your internet connection is in a country you don't want**. No accounts, no servers, no analytics.

You keep a list of sites (say `example.com`) and a list of countries. If the browser's connection ends up in a forbidden country, those sites stop working, even in tabs that are already open. When the connection leaves that country, they work again.

| Not blocking | Blocked |
| --- | --- |
| ![Popup while the connection is in an allowed country](docs/screenshots/popup-allowed.png) | ![Popup while the connection is in a blocked country](docs/screenshots/popup-blocked.png) |

An already-open tab is covered the moment the country changes, with no reload:

![The blocked notice on an open tab](docs/screenshots/blocked-tab.png)

## Install (under a minute)

1. Download `geoswitch-chrome-<version>.zip` from the [Releases page](../../releases) and **unzip it into its own folder**.
2. Open `chrome://extensions` in Chrome and turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the folder from step 1 (the one that contains `manifest.json`).
4. Pin the GeoSwitch icon to the toolbar. Click it to get started.

Needs Chrome 120 or newer. (Other Chromium browsers with Manifest V3 support should work too, but only Chrome/Chromium has been tested.)
Optional: the SHA-256 checksum is next to the zip on the Releases page (`sha256sum -c geoswitch-chrome-<version>.zip.sha256`).

## How to use it

1. **Add sites.** Type a domain such as `example.com` and press Add. It covers every subdomain too (`www.example.com`, `a.b.example.com`). Only plain domains are accepted: no `https://`, no paths, no wildcards, no IP addresses.
2. **Choose countries and one rule.**
   - **Block these**: listed sites are blocked while you are in any of the chosen countries.
   - **Allow only these**: listed sites are blocked unless you are in one of the chosen countries.
3. **Leave Protection on.** The icon badge tells you the state at a glance: red **STOP** (blocked), green **OK** (not blocking), grey **OFF** (protection off), amber **?** (location unknown, not blocking).
4. **Check now** looks again immediately. **Settings** (collapsed) has two options:
   - *Block if I can't tell where I am* (fail closed, on by default): if no location service answers, listed sites stay blocked.
   - *Check every* 10, 15, 30 or 60 seconds.

Your settings live in `chrome.storage.sync`, so they follow your Chrome profile.

## How it works

- **Where am I?** Every 10 to 15 seconds (and right away when a listed tab is opened or focused, when the browser starts, or when the connection goes online or offline) the extension asks three independent services which country the browser's connection comes from: Cloudflare (`cdn-cgi/trace`), `api.country.is` and `get.geojs.io`. **If any one of them says the country is forbidden, it blocks**, because location databases can disagree. If none answer, it fails closed (unless you turn that off).
- **New requests** are stopped by a `declarativeNetRequest` rule: one `block` rule with `requestDomains` (which includes subdomains) for every resource type, including `main_frame`, `xmlhttprequest`, `websocket` and `ping`. It is updated the moment the state changes and survives browser restarts.
- **Tabs that are already open** are cut off by a small script that runs in listed sites only. It wraps `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` and `sendBeacon`. While blocked it refuses new calls (they fail like ordinary network errors, so apps keep retrying), aborts running ones, closes open sockets and streams, pauses audio and video, and shows the notice. A second tiny script passes the status to it straight from extension storage, so a tab reacts at the moment the status changes. When the block ends, the notice disappears, the page's own reconnect logic takes over, and a small "Reload page" button is offered in case the app doesn't recover by itself.
- **Staying awake.** A `chrome.alarms` alarm fires every 30 seconds and revives the worker if Chrome put it to sleep; while running, a light timer keeps the worker alive and a check loop runs at your chosen interval.

The decision logic (country rules, domain validation, "should it block?") is a plain module, [`src/lib/core.js`](src/lib/core.js), with unit tests that run in Node.

## Permissions, and why

| Permission | Why it is needed |
| --- | --- |
| `declarativeNetRequest` | Blocks new requests to your listed sites. |
| `storage` | Saves your settings (`sync`) and the last location result (`local`). |
| `alarms` | Wakes the extension every 30 seconds so a sleeping worker can't miss a country change. |
| `scripting` | Registers the page script for your listed sites and injects it into tabs that are already open. |
| Host access `<all_urls>` | You can list any site, so the page script must be allowed to run on any of them; the same access lets the worker ask the three location services and read tab addresses, which is how it knows whether a tab is on your list. The script only runs on listed sites. It reads no page content and the extension sends nothing to anyone except the three location requests, which contain no information about you beyond your IP address, as for any web request. |

No `tabs`, `webRequest` or `webNavigation` permission, no remote code, no analytics.

## Honest limits

- **It only controls this browser.** Other apps and other browsers are not affected.
- **Incognito** needs you to allow it: `chrome://extensions` → GeoSwitch → Details → *Allow in Incognito*.
- **DNS-over-HTTPS in other browsers, system VPN split tunnels and similar tricks** are outside what a Chrome extension can see. GeoSwitch checks the country the *browser* exits from.
- **Location databases can be wrong.** That is why it blocks if *any* service says "forbidden". A VPN extension that changes your exit country is fine: GeoSwitch notices at the next check (up to 10 to 15 seconds, or sooner when you open or focus a listed tab).
- **Sites you add while their tab is already open:** the page script is injected right away, so new requests are refused, but sockets and streams that were opened *before* it existed can't be closed from outside. Reload that tab once. Tabs opened after the site is on your list, or after the extension is installed, are fully covered from their first moment.
- **Workers and WebRTC:** dedicated and shared workers, service workers and WebRTC have their own scope that the page script can't wrap. Their requests to a listed domain are still blocked by the network rule, and a service worker answering from its cache never touches the network, so cached responses can still appear.
- **Iframes:** frames in a tab are cut off too, but only the top page shows the notice. A listed site embedded in a page that is *not* listed has its new requests blocked, but connections it already had open stay open.
- **Blocked pages** that open fresh show Chrome's own "blocked by an extension" error page (`ERR_BLOCKED_BY_CLIENT`). GeoSwitch reloads such tabs for you when the block ends.
- **The window up to ~15 seconds** between a country change and the next check is the price of polling. Opening or focusing a listed tab triggers an immediate check.
- The `online`/`offline` triggers rely on the browser delivering those events to the extension's worker; if it doesn't, the 10 to 15 second check covers it.
- The three location services are public and free. If you would rather use others, change `GEO_SOURCES` in `src/lib/core.js`.

## Development

```bash
npm test                   # unit tests (Node, no dependencies)
npm run lint               # checks manifest.json and the files it points at
npm run build              # dist/geoswitch-chrome-<version>.zip + .sha256
npm ci && npx playwright install chromium
npm run e2e                # the real extension in headless Chromium (about 2 minutes)
npm run screenshots        # regenerates docs/screenshots
```

The end-to-end tests load the unpacked extension in headless Chromium. They fake the three location services by pointing their real host names at a local HTTPS server, then flip the answer to simulate moving between countries. A pretend web app talks to its backend over fetch, XHR, WebSocket and Server-Sent Events, both on a listed domain and on an unlisted one.

CI (`.github/workflows/ci.yml`) runs everything on every push and uploads the zip and the screenshots as artifacts.

### Releasing

1. Bump `version` in `manifest.json` and `package.json` (they must match) and merge.
2. In GitHub, **Releases → Draft a new release**, create a tag `v<version>` (for example `v1.0.1`) and publish.
3. The **Release** workflow runs on that tag, checks that it matches the manifest, runs the tests and attaches `geoswitch-chrome-<version>.zip` and its `.sha256` to the release.

## License

MIT, see [LICENSE](LICENSE).
