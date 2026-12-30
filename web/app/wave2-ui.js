/**
 * Shared presentational primitives for the Wave 2 screens (cards, fields,
 * switches, segmented controls, chips, mini boards, gauges, toasts helpers).
 * All text goes through text nodes; no dynamic innerHTML.
 */
import { h, svg, icon, announce, toast, openDialog } from './ui.js';
import { boardSquares, fenToPieces, pieceInfo, isLightSquare } from './board-model.js';
import { classificationInfo, resultMeta, ringGeometry } from './wave2-model.js';

export function panel({ title, iconName = null, action = null, desc = null, className = '', level = 2, id = null }, ...children) {
  const section = h('section', { class: `card w2-card ${className}`.trim(), ...(id ? { id } : {}) });
  const head = h('div', { class: 'card-head' });
  if (iconName) head.append(icon(iconName, { size: 20 }));
  head.append(h(`h${level}`, { class: 'card-title' }, title));
  if (action) {
    const wrap = h('div', { class: 'card-head-action' });
    wrap.append(action);
    head.append(wrap);
  }
  section.append(head);
  if (desc) section.append(h('p', { class: 'w2-desc' }, desc));
  if (children.length) section.append(h('div', { class: 'w2-card-body' }, ...children));
  return section;
}

export function emptyState({ iconName = 'info', title, text, actions = [] }) {
  return h('section', { class: 'card w2-empty' },
    h('span', { class: 'placeholder-icon placeholder-icon--lg' }, icon(iconName, { size: 28 })),
    h('h2', null, title),
    h('p', null, text),
    actions.length ? h('div', { class: 'empty-actions' }, ...actions) : null,
  );
}

export function fieldControl({
  id,
  label,
  value = '',
  placeholder = '',
  hint = '',
  error = null,
  type = 'text',
  className = '',
  inputMode = undefined,
  autocomplete = 'off',
  onInput = null,
  onKeydown = null,
  onEnter = null,
  ariaLabel = null,
}) {
  const input = h('input', {
    id,
    type,
    class: `text-input w2-input ${className}`.trim(),
    value: value ?? '',
    placeholder,
    autocomplete,
    spellcheck: 'false',
    ...(inputMode ? { inputmode: inputMode } : {}),
    ...(ariaLabel ? { 'aria-label': ariaLabel } : {}),
  });
  const note = h('p', { id: `${id}-note`, class: 'w2-hint' });
  const labelEl = h('label', { for: id }, label);
  const wrap = h('div', { class: 'field w2-field' }, labelEl, input);
  function setError(message) {
    if (message) {
      note.className = 'field-error w2-field-error';
      note.setAttribute('role', 'alert');
      note.textContent = message;
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', note.id);
      input.classList.add('has-error');
      if (!wrap.contains(note)) wrap.append(note);
    } else {
      note.className = 'w2-hint';
      note.removeAttribute('role');
      note.textContent = hint || '';
      input.removeAttribute('aria-invalid');
      if (hint) input.setAttribute('aria-describedby', note.id);
      else input.removeAttribute('aria-describedby');
      input.classList.remove('has-error');
    }
  }
  setError(error || null);
  input.addEventListener('input', () => onInput?.(input.value));
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && onEnter) {
      event.preventDefault();
      onEnter(input.value);
    }
    onKeydown?.(event);
  });
  return {
    el: wrap,
    input,
    note,
    setError,
    setValue(next) {
      input.value = next ?? '';
    },
    getValue() {
      return input.value;
    },
  };
}

export function selectField({ id, label, value, options = [], onChange = null, hint = '' }) {
  const select = h('select', { id, class: 'text-input w2-select' },
    ...options.map((opt) => h('option', { value: opt.value }, opt.label)));
  select.value = String(value);
  select.addEventListener('change', () => onChange?.(select.value));
  const wrap = h('div', { class: 'field w2-field' }, h('label', { for: id }, label), select);
  if (hint) wrap.append(h('p', { class: 'w2-hint' }, hint));
  return { el: wrap, select };
}

export function segmentedControl({ label, options = [], value, onChange = null, className = '' }) {
  const group = h('div', { class: `segmented w2-segmented ${className}`.trim(), role: 'group', 'aria-label': label });
  const buttons = new Map();
  const list = Array.isArray(options) ? options : Object.entries(options).map(([v, l]) => ({ value: v, label: l }));
  for (const opt of list) {
    const btn = h('button', {
      type: 'button',
      class: 'segment-btn',
      'data-value': opt.value,
      'aria-pressed': String(opt.value) === String(value) ? 'true' : 'false',
      onclick: () => {
        setValue(opt.value);
        onChange?.(opt.value);
      },
    }, opt.label);
    buttons.set(opt.value, btn);
    group.append(btn);
  }
  function setValue(next) {
    for (const [val, btn] of buttons) btn.setAttribute('aria-pressed', String(val) === String(next) ? 'true' : 'false');
  }
  return { el: group, setValue };
}

export function switchRow({ id, label, checked = false, onChange = null, hint = '', showState = false }) {
  const labelId = `switch-label-${id}`;
  const stateEl = showState ? h('span', { class: 'w2-switch-state' }, checked ? 'On' : 'Off') : null;
  const btn = h('button', {
    type: 'button',
    id,
    class: 'switch',
    role: 'switch',
    'aria-checked': checked ? 'true' : 'false',
    'aria-labelledby': labelId,
    ...(hint ? { 'aria-describedby': `${id}-hint` } : {}),
  }, h('span', { class: 'switch-knob' }));
  function setChecked(next, silent = false) {
    btn.setAttribute('aria-checked', next ? 'true' : 'false');
    if (stateEl) stateEl.textContent = next ? 'On' : 'Off';
    if (!silent) onChange?.(next);
  }
  btn.addEventListener('click', () => setChecked(btn.getAttribute('aria-checked') !== 'true'));
  const text = h('div', { class: 'w2-switch-text' },
    h('span', { class: 'option-label', id: labelId }, label),
    hint ? h('span', { class: 'w2-hint', id: `${id}-hint` }, hint) : null,
  );
  const el = h('div', { class: 'option-row w2-option-row' }, text, stateEl, btn);
  return { el, btn, setChecked };
}

export function classificationChip(key, classes = null, { withLabel = true } = {}) {
  const info = classificationInfo(key, classes);
  const chip = h('span', {
    class: 'w2-class-chip',
    'data-class': key || 'none',
    title: info.label,
  },
  h('span', { class: 'w2-class-glyph', 'aria-hidden': 'true' }, info.glyph),
  withLabel ? h('span', { class: 'w2-class-label' }, info.label) : null,
  );
  if (!withLabel) chip.setAttribute('aria-label', info.label);
  return chip;
}

export function resultChip(result) {
  const meta = resultMeta(result);
  return h('span', {
    class: `chip w2-result-chip ${meta.cls}`,
    'aria-label': `${meta.label} — ${meta.text}`,
  }, meta.label);
}

export function miniBoard(fen, { label = '', className = '', orientation = 'white' } = {}) {
  const pieces = fenToPieces(fen);
  const order = boardSquares(orientation);
  const grid = h('div', { class: `w2-mini-board ${className}`.trim(), 'aria-hidden': 'true' });
  for (const sq of order) {
    const cell = h('span', { class: `w2-mini-sq ${isLightSquare(sq) ? 'is-light' : 'is-dark'}` });
    const code = pieces[sq];
    if (code) {
      const info = pieceInfo(code);
      if (info) cell.append(h('img', { src: `/assets/pieces/2d/${info.file}.svg`, alt: '', draggable: 'false' }));
    }
    grid.append(cell);
  }
  if (!label) return grid;
  return h('div', { class: 'w2-mini-wrap' }, grid, h('span', { class: 'sr-only' }, label));
}

export function progressBar(value, max = 100, label = '') {
  const safeMax = Math.max(1, Number(max) || 1);
  const val = Math.max(0, Math.min(safeMax, Number(value) || 0));
  const pct = Math.round((val / safeMax) * 100);
  return h('div', {
    class: 'w2-progress',
    role: 'progressbar',
    'aria-label': label || 'Progress',
    'aria-valuemin': '0',
    'aria-valuemax': String(safeMax),
    'aria-valuenow': String(val),
    'aria-valuetext': `${val} of ${safeMax}${label ? ` ${label}` : ''}`,
  }, h('span', { class: 'w2-progress-fill', style: `width:${pct}%` }));
}

export function ringGauge(ratio, { label = 'Progress', text = '' } = {}) {
  const geo = ringGeometry(ratio, 24);
  const w = svg('svg', { viewBox: '0 0 64 64', width: 64, height: 64, 'aria-hidden': 'true', focusable: 'false' },
    svg('circle', { cx: 32, cy: 32, r: 24, class: 'w2-ring-track', fill: 'none', 'stroke-width': '6' }),
    svg('circle', {
      cx: 32, cy: 32, r: 24, class: 'w2-ring-fill', fill: 'none', 'stroke-width': '6', 'stroke-linecap': 'round',
      'stroke-dasharray': String(geo.circumference),
      'stroke-dashoffset': String(geo.offset),
      transform: 'rotate(-90 32 32)',
    }),
  );
  const center = h('span', { class: 'w2-ring-center', 'aria-hidden': 'true' }, text || `${geo.percent}%`);
  return h('div', {
    class: 'w2-ring',
    role: 'progressbar',
    'aria-label': label,
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-valuenow': String(geo.percent),
    'aria-valuetext': text || `${geo.percent}%`,
  }, w, center);
}

export function noteRow(note, kind = 'info') {
  const meta = {
    info: { icon: 'info', cls: 'is-info' },
    good: { icon: 'check', cls: 'is-good' },
    warn: { icon: 'info', cls: 'is-warn' },
    bad: { icon: 'x', cls: 'is-bad' },
  }[kind] || { icon: 'info', cls: 'is-info' };
  return h('div', { class: `w2-note ${meta.cls}` }, icon(meta.icon, { size: 18 }), h('span', null, note));
}

export function downloadText(filename, text, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename, style: 'display:none' });
  document.body.append(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 200);
}

function legacyCopy(text) {
  // navigator.clipboard is only available in secure contexts (localhost/HTTPS),
  // so LAN HTTP origins rely on this selection + execCommand fallback.
  const area = h('textarea', { class: 'copy-fallback', 'aria-hidden': 'true', readonly: true, tabindex: '-1' });
  area.value = text;
  area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;pointer-events:none;';
  document.body.append(area);
  let ok = false;
  try {
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    area.remove();
  }
  return ok;
}

export async function copyText(text, message = 'Copied to clipboard') {
  let ok = false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = false;
    }
  }
  if (!ok) ok = legacyCopy(String(text ?? ''));
  toast(ok ? message : 'Could not copy — select the text manually.', { kind: ok ? 'good' : 'warn', duration: 3200 });
  announce(ok ? message : 'Could not copy to the clipboard.');
  return ok;
}

export function confirmDialog({ title, description, confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false, onConfirm }) {
  let dialog = null;
  const footer = [
    h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => dialog?.close() }, cancelLabel),
    h('button', {
      type: 'button',
      class: `btn ${danger ? 'btn--danger' : 'btn--primary'}`,
      onclick: () => {
        dialog?.close();
        onConfirm?.();
      },
    }, confirmLabel),
  ];
  dialog = openDialog({ title, description, body: null, footer, initialFocus: danger ? '.btn--ghost' : '.btn--primary' });
  return dialog;
}

export function sectionHeading(title, text = null) {
  return h('div', { class: 'w2-section-head' }, h('h2', { class: 'w2-section-title' }, title), text ? h('p', { class: 'w2-section-sub' }, text) : null);
}

export function statTile({ label, value, sub = '', iconName = null, tone = 'neutral' }) {
  return h('div', { class: `w2-stat w2-stat--${tone}` },
    iconName ? h('span', { class: 'w2-stat-icon' }, icon(iconName, { size: 20 })) : null,
    h('span', { class: 'w2-stat-label' }, label),
    h('span', { class: 'w2-stat-value tnum' }, String(value)),
    sub ? h('span', { class: 'w2-stat-sub' }, sub) : null,
  );
}
