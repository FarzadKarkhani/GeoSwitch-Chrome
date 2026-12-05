// Lints manifest.json and the files it points at. Fails loudly so mistakes show up in CI,
// not in the browser. Permissions are an explicit allow-list: adding one needs a deliberate edit here.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];
const err = (m) => errors.push(m);
const read = (p) => readFileSync(join(root, p), 'utf8');
const must = (cond, msg) => { if (!cond) err(msg); };
const fileExists = (p, what) => must(typeof p === 'string' && existsSync(join(root, p)), `${what}: file not found: ${p}`);

const ALLOWED_PERMISSIONS = ['alarms', 'declarativeNetRequest', 'scripting', 'storage'];
const ALLOWED_HOSTS = ['<all_urls>'];

let m;
try { m = JSON.parse(read('manifest.json')); } catch (e) { console.error(`manifest.json is not valid JSON: ${e.message}`); process.exit(1); }

must(m.manifest_version === 3, 'manifest_version must be 3');
must(typeof m.name === 'string' && m.name.length > 0 && m.name.length <= 45, 'name is required (max 45 chars)');
must(typeof m.description === 'string' && m.description.length > 0 && m.description.length <= 132, 'description is required (max 132 chars)');
must(/^\d+(\.\d+){0,3}$/.test(m.version ?? ''), 'version must look like 1.2.3');
must(Number(m.minimum_chrome_version) >= 120, 'minimum_chrome_version must be >= 120 (30 s alarms, AbortSignal.any)');

const pkg = JSON.parse(read('package.json'));
must(pkg.version === m.version, `package.json version (${pkg.version}) must equal manifest version (${m.version})`);

for (const p of m.permissions ?? []) must(ALLOWED_PERMISSIONS.includes(p), `unexpected permission "${p}" (update scripts/lint-manifest.mjs and the README together)`);
for (const p of ALLOWED_PERMISSIONS) must((m.permissions ?? []).includes(p), `expected permission "${p}" is missing`);
for (const h of m.host_permissions ?? []) must(ALLOWED_HOSTS.includes(h), `unexpected host permission "${h}"`);
must(!m.optional_permissions && !m.externally_connectable && !m.web_accessible_resources, 'no optional_permissions / externally_connectable / web_accessible_resources are expected');

const csp = JSON.stringify(m.content_security_policy ?? '');
must(!/unsafe-eval|unsafe-inline|https?:\/\//.test(csp), 'content_security_policy must not allow eval, inline or remote code');

for (const [size, p] of Object.entries({ ...m.icons, ...(m.action?.default_icon ?? {}) })) {
  fileExists(p, `icon ${size}`);
  if (existsSync(join(root, p))) {
    const b = readFileSync(join(root, p));
    must(b.subarray(1, 4).toString() === 'PNG', `${p} is not a PNG`);
    must(b.readUInt32BE(16) === Number(size) && b.readUInt32BE(20) === Number(size), `${p} must be ${size}x${size}`);
  }
}
fileExists(m.action?.default_popup, 'action.default_popup');
fileExists(m.background?.service_worker, 'background.service_worker');
for (const cs of m.content_scripts ?? []) for (const f of [...(cs.js ?? []), ...(cs.css ?? [])]) fileExists(f, 'content script');

// Every html file: no inline scripts, no remote resources (extension pages must not load remote code).
function walk(dir) {
  return readdirSync(join(root, dir)).flatMap((n) => {
    const rel = `${dir}/${n}`;
    return statSync(join(root, rel)).isDirectory() ? walk(rel) : [rel];
  });
}
const srcFiles = walk('src');
for (const f of srcFiles.filter((f) => f.endsWith('.html'))) {
  const html = read(f);
  for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
    must(/\bsrc=/.test(tag), `${f}: inline <script> is not allowed`);
    must(!/src=["']?(https?:)?\/\//i.test(tag), `${f}: remote script is not allowed`);
    const src = tag.match(/src=["']([^"']+)["']/i)?.[1];
    if (src) must(existsSync(join(root, dirname(f), src)), `${f}: script not found: ${src}`);
  }
  for (const tag of html.match(/<(link|img)\b[^>]*>/gi) ?? []) must(!/(href|src)=["']?(https?:)?\/\//i.test(tag), `${f}: remote resource: ${tag}`);
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const href = tag.match(/href=["']([^"']+)["']/i)?.[1];
    if (href) must(existsSync(join(root, dirname(f), href)), `${f}: stylesheet not found: ${href}`);
  }
}

// No dynamic code, and every 'src/...' path the background script mentions must exist.
for (const f of srcFiles.filter((f) => f.endsWith('.js'))) {
  const code = read(f);
  must(!/\beval\s*\(|new\s+Function\s*\(/.test(code), `${f}: eval / new Function are not allowed`);
  must(!/import\s*\(\s*['"]https?:/.test(code), `${f}: remote import`);
}
if (existsSync(join(root, m.background?.service_worker ?? ''))) {
  for (const [, p] of read(m.background.service_worker).matchAll(/['"`](src\/[\w./-]+\.js)['"`]/g)) fileExists(p, `background.js references`);
}

if (errors.length) {
  console.error(`manifest lint failed:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  process.exit(1);
}
console.log(`manifest OK: ${m.name} ${m.version}, permissions: ${(m.permissions ?? []).join(', ')}; hosts: ${(m.host_permissions ?? []).join(', ')}`);
