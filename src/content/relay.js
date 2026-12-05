// GeoSwitch relay. Runs in the extension's isolated world in listed sites. It is the only part that
// can read the extension's storage, so it forwards the current status to guard.js (which lives in the
// page's world and cannot). Because it hears storage changes directly, a listed tab reacts at the
// moment the status changes, even if the background worker is asleep.

(() => {
  'use strict';

  const KEY = '__geoswitch_relay__';
  const alive = () => {
    try {
      return !!chrome.runtime?.id; // false once the extension was reloaded or removed under this page
    } catch {
      return false;
    }
  };
  if (window[KEY]?.alive()) return;
  window[KEY] = { alive };

  let latest = null;

  function send(tries = 0) {
    if (!alive()) return;
    const s = latest ?? {};
    const detail = JSON.stringify({
      blocked: s.blocked === true,
      headline: String(s.headline ?? ''),
      detail: String(s.detail ?? ''),
      flag: String(s.flag ?? ''),
    });
    // guard.js cancels the event to say "got it". If nobody did, it is not installed yet: try again shortly.
    const handled = !window.dispatchEvent(new CustomEvent('geoswitch:state', { detail, cancelable: true }));
    if (!handled && tries < 50) setTimeout(() => send(tries + 1), 100);
  }

  chrome.storage.local.get('status').then(({ status }) => {
    latest = status ?? null;
    send();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.status) {
      latest = changes.status.newValue ?? null;
      send();
    }
  });
})();
