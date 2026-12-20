// Public share page (GET /s/<token>). Served as /s/assets/share.js under CSP script-src 'self'.
//
// The server holds only ciphertext. This script fetches it, reads the key from location.hash
// (which a browser never sends anywhere), decrypts with WebCrypto AES-256-GCM and draws the Space.
// Nothing here writes HTML from the decrypted data: every node is built with textContent.
(function () {
  'use strict';

  var MODE_KEY = 'tabla-share-mode';
  var AAD_PREFIX = 'tabla-share:v1:';
  var FIRST_ROWS = 100;
  var IMPORT_WAIT_MS = 20000;
  var SPACE_COLORS = ['red', 'purple', 'orange', 'green', 'magenta', 'teal', 'blue', 'neutral'];
  var FAV_COLORS = ['#5E6AD2', '#1A73E8', '#24292F', '#B9432A', '#1A7433', '#0B7A75', '#B84A00', '#274D82', '#9A6A08', '#B31B6B'];
  // Constant icon paths (Lucide). Only these strings are ever parsed as markup.
  var ICONS = {
    lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>'
  };

  // ---- Theme: the system's choice until the person picks one ----
  var root = document.documentElement;
  function savedMode() { try { var m = localStorage.getItem(MODE_KEY); return m === 'dark' || m === 'light' ? m : null; } catch (e) { return null; } }
  function currentMode() { return root.dataset.mode || (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'); }
  if (savedMode()) root.dataset.mode = savedMode();
  // Following the system: when it switches between light and dark, the toggle's icon and label follow.
  if (window.matchMedia) window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', function () { if (!root.dataset.mode) render(true); });

  // ---- Small DOM helpers ----
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    for (var key in attrs || {}) {
      var value = attrs[key];
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.slice(0, 2) === 'on') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    }
    (children || []).forEach(function (child) { if (child) node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child); });
    return node;
  }
  function icon(name) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'i');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = ICONS[name];
    return svg;
  }
  function spinner() { return el('span', { class: 'spin' }); }

  // ---- Bytes ----
  function fromBase64(text) {
    var bin = atob(text);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function fromBase64Url(text) {
    var b64 = text.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    return fromBase64(b64);
  }

  /** The 256-bit key in the link's fragment (`#k=<base64url>`), or null. It never leaves this page. */
  function keyFromHash() {
    var m = /(?:^#|&)k=([A-Za-z0-9_-]+)/.exec(location.hash);
    if (!m) return null;
    try { var bytes = fromBase64Url(m[1]); return bytes.length === 32 ? bytes : null; } catch (e) { return null; }
  }

  /** Decrypts an EncryptedPayloadV1 made for this share. Throws when the key or the data is wrong. */
  function decrypt(shareId, payload, keyBytes) {
    if (!payload || payload.v !== 1 || payload.alg !== 'AES-256-GCM' || payload.aad !== AAD_PREFIX + shareId) return Promise.reject(new Error('unsupported'));
    return crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']).then(function (key) {
      return crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(payload.ivB64), additionalData: new TextEncoder().encode(payload.aad) }, key, fromBase64(payload.ctB64));
    }).then(function (plain) {
      var bundle = JSON.parse(new TextDecoder().decode(plain));
      if (!bundle || bundle.schemaVersion !== 1 || !Array.isArray(bundle.spaces) || typeof bundle.title !== 'string') throw new Error('not a share');
      return bundle;
    });
  }

  // ---- State ----
  var token = location.pathname.split('/')[2] || '';
  var view = { name: 'loading' };
  var share = null;        // { bundle, expiresAt }
  var extension = false;   // Tabla's content script answered on this page
  var importState = 'idle'; // idle | importing | imported | failed
  var importNote = '';
  var imported = null;      // { tabCount, skipped } as Tabla reported them
  var showAll = false;
  var cooldownTimer = null;
  var focusOwed = false;    // the focus was in the page and the last view had nowhere to put it

  function setView(next) { view = next; render(); }

  // ---- Views ----
  function frameTop() {
    var dark = currentMode() === 'dark';
    return [
      el('div', { class: 'topbar' }),
      el('header', { class: 'top' }, [
        el('a', { class: 'brand', href: '/' }, [el('span', { class: 'logo', text: 'T' }), 'Tabla']),
        el('button', { class: 'ib', type: 'button', 'data-focus': 'theme', 'aria-label': 'Switch to ' + (dark ? 'light' : 'dark') + ' mode', onclick: function () {
          var next = dark ? 'light' : 'dark';
          root.dataset.mode = next;
          try { localStorage.setItem(MODE_KEY, next); } catch (e) { /* private window: the choice lasts for this page */ }
          render(true);
        } }, [icon(dark ? 'sun' : 'moon')])
      ])
    ];
  }
  function zeroKnowledgeNote() { return el('p', { class: 'zk' }, [icon('lock'), 'Decrypted in this browser. The server stores only encrypted data.']); }

  function gate(iconName, title, body, extra, warn) {
    return el('main', { class: 'wrap' }, [el('div', { class: 'gate' }, [
      el('span', { class: 'ic' + (warn ? ' warn' : '') }, [icon(iconName)]),
      el('h1', { tabindex: '-1', text: title }),
      el('p', { text: body })
    ].concat(extra || []))]);
  }

  function loadingView() {
    var rows = [];
    for (var i = 0; i < 5; i++) rows.push(el('li', { class: 'tr' }, [el('span', { class: 'skel sk-fav' }), el('span', { class: 'skel sk-row' })]));
    return el('main', { class: 'wrap' }, [
      el('section', { class: 'head', 'aria-busy': 'true' }, [el('div', { class: 'loading' }, [el('div', { class: 'skel sk-title' }), el('div', { class: 'skel sk-meta' })])]),
      el('ul', { class: 'tabs' }, rows),
      el('p', { class: 'zk' }, [spinner(), 'Decrypting in this browser…'])
    ]);
  }

  function formatCooldown(seconds) { return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'); }

  function passcodeView(themeOnly) {
    var limited = view.until !== undefined && view.until > Date.now();
    var wrong = view.error === 'wrong';
    var busy = view.name === 'unlocking';
    var input = el('input', { id: 'pc', 'data-focus': 'pc', type: 'password', autocomplete: 'off', 'aria-invalid': wrong ? 'true' : undefined, 'aria-describedby': wrong ? 'pce' : undefined, disabled: limited || busy });
    var form = el('form', { onsubmit: function (event) { event.preventDefault(); if (!limited && !busy && input.value) unlock(input.value); } }, [
      el('label', { for: 'pc', text: 'Passcode' }),
      el('div', { class: 'row' }, [
        el('div', { class: 'inp' + (wrong ? ' bad' : '') }, [input]),
        el('button', { class: 'btn primary', type: 'submit', disabled: limited || busy }, busy ? [spinner(), 'Unlocking…'] : ['Unlock'])
      ]),
      wrong ? el('p', { class: 'err', id: 'pce', role: 'alert' }, [icon('alert'), 'That passcode is not right. Check it and try again.']) : null,
      view.error === 'network' ? el('p', { class: 'err', role: 'alert' }, [icon('alert'), 'Could not reach the server. Check your connection and try again.']) : null,
      limited ? el('p', { class: 'err', role: 'alert' }, [icon('clock'), el('span', { class: 'num', id: 'cool', text: 'Too many tries. Try again in ' + formatCooldown(Math.ceil((view.until - Date.now()) / 1000)) + '.' })]) : null
    ]);
    if (!themeOnly) setTimeout(function () { if (!input.disabled) input.focus(); }, 0);
    return gate('lock', 'This space needs a passcode', 'Enter the passcode from the person who shared it.', [form, zeroKnowledgeNote()]);
  }

  function hostOf(url) { try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; } }
  function isWebUrl(url) { try { var p = new URL(url).protocol; return p === 'https:' || p === 'http:'; } catch (e) { return false; } }
  function hashOf(text) { var h = 0; for (var i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0; return Math.abs(h); }

  function tabRow(tab) {
    var domain = hostOf(tab.url) || 'page';
    var title = (tab.title || '').trim() || domain;
    var fav = el('span', { class: 'fav', text: domain.charAt(0).toUpperCase() });
    fav.style.setProperty('--fv', FAV_COLORS[hashOf(domain) % FAV_COLORS.length]);
    var label = isWebUrl(tab.url) ? el('a', { class: 'tt', href: tab.url, target: '_blank', rel: 'noopener noreferrer', title: title, text: title }) : el('span', { class: 'tt', title: title, text: title });
    return el('li', { class: 'tr' }, [fav, label, el('span', { class: 'dm', text: domain })]);
  }

  function allTabs() { return share.bundle.spaces.reduce(function (all, s) { return all.concat(Array.isArray(s.tabs) ? s.tabs : []); }, []); }

  function actions(title, count) {
    if (importState === 'importing') return el('div', { class: 'actions' }, [el('button', { class: 'btn primary', type: 'button', disabled: true, 'aria-busy': 'true' }, [spinner(), 'Importing…'])]);
    if (importState === 'imported') {
      // What Tabla created, which can be fewer than shown here: it takes web pages only.
      var made = imported ? imported.tabCount : count;
      var skipped = imported ? imported.skipped : 0;
      return el('div', { class: 'actions', role: 'status' }, [el('span', { class: 'done' }, [icon('check'), 'Imported “' + (title.length > 40 ? title.slice(0, 40) + '…' : title) + '” (' + made.toLocaleString('en') + (made === 1 ? ' tab' : ' tabs') + (skipped ? ', ' + skipped.toLocaleString('en') + ' skipped)' : ')')])]);
    }
    var failed = importState === 'failed' ? el('p', { class: 'err', role: 'alert' }, [icon('alert'), importNote || 'Tabla could not import this space. Download the file and import it in Settings instead.']) : null;
    if (!extension) return el('div', { class: 'actions' }, [
      el('button', { class: 'btn primary', type: 'button', 'data-focus': 'download', onclick: download }, [icon('download'), 'Download .tabla-share.json']),
      el('span', { class: 'hint', text: 'Tabla is not installed in this browser. Import the file in Tabla: Settings → Backups and import → Import shared Space…' })
    ]);
    return el('div', { class: 'actions' }, [
      // Tabla's script on this page takes an import only after a real click on this button.
      el('button', { class: 'btn primary', type: 'button', 'data-tabla-import': true, 'data-focus': 'import', onclick: importIntoTabla }, [icon('download'), 'Import into Tabla']),
      el('button', { class: 'btn ghost', type: 'button', 'data-focus': 'download', onclick: download, text: 'Download .tabla-share.json' }),
      failed
    ]);
  }

  function unlockedView() {
    var bundle = share.bundle;
    var tabs = allTabs();
    var shown = showAll ? tabs : tabs.slice(0, FIRST_ROWS);
    var expiry = share.expiresAt ? 'Shared until ' + new Date(share.expiresAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : 'Does not expire';
    var rows = shown.map(tabRow);
    if (tabs.length > shown.length) rows.push(el('li', { class: 'more num' }, [
      'and ' + (tabs.length - shown.length).toLocaleString('en') + ' more',
      el('button', { type: 'button', text: 'Show all', onclick: function () { showAll = true; render(); } })
    ]));
    if (tabs.length === 0) rows.push(el('li', { class: 'more', text: 'This space has no tabs.' }));
    return el('main', { class: 'wrap' }, [
      el('section', { class: 'head' }, [
        el('div', { class: 'tl' }, [el('h1', { title: bundle.title, tabindex: '-1', text: bundle.title || 'Shared space' })]),
        el('p', { class: 'meta num', text: tabs.length.toLocaleString('en') + (tabs.length === 1 ? ' tab · ' : ' tabs · ') + expiry }),
        actions(bundle.title || 'Shared space', tabs.length)
      ]),
      el('ul', { class: 'tabs', 'aria-label': 'Tabs in this space' }, rows),
      zeroKnowledgeNote()
    ]);
  }

  var VIEWS = {
    loading: loadingView,
    locked: passcodeView,
    unlocking: passcodeView,
    unlocked: unlockedView,
    expired: function () { return gate('clock', 'This link has expired', 'Ask the person who shared it for a new link.'); },
    revoked: function () { return gate('link', 'This link no longer works', 'It was turned off by the person who shared it, or it never existed.'); },
    missingkey: function () { return gate('alert', 'This link is missing its key', 'Copy the whole link, including the part after #, and open it again. The key never reaches our server, so we cannot fill it in.', [], true); },
    decryptfailed: function () { return gate('alert', 'This link could not be opened', 'The key in the link does not match this space. Check that the whole link was copied.', [], true); },
    offline: function () {
      return gate('alert', 'Could not load this space', 'The server did not answer. Check your connection and try again.', [el('div', { class: 'row' }, [el('button', { class: 'btn primary', type: 'button', text: 'Try again', onclick: load })])], true);
    }
  };

  function render(themeOnly) {
    var app = document.getElementById('app');
    if (!app) return;
    var color = view.name === 'unlocked' && share.bundle.spaces[0] && SPACE_COLORS.indexOf(share.bundle.spaces[0].color) >= 0 ? share.bundle.spaces[0].color : null;
    document.body.className = color ? 'c-' + color : '';
    document.title = view.name === 'unlocked' && share.bundle.title ? share.bundle.title + ' · Tabla' : 'Shared space · Tabla';
    // Redrawing replaces every node, and with it whatever had the keyboard focus. The focus is put
    // back on the same control (matched by data-focus), or on the heading when that control is
    // gone, so a keyboard user is never thrown back to the top of the page.
    var prevPc = themeOnly ? document.getElementById('pc') : null;
    var savedPc = prevPc ? { value: prevPc.value, start: prevPc.selectionStart, end: prevPc.selectionEnd, dir: prevPc.selectionDirection } : null;
    var active = document.activeElement;
    var had = focusOwed || (!!active && app.contains(active));
    var keep = active && active.getAttribute ? active.getAttribute('data-focus') : null;
    app.replaceChildren.apply(app, frameTop().concat([(VIEWS[view.name] || loadingView)(!!themeOnly)]));
    if (savedPc) {
      var nextPc = document.getElementById('pc');
      if (nextPc) {
        nextPc.value = savedPc.value;
        try { if (savedPc.start !== null && savedPc.end !== null) nextPc.setSelectionRange(savedPc.start, savedPc.end, savedPc.dir || undefined); } catch (e) { /* ignored */ }
      }
    }
    if (had) {
      var next = keep ? app.querySelector('[data-focus="' + keep + '"]:not([disabled])') : null;
      next = next || app.querySelector('h1');
      focusOwed = !next; // a view with nothing to focus (loading): the next one takes it
      if (next) next.focus();
    }
    if (cooldownTimer) { clearInterval(cooldownTimer); cooldownTimer = null; }
    if (view.until !== undefined && view.until > Date.now()) {
      cooldownTimer = setInterval(function () {
        var left = Math.ceil((view.until - Date.now()) / 1000);
        var note = document.getElementById('cool');
        if (left <= 0) { setView({ name: 'locked' }); return; }
        if (note) note.textContent = 'Too many tries. Try again in ' + formatCooldown(left) + '.';
      }, 1000);
    }
  }

  // ---- Server ----
  function open(data) {
    var key = keyFromHash();
    if (!key) return setView({ name: 'missingkey' });
    setView({ name: 'loading' });
    decrypt(data.shareId, data.ciphertext, key).then(function (bundle) {
      share = { bundle: bundle, expiresAt: data.expiresAt || null };
      setView({ name: 'unlocked' });
      askForExtension();
    }, function () { setView({ name: 'decryptfailed' }); });
  }

  function load() {
    setView({ name: 'loading' });
    if (!window.crypto || !crypto.subtle) return setView({ name: 'decryptfailed' });
    // The token is in the path; the key (location.hash) is never part of any request.
    fetch('/api/v1/public/shares/' + encodeURIComponent(token), { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' }).then(function (res) {
      if (res.status === 404) return setView({ name: 'revoked' });
      if (res.status === 410) return setView({ name: 'expired' });
      if (!res.ok) return setView({ name: 'offline' });
      return res.json().then(function (data) {
        if (data.locked) return setView(keyFromHash() ? { name: 'locked' } : { name: 'missingkey' });
        open(data);
      });
    }).catch(function () { setView({ name: 'offline' }); });
  }

  function unlock(passcode) {
    setView({ name: 'unlocking' });
    fetch('/s/' + encodeURIComponent(token) + '/unlock', { method: 'POST', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ passcode: passcode }) }).then(function (res) {
      if (res.status === 403) return setView({ name: 'locked', error: 'wrong' });
      if (res.status === 429) {
        var seconds = parseInt(res.headers.get('retry-after') || '600', 10);
        return setView({ name: 'locked', until: Date.now() + (seconds > 0 ? seconds : 600) * 1000 });
      }
      if (res.status === 404) return setView({ name: 'revoked' });
      if (res.status === 410) return setView({ name: 'expired' });
      if (!res.ok) return setView({ name: 'locked', error: 'network' });
      return res.json().then(open);
    }).catch(function () { setView({ name: 'locked', error: 'network' }); });
  }

  // ---- Import into Tabla (through the extension's content script) and the file fallback ----
  var importTimer = null;
  function askForExtension() {
    window.postMessage({ type: 'TABLA_SHARE_PING' }, location.origin);
    // Until Tabla's script answers, the page already offers the file. It is drawn again only when
    // an answer really arrives: redrawing on a timer would take the keyboard focus off the button.
  }
  window.addEventListener('message', function (event) {
    // Only this page's own window and origin: a frame or another site cannot fake an answer.
    if (event.source !== window || event.origin !== location.origin || !event.data || typeof event.data !== 'object') return;
    if (event.data.type === 'TABLA_SHARE_PONG') {
      if (!extension) { extension = true; if (view.name === 'unlocked') render(); }
    } else if (event.data.type === 'TABLA_IMPORT_RESULT' && importState === 'importing') {
      clearTimeout(importTimer);
      importState = event.data.ok ? 'imported' : 'failed';
      imported = event.data.ok && typeof event.data.tabCount === 'number' ? { tabCount: event.data.tabCount, skipped: Number(event.data.skipped) || 0 } : null;
      importNote = event.data.ok ? '' : String(event.data.message || '').slice(0, 300);
      render();
    }
  });

  function importIntoTabla() {
    if (!share || importState === 'importing') return;
    importState = 'importing';
    render();
    window.postMessage({ type: 'TABLA_IMPORT_SHARE', bundle: share.bundle }, location.origin);
    importTimer = setTimeout(function () {
      if (importState !== 'importing') return;
      importState = 'failed';
      importNote = 'Tabla did not answer. Download the file and import it in Settings → Backups and import.';
      render();
    }, IMPORT_WAIT_MS);
  }

  function download() {
    if (!share) return;
    var name = (share.bundle.title || 'shared-space').replace(/[^A-Za-z0-9 _-]+/g, ' ').trim().replace(/\s+/g, '-').slice(0, 60) || 'shared-space';
    var url = URL.createObjectURL(new Blob([JSON.stringify(share.bundle, null, 2)], { type: 'application/json' }));
    var a = el('a', { href: url, download: name + '.tabla-share.json' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', load); else load();
  // A key pasted into the address bar of an open page: try again with it.
  window.addEventListener('hashchange', function () { if (view.name === 'missingkey' || view.name === 'decryptfailed') load(); });
})();
