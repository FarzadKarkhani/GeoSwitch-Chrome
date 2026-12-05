import { COUNTRY_CODES, addDomain, flagEmoji, normalizeSettings } from '../lib/core.js';

const $ = (id) => document.getElementById(id);
const regionNames = new Intl.DisplayNames([chrome.i18n.getUILanguage(), 'en'], { type: 'region' });
const nameOf = (code) => {
  try {
    return regionNames.of(code) || code;
  } catch {
    return code;
  }
};

let settings = normalizeSettings({});
let status = null;
let rulesError = null;
let checking = false;

// ------------------------------------------------------------------ storage

async function load() {
  settings = normalizeSettings(await chrome.storage.sync.get(null));
  const local = await chrome.storage.local.get(['status', 'rulesError']);
  status = local.status ?? null;
  rulesError = local.rulesError ?? null;
  render();
}

async function save(patch) {
  settings = { ...settings, ...patch };
  render();
  try {
    await chrome.storage.sync.set(patch);
  } catch (e) {
    showDomainError(`Could not save: ${e?.message || e}`);
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync') {
    settings = normalizeSettings({ ...settings, ...Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v.newValue])) });
  }
  if (area === 'local') {
    if (changes.status) status = changes.status.newValue ?? null;
    if (changes.rulesError) rulesError = changes.rulesError.newValue ?? null;
  }
  render();
});

// ------------------------------------------------------------------- render

function ago(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 5) return 'Just now';
  if (s < 90) return `${s}s ago`;
  return `${Math.round(s / 60)} min ago`;
}

function renderHero() {
  const hero = $('hero');
  const known = status?.country;
  $('flag').textContent = status ? (status.flag || flagEmoji(status.country)) : '\u{1F310}';
  $('country').textContent = !status ? 'Checking…' : known ? status.countryName || nameOf(known) : 'Location unknown';
  $('ip').textContent = status?.ip ? `IP ${status.ip}` : '';

  let state = 'unsure';
  let pill = 'Checking';
  if (status) {
    if (!settings.enabled) [state, pill] = ['off', 'Protection off'];
    else if (status.blocked) [state, pill] = ['blocked', 'Blocked'];
    else if (status.reason === 'unknown-open') [state, pill] = ['unsure', 'Not blocking'];
    else [state, pill] = ['ok', 'Not blocking'];
  }
  hero.className = `hero state-${state}`;
  $('pill').textContent = pill;

  let why = status?.detail ?? '';
  if (status && settings.enabled && settings.domains.length === 0) why += ' Add a site below to get started.';
  $('why').textContent = why.trim();
  $('warn').hidden = !rulesError;
  $('warn').textContent = rulesError ? `Could not update the blocking rules: ${rulesError}` : '';
  $('checked').textContent = checking ? '' : ago(status?.checkedAt);
  $('checked').title = 'When the location was last checked';
}

function renderCountries() {
  document.querySelectorAll('input[name="mode"]').forEach((r) => (r.checked = r.value === settings.mode));
  const allow = settings.mode === 'allow';
  let hint = allow
    ? 'Listed sites are blocked unless you are in one of these countries.'
    : 'Listed sites are blocked while you are in any of these countries.';
  if (allow && settings.countries.length === 0) hint = 'Pick at least one country. With an empty list, listed sites stay blocked everywhere.';
  $('mode-hint').textContent = hint;

  const chips = $('chips');
  chips.replaceChildren(
    ...settings.countries.map((code) => {
      const li = document.createElement('li');
      li.className = 'chip';
      li.append(`${flagEmoji(code)} ${nameOf(code)}`);
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = '×';
      b.setAttribute('aria-label', `Remove ${nameOf(code)}`);
      b.addEventListener('click', () => save({ countries: settings.countries.filter((c) => c !== code) }));
      li.append(b);
      return li;
    }),
  );
}

function renderDomains() {
  const ul = $('domains');
  if (settings.domains.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No sites yet.';
    ul.replaceChildren(li);
    return;
  }
  ul.replaceChildren(
    ...settings.domains.map((d) => {
      const li = document.createElement('li');
      li.append(d);
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = '×';
      b.setAttribute('aria-label', `Remove ${d}`);
      b.addEventListener('click', () => save({ domains: settings.domains.filter((x) => x !== d) }));
      li.append(b);
      return li;
    }),
  );
}

function render() {
  $('enabled').checked = settings.enabled;
  $('fail-closed').checked = settings.failClosed;
  $('interval').value = String(settings.intervalSec);
  renderHero();
  renderCountries();
  renderDomains();
}

// ----------------------------------------------------------------- controls

$('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }));
$('fail-closed').addEventListener('change', (e) => save({ failClosed: e.target.checked }));
$('interval').addEventListener('change', (e) => save({ intervalSec: Number(e.target.value) }));
document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener('change', () => r.checked && save({ mode: r.value })));

$('check').addEventListener('click', async () => {
  const btn = $('check');
  checking = true;
  btn.disabled = true;
  btn.textContent = 'Checking…';
  $('checked').textContent = '';
  try {
    await chrome.runtime.sendMessage({ type: 'check-now' });
  } catch {
    /* the worker was asleep and is waking; the result arrives through storage */
  }
  checking = false;
  btn.disabled = false;
  btn.textContent = 'Check now';
  render();
});

// Domains
function showDomainError(msg) {
  const p = $('domain-error');
  p.textContent = msg ?? '';
  p.hidden = !msg;
}

$('domain-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('domain-input');
  const r = addDomain(settings.domains, input.value);
  if (!r.ok) return showDomainError(r.error);
  showDomainError('');
  input.value = '';
  save({ domains: r.domains });
});
$('domain-input').addEventListener('input', () => showDomainError(''));

// Country picker: type a name or code, pick from a short list.
const countryInput = $('country-input');
const suggest = $('suggest');
let matches = [];
let active = -1;

function closeSuggest() {
  suggest.hidden = true;
  countryInput.setAttribute('aria-expanded', 'false');
  active = -1;
}

function openSuggest() {
  const q = countryInput.value.trim().toLowerCase();
  matches = COUNTRY_CODES.filter((c) => !settings.countries.includes(c) && (!q || nameOf(c).toLowerCase().includes(q) || c.toLowerCase() === q))
    .sort((a, b) => {
      const sa = nameOf(a).toLowerCase().startsWith(q) ? 0 : 1;
      const sb = nameOf(b).toLowerCase().startsWith(q) ? 0 : 1;
      return sa - sb || nameOf(a).localeCompare(nameOf(b));
    })
    .slice(0, 8);
  suggest.replaceChildren(
    ...matches.map((c, i) => {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      li.id = `opt-${c}`;
      li.textContent = `${flagEmoji(c)} ${nameOf(c)}`;
      li.addEventListener('mousedown', (ev) => {
        ev.preventDefault(); // keep focus in the input
        choose(c);
      });
      li.setAttribute('aria-selected', String(i === active));
      return li;
    }),
  );
  suggest.hidden = matches.length === 0;
  countryInput.setAttribute('aria-expanded', String(matches.length > 0));
}

function choose(code) {
  countryInput.value = '';
  closeSuggest();
  save({ countries: [...settings.countries, code] });
}

countryInput.addEventListener('input', () => {
  active = -1;
  openSuggest();
});
countryInput.addEventListener('focus', openSuggest);
countryInput.addEventListener('blur', closeSuggest);
countryInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (suggest.hidden) openSuggest();
    active = (active + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % Math.max(matches.length, 1);
    [...suggest.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const pick = matches[active >= 0 ? active : 0];
    if (pick) choose(pick);
  } else if (e.key === 'Escape') {
    closeSuggest();
  }
});

setInterval(() => !checking && renderHero(), 1000); // keeps "12s ago" fresh
load();
