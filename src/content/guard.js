// GeoSwitch page guard. Runs inside the page's own JavaScript world ("MAIN"), at document_start,
// in listed sites only.
//
// Why it exists: network rules stop NEW requests, but a web app that is already open keeps talking
// to its backend over fetch / XHR / WebSocket / EventSource without ever navigating. This script
// wraps those APIs. While blocked it refuses new calls, aborts in-flight ones, closes open sockets
// and streams, pauses media, and covers the page with a notice. When the block ends it lets
// everything through again.
//
// It receives its state from relay.js (isolated world) as a "geoswitch:state" event.
// Limits (see README): dedicated/shared workers, service workers and WebRTC have their own
// globals that this script cannot wrap. New requests from them are still stopped by the network
// rules when they go to a listed domain.

(() => {
  'use strict';

  const KEY = Symbol.for('geoswitch.guard');
  if (window[KEY]) return; // already installed (registered script + manual injection are both safe)
  Object.defineProperty(window, KEY, { value: true });

  const nativeFetch = window.fetch;
  const NativeXHR = window.XMLHttpRequest;
  const NativeWS = window.WebSocket;
  const NativeES = window.EventSource;
  const nativeBeacon = navigator.sendBeacon;
  const xhrSend = NativeXHR && NativeXHR.prototype.send;

  let blocked = false;
  let epoch = new AbortController(); // every fetch is tied to this; aborting it cuts them all
  const xhrs = new Set();
  const sockets = new Set();
  const streams = new Set();

  // Connections attempted while blocked are pointed at a port browsers refuse to use, so they
  // fail like a normal network error (error + close events) without sending anything anywhere.
  // Apps with reconnect logic then keep retrying and recover by themselves afterwards.
  const secure = location.protocol === 'https:';
  const DEAD_WS = `${secure ? 'wss' : 'ws'}://127.0.0.1:1/`;
  const DEAD_HTTP = `${secure ? 'https' : 'http'}://127.0.0.1:1/`;

  // ------------------------------------------------------------------ fetch
  if (typeof nativeFetch === 'function') {
    window.fetch = function fetch(input, init) {
      if (blocked) return Promise.reject(new TypeError('Failed to fetch'));
      let own = init && init.signal;
      if (!own && typeof Request === 'function' && input instanceof Request) own = input.signal;
      const signal = own ? AbortSignal.any([epoch.signal, own]) : epoch.signal;
      return nativeFetch.call(this, input, { ...init, signal });
    };
  }

  // -------------------------------------------------------------------- XHR
  if (typeof xhrSend === 'function') {
    NativeXHR.prototype.send = function send(...args) {
      if (blocked && this.readyState === 1) {
        setTimeout(() => {
          for (const type of ['error', 'loadend']) {
            try {
              this.dispatchEvent(new ProgressEvent(type));
            } catch {
              /* ignore */
            }
          }
        }, 0);
        return undefined;
      }
      const result = xhrSend.apply(this, args);
      if (this.readyState !== 4) {
        xhrs.add(this);
        this.addEventListener('loadend', () => xhrs.delete(this), { once: true });
      }
      return result;
    };
  }

  // -------------------------------------------------------------- WebSocket
  if (typeof NativeWS === 'function') {
    class GuardedWebSocket extends NativeWS {
      constructor(url, protocols) {
        if (blocked) super(DEAD_WS);
        else if (protocols === undefined) super(url);
        else super(url, protocols);
        sockets.add(this);
        this.addEventListener('close', () => sockets.delete(this), { once: true });
      }
    }
    Object.defineProperty(GuardedWebSocket, 'name', { value: 'WebSocket' });
    window.WebSocket = GuardedWebSocket;
  }

  // ------------------------------------------------------------ EventSource
  if (typeof NativeES === 'function') {
    class GuardedEventSource extends NativeES {
      constructor(url, init) {
        const dead = blocked;
        super(dead ? DEAD_HTTP : url, init);
        streams.add(this);
        // A refused stream must end up CLOSED (not retry forever) so the app's own onerror logic takes over.
        if (dead) this.addEventListener('error', () => this.close(), { once: true });
      }
      close() {
        streams.delete(this);
        super.close();
      }
    }
    Object.defineProperty(GuardedEventSource, 'name', { value: 'EventSource' });
    window.EventSource = GuardedEventSource;
  }

  // ------------------------------------------------------------- sendBeacon
  if (typeof nativeBeacon === 'function') {
    navigator.sendBeacon = function sendBeacon(...args) {
      return blocked ? false : nativeBeacon.apply(navigator, args);
    };
  }

  // ---------------------------------------------------------------- cut off
  function cutAll() {
    epoch.abort();
    epoch = new AbortController();
    for (const x of [...xhrs]) {
      try {
        x.abort();
      } catch {
        /* ignore */
      }
    }
    xhrs.clear();
    for (const ws of [...sockets]) {
      try {
        ws.close(4000, 'Blocked by GeoSwitch');
      } catch {
        /* ignore */
      }
    }
    for (const es of [...streams]) {
      try {
        es.close();
        es.dispatchEvent(new Event('error')); // tell the app, so it can retry later
      } catch {
        /* ignore */
      }
    }
    streams.clear();
    for (const m of document.querySelectorAll('video, audio')) {
      try {
        m.pause();
      } catch {
        /* ignore */
      }
    }
  }

  // ---------------------------------------------------------------- overlay
  let host = null;
  let shadow = null;
  let guardTimer = null;
  let toastTimer = null;

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap { position: fixed; inset: 0; z-index: 2147483647; display: flex; align-items: center; justify-content: center;
      background: rgba(15, 23, 42, 0.8); -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px);
      font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #0f172a; }
    .card { width: min(420px, calc(100vw - 32px)); padding: 28px 28px 22px; border-radius: 20px; text-align: center;
      background: rgba(255, 255, 255, 0.95); box-shadow: 0 20px 60px rgba(0, 0, 0, 0.35); }
    .flag { font-size: 48px; line-height: 1; }
    h1 { margin: 12px 0 6px; font-size: 22px; font-weight: 650; }
    p { margin: 0; font-size: 14px; color: #475569; }
    .small { margin-top: 14px; font-size: 12px; color: #64748b; }
    .toast { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; max-width: 320px; padding: 14px 16px;
      border-radius: 14px; background: rgba(255, 255, 255, 0.96); color: #0f172a; font: 14px/1.45 system-ui, sans-serif;
      box-shadow: 0 8px 30px rgba(0, 0, 0, 0.25); border: 1px solid rgba(15, 23, 42, 0.08); }
    .toast button { margin-top: 8px; margin-right: 8px; padding: 6px 12px; border: 0; border-radius: 8px; cursor: pointer;
      font: inherit; background: #2563eb; color: #fff; }
    .toast button.quiet { background: transparent; color: #475569; }
  `;

  function whenReady(fn) {
    if (document.documentElement) fn();
    else document.addEventListener('DOMContentLoaded', fn, { once: true });
  }

  function ensureHost() {
    if (!host) {
      host = document.createElement('div');
      host.setAttribute('data-geoswitch', '');
      shadow = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = CSS;
      shadow.append(style);
    }
    if (!host.isConnected) (document.documentElement || document).append(host);
  }

  function clearView() {
    for (const el of [...(shadow?.children ?? [])]) if (el.tagName !== 'STYLE') el.remove();
    clearTimeout(toastTimer);
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function showBlocked(s) {
    if (window !== window.top) return; // only the top page gets the notice; frames just go quiet
    whenReady(() => {
      ensureHost();
      clearView();
      const wrap = el('div', 'wrap');
      const card = el('div', 'card');
      card.setAttribute('role', 'alertdialog');
      card.append(
        el('div', 'flag', s.flag || '\u{1F310}'),
        el('h1', '', s.headline || 'Blocked by GeoSwitch'),
        el('p', '', 'GeoSwitch has cut this site off because of where your internet connection is. This notice goes away by itself when that changes.'),
        el('p', 'small', s.detail || ''),
      );
      wrap.append(card);
      shadow.append(wrap);
    });
    clearInterval(guardTimer);
    // If the page removes our notice, put it back.
    guardTimer = setInterval(() => host && !host.isConnected && blocked && (document.documentElement || document).append(host), 2000);
  }

  function showRestored() {
    clearInterval(guardTimer);
    if (window !== window.top || !host) return;
    clearView();
    const toast = el('div', 'toast');
    const reload = el('button', '', 'Reload page');
    reload.addEventListener('click', () => location.reload());
    const dismiss = el('button', 'quiet', 'Dismiss');
    dismiss.addEventListener('click', clearView);
    toast.append(el('div', '', 'GeoSwitch: access restored. If this page does not recover by itself, reload it.'), reload, dismiss);
    shadow.append(toast);
    toastTimer = setTimeout(clearView, 20000);
  }

  // ------------------------------------------------------------------ state
  function apply(s) {
    if (s.blocked) {
      if (!blocked) {
        blocked = true;
        cutAll();
      }
      showBlocked(s);
    } else if (blocked) {
      blocked = false;
      showRestored();
    }
  }

  window.addEventListener('geoswitch:state', (e) => {
    e.preventDefault(); // tells relay.js that the guard is installed and listening
    try {
      apply(JSON.parse(e.detail));
    } catch {
      /* ignore malformed state */
    }
  });
})();
