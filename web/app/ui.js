/**
 * Shared DOM, accessibility, theme and feedback primitives for Tempo.
 * All interpolated text goes through text nodes; no dynamic innerHTML.
 */

export const THEME_KEY = 'tempo.theme';
export const BOARD_THEME_KEY = 'tempo.boardTheme';

export function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  applyAttrs(node, attrs);
  appendChildren(node, children);
  return node;
}

export function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  appendChildren(node, children);
  return node;
}

function applyAttrs(node, attrs) {
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k === 'style') {
      if (typeof v === 'string') node.style.cssText = v;
      else Object.assign(node.style, v);
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k === 'text') node.textContent = v;
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, String(v));
  }
}

function appendChildren(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function clear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
  return node;
}

let iconSeq = 0;
export function icon(name, opts = {}) {
  const { size = 22, label = null, className = '' } = opts;
  const node = h('span', {
    class: `icon ${className}`.trim(),
    style: `--icon: url('/assets/icons/${name}.svg'); --icon-size: ${size}px;`,
  });
  if (label) {
    node.setAttribute('role', 'img');
    node.setAttribute('aria-label', label);
  } else {
    node.setAttribute('aria-hidden', 'true');
  }
  node.dataset.icon = name;
  void iconSeq;
  return node;
}

export function loadJson(url) {
  return fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' }).then((res) => {
    if (!res.ok) throw new Error(`Failed to load ${url} (${res.status})`);
    return res.json();
  });
}

/* ------------------------------------------------------------------ live regions */

export function announce(message, opts = {}) {
  const { assertive = false } = opts;
  const id = assertive ? 'live-assertive' : 'live-polite';
  const region = document.getElementById(id);
  if (!region) return;
  // Clear first so repeated identical strings are re-announced by screen readers.
  region.textContent = '';
  window.setTimeout(() => {
    region.textContent = String(message);
  }, 30);
}

/* ------------------------------------------------------------------ toasts */

const TOAST_ICON = { info: 'info', good: 'check', warn: 'info', bad: 'x' };

export function toast(message, opts = {}) {
  const { kind = 'info', duration = 6000, action = null } = opts;
  const region = document.getElementById('toasts');
  if (!region) return { dismiss() {} };
  let timer = null;
  let remaining = duration;
  let started = 0;
  const node = h('div', { class: `toast toast--${kind}`, role: 'status' });
  const text = h('span', { class: 'toast-msg' }, message);
  const closeBtn = h('button', {
    type: 'button',
    class: 'icon-btn toast-x',
    'aria-label': 'Dismiss notification',
    onclick: () => dismiss(),
  }, icon('x', { size: 16 }));
  node.append(icon(TOAST_ICON[kind] || 'info', { size: 18 }), text);
  if (action) {
    node.append(h('button', {
      type: 'button',
      class: 'toast-action',
      onclick: () => {
        action.onClick?.();
        dismiss();
      },
    }, action.label));
  }
  node.append(closeBtn);
  function dismiss() {
    if (timer) clearTimeout(timer);
    timer = null;
    node.remove();
  }
  function start() {
    if (duration <= 0) return;
    started = Date.now();
    timer = setTimeout(dismiss, remaining);
  }
  function pause() {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    remaining -= Date.now() - started;
  }
  function resume() {
    if (!timer && remaining > 0) start();
  }
  node.addEventListener('mouseenter', pause);
  node.addEventListener('mouseleave', resume);
  node.addEventListener('focusin', pause);
  node.addEventListener('focusout', (event) => {
    if (!node.contains(event.relatedTarget)) resume();
  });
  region.append(node);
  while (region.children.length > 4) region.firstElementChild.remove();
  start();
  return { dismiss };
}

/* ------------------------------------------------------------------ dialogs */

let dialogSeq = 0;

export function openDialog(config = {}) {
  const {
    title = '',
    description = '',
    body = null,
    role = 'dialog',
    className = '',
    dismissible = true,
    initialFocus = null,
    onClose = null,
    footer = null,
  } = config;
  const root = document.getElementById('dialog-root') || document.body;
  const previouslyFocused = document.activeElement;
  const seq = ++dialogSeq;
  const titleId = `dialog-title-${seq}`;
  const descId = description ? `dialog-desc-${seq}` : null;
  const overlay = h('div', { class: 'dialog-overlay' });
  const dialog = h('div', {
    class: `dialog ${className}`.trim(),
    role,
    'aria-modal': 'true',
    'aria-labelledby': titleId,
    ...(descId ? { 'aria-describedby': descId } : {}),
  });
  const head = h('div', { class: 'dialog-head' },
    h('h2', { id: titleId, class: 'dialog-title' }, title),
    dismissible
      ? h('button', {
        type: 'button',
        class: 'icon-btn dialog-x',
        'aria-label': 'Close dialog',
        onclick: () => close(),
      }, icon('x', { size: 18 }))
      : null,
  );
  const bodyEl = h('div', { class: 'dialog-body' });
  if (descId) bodyEl.append(h('p', { id: descId, class: 'dialog-desc' }, description));
  if (body) {
    if (Array.isArray(body)) bodyEl.append(...body);
    else bodyEl.append(body);
  }
  dialog.append(head, bodyEl);
  if (footer) dialog.append(h('div', { class: 'dialog-actions' }, footer));
  overlay.append(dialog);
  root.append(overlay);

  let closed = false;
  function focusables() {
    return [...dialog.querySelectorAll(
      'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
    )].filter((el) => el.getClientRects().length > 0 && window.getComputedStyle(el).visibility !== 'hidden');
  }
  function onKey(event) {
    if (event.key === 'Escape' && dismissible) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'Tab') {
      const list = focusables();
      if (!list.length) {
        event.preventDefault();
        return;
      }
      const first = list[0];
      const last = list[list.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    }
  }
  function onOverlayClick(event) {
    if (event.target === overlay && dismissible) close();
  }
  overlay.addEventListener('mousedown', onOverlayClick);
  document.addEventListener('keydown', onKey, true);

  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    if (typeof onClose === 'function') onClose();
    if (previouslyFocused && typeof previouslyFocused.focus === 'function' && document.contains(previouslyFocused)) {
      try {
        previouslyFocused.focus();
      } catch {
        /* element no longer focusable */
      }
    }
  }

  window.requestAnimationFrame(() => {
    let target = null;
    if (initialFocus) {
      target = typeof initialFocus === 'string'
        ? dialog.querySelector(initialFocus)
        : initialFocus;
    }
    if (!target) target = focusables()[0] || dialog;
    if (target && typeof target.focus === 'function') target.focus();
  });

  return { overlay, dialog, body: bodyEl, close };
}

/* ------------------------------------------------------------------ routing params */

export function readParams() {
  const params = new URLSearchParams(window.location.search);
  const hash = window.location.hash || '';
  const qIndex = hash.indexOf('?');
  if (qIndex >= 0) {
    const hashParams = new URLSearchParams(hash.slice(qIndex + 1));
    for (const [k, v] of hashParams.entries()) params.set(k, v);
  }
  return params;
}

export function readRoute() {
  const raw = window.location.hash || '';
  let path = '';
  if (raw.startsWith('#/')) path = raw.slice(1).split('?')[0];
  else {
    const p = window.location.pathname || '/';
    if (p !== '/' && p !== '/index.html') path = p;
    else path = '/';
  }
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  const map = {
    '/dashboard': '/',
    '/': '/',
  };
  return { path: map[path] || path || '/', params: readParams() };
}

export function navigate(path, params = null) {
  let hash = `#${path}`;
  if (params) {
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v == null || v === false) continue;
      search.set(k, String(v));
    }
    const qs = search.toString();
    if (qs) hash += `?${qs}`;
  }
  if (window.location.hash === hash) {
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else {
    window.location.hash = hash;
  }
}

/* ------------------------------------------------------------------ theme */

export function readStoredTheme() {
  try {
    const value = window.localStorage.getItem(THEME_KEY);
    return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
  } catch {
    return 'system';
  }
}

export function effectiveTheme(pref = 'system') {
  if (pref === 'light' || pref === 'dark') return pref;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyTheme(pref = 'system', opts = {}) {
  const { persist = false } = opts;
  const root = document.documentElement;
  if (pref === 'light' || pref === 'dark') {
    root.dataset.theme = pref;
    root.style.colorScheme = pref;
  } else {
    delete root.dataset.theme;
    root.style.colorScheme = 'light dark';
  }
  if (persist) {
    try {
      window.localStorage.setItem(THEME_KEY, pref);
    } catch {
      /* storage unavailable */
    }
  }
  const detail = { pref, effective: effectiveTheme(pref) };
  window.dispatchEvent(new CustomEvent('tempo:theme', { detail }));
  return detail;
}

export function readStoredBoardTheme() {
  try {
    return window.localStorage.getItem(BOARD_THEME_KEY);
  } catch {
    return null;
  }
}

export function storeBoardTheme(name) {
  try {
    if (name) window.localStorage.setItem(BOARD_THEME_KEY, name);
    else window.localStorage.removeItem(BOARD_THEME_KEY);
  } catch {
    /* storage unavailable */
  }
}

export function resolveBoardTheme({ requested = null, themesData = null, effective = 'dark' } = {}) {
  const themes = themesData?.themes || {};
  const defaults = themesData?.defaults || { dark: 'midnight', light: 'linen' };
  if (requested && themes[requested]) return requested;
  const stored = readStoredBoardTheme();
  if (stored && themes[stored]) return stored;
  const fallback = effective === 'light' ? defaults.light : defaults.dark;
  return themes[fallback] ? fallback : Object.keys(themes)[0] || 'midnight';
}

export function debounce(fn, ms = 120) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}
