/**
 * App chrome for Tempo: desktop sidebar (232 px), top bar (80 px), mobile
 * header + bottom tab bar (66 px), engine status chip, theme toggle, command
 * palette, shortcuts sheet.
 */
import {
  h,
  icon,
  announce,
  openDialog,
  applyTheme,
  effectiveTheme,
  readStoredTheme,
  navigate,
  clear,
} from './ui.js';

export const NAV_STUDY = [
  { path: '/', label: 'Dashboard', icon: 'home' },
  { path: '/play', label: 'Play', icon: 'play' },
  { path: '/analyze', label: 'Analyze', icon: 'analyze' },
  { path: '/puzzles', label: 'Puzzles', icon: 'puzzle' },
  { path: '/openings', label: 'Openings', icon: 'openings' },
  { path: '/library', label: 'Library', icon: 'library' },
];

export const NAV_WORKSPACE = [
  { path: '/tools', label: 'Toolbox', icon: 'toolbox' },
  { path: '/settings', label: 'Settings', icon: 'settings' },
  { path: '/about', label: 'About', icon: 'info' },
];

export const MOBILE_TABS = [
  { path: '/', label: 'Home', icon: 'home' },
  { path: '/play', label: 'Play', icon: 'play' },
  { path: '/puzzles', label: 'Puzzles', icon: 'puzzle' },
  { path: '/openings', label: 'Openings', icon: 'openings' },
  { path: '/library', label: 'Library', icon: 'library' },
];

export const ROUTE_META = {
  '/': { title: 'Dashboard', subtitle: 'Your local chess study workspace' },
  '/play': { title: 'Play vs engine', subtitle: 'Friendly, unrated game against Stockfish 19' },
  '/analyze': { title: 'Analyze', subtitle: 'Review a game with engine lines and move grading' },
  '/puzzles': { title: 'Puzzles', subtitle: 'Tactics and endgames from the local CC0 set' },
  '/openings': { title: 'Openings', subtitle: 'Offline opening names, explorer and repertoire' },
  '/library': { title: 'Library', subtitle: 'Saved games, PGN import and history' },
  '/tools': { title: 'Toolbox', subtitle: 'FEN, PGN, tablebase and board editor tools' },
  '/settings': { title: 'Settings', subtitle: 'Appearance, board, accessibility and licences' },
  '/about': { title: 'About', subtitle: 'Version, licences, data provenance and notices' },
};

const DESTINATION_BY_KEY = ['/', '/play', '/analyze', '/puzzles', '/openings', '/library', '/tools'];

function engineDisplay(info) {
  const engine = info?.engine || { ok: false, state: 'starting', name: 'Stockfish 19', detail: '' };
  const state = engine.state || (engine.ok ? 'ready' : 'starting');
  const name = engine.name || 'Stockfish 19';
  if (state === 'ready') {
    return { state: 'ready', chip: `${name} · Ready`, card: `Engine ready · local`, dot: 'good', detail: engine.detail || 'Engine ready' };
  }
  if (state === 'paused') {
    return { state: 'paused', chip: 'Engine paused', card: 'Engine paused', dot: 'warn', detail: engine.detail || 'Engine is paused' };
  }
  if (state === 'error') {
    return { state: 'error', chip: 'Engine error', card: 'Engine error · restart', dot: 'bad', detail: engine.detail || 'Engine stopped unexpectedly' };
  }
  return { state: 'starting', chip: 'Engine starting…', card: 'Starting engine…', dot: 'warn', detail: engine.detail || 'Engine is starting' };
}

function navLink(item, activePath, className = 'nav-item') {
  const active = item.path === activePath;
  return h('a', {
    class: `${className}${active ? ' is-active' : ''}`,
    href: `#${item.path}`,
    'aria-label': item.label,
    ...(active ? { 'aria-current': 'page' } : {}),
  }, icon(item.icon, { size: 22 }), h('span', { class: 'nav-label' }, item.label));
}

export function buildShell({ activePath = '/', title, subtitle, engineInfo = null, keyboardMap = null, showMock = false } = {}) {
  const meta = ROUTE_META[activePath] || { title: 'Tempo', subtitle: 'Local chess study' };
  const pageTitle = title || meta.title;
  const pageSub = subtitle || meta.subtitle;
  const listeners = [];
  const shellEl = h('div', { class: 'app-shell' });

  const logo = h('a', { class: 'brand', href: '#/', 'aria-label': 'Tempo — home' },
    h('img', { class: 'brand-mark', src: '/assets/brand/tempo-mark.svg', alt: '', width: '40', height: '40' }),
    h('span', { class: 'brand-word' }, 'tempo'),
  );

  const sidebar = h('aside', { class: 'app-sidebar', 'aria-label': 'Primary navigation' },
    h('div', { class: 'sidebar-top' }, logo, h('span', { class: 'sidebar-ver' }, 'LOCAL · LAN')),
    h('p', { class: 'sidebar-group', id: 'nav-study-label' }, 'STUDY'),
    h('nav', { class: 'sidebar-nav', 'aria-labelledby': 'nav-study-label' }, NAV_STUDY.map((item) => navLink(item, activePath))),
    h('p', { class: 'sidebar-group', id: 'nav-work-label' }, 'WORKSPACE'),
    h('nav', { class: 'sidebar-nav', 'aria-labelledby': 'nav-work-label' }, NAV_WORKSPACE.map((item) => navLink(item, activePath))),
  );

  const engineCardTitle = h('span', { class: 'side-engine-card-title' }, 'Stockfish 19');
  const engineCardSub = h('span', { class: 'side-engine-card-sub' }, 'Engine ready · local');
  const engineCardDot = h('span', { class: 'side-engine-card-dot' });
  const engineCard = h('div', { class: 'side-engine-card' },
    h('span', { class: 'side-engine-card-icon' }, engineCardDot),
    h('div', { class: 'side-engine-card-text' }, engineCardTitle, engineCardSub),
    h('div', { class: 'side-engine-card-line' }),
    h('p', { class: 'side-engine-card-meta' }, 'LAN · local server'),
    h('p', { class: 'side-engine-card-meta side-engine-card-meta--faint' }, 'SQLite · daily backup 02:00'),
  );
  sidebar.append(
    engineCard,
    h('div', { class: 'profile-row' },
      h('span', { class: 'avatar avatar--accent', 'aria-hidden': 'true' }, 'S'),
      h('div', { class: 'profile-text' },
        h('span', { class: 'profile-name' }, 'Study profile'),
        h('span', { class: 'profile-sub' }, 'On this device'),
      ),
    ),
  );

  const topTitle = h('h1', { class: 'page-title' }, pageTitle);
  const topSub = h('p', { class: 'page-subtitle' }, pageSub);
  const engineChipText = h('span', { class: 'engine-chip-text' }, 'Engine starting…');
  const engineChipDot = h('span', { class: 'engine-chip-dot' });
  const engineChip = h('div', {
    class: 'engine-chip',
    role: 'status',
    'aria-live': 'polite',
    title: 'Engine status',
  }, engineChipDot, engineChipText);

  const themeBtn = h('button', {
    type: 'button',
    class: 'icon-btn topbar-action',
    'aria-label': 'Switch to light theme',
    title: 'Toggle light or dark theme',
  }, icon('sun', { size: 20 }));

  const searchBtn = h('button', {
    type: 'button',
    class: 'search-btn',
    'aria-label': 'Open command palette',
    title: 'Search or jump to (Ctrl or Cmd + K)',
  }, icon('search', { size: 18 }), h('span', { class: 'search-label' }, 'Search or jump to…'), h('kbd', { class: 'search-kbd' }, '⌘K'));

  const avatar = h('a', {
    class: 'avatar avatar--link',
    href: '#/settings',
    'aria-label': 'Study profile — open settings',
    title: 'Study profile',
  }, 'S');

  const topbar = h('header', { class: 'app-topbar', role: 'banner' },
    h('div', { class: 'topbar-title' }, topTitle, topSub),
    h('div', { class: 'topbar-actions' }, searchBtn, engineChip, themeBtn, avatar),
  );

  const main = h('main', { id: 'main-content', class: 'app-content', tabindex: '-1' });
  const frame = h('div', { class: 'app-frame' }, topbar, main);

  const mobileHeader = h('header', { class: 'mobile-header', role: 'banner' },
    logo,
    h('h1', { class: 'mobile-title' }, pageTitle),
    h('a', { class: 'icon-btn mobile-settings', href: '#/settings', 'aria-label': 'Open settings' }, icon('settings', { size: 20 })),
  );

  const mobileTabbar = h('nav', { class: 'mobile-tabbar', 'aria-label': 'Primary mobile navigation' },
    MOBILE_TABS.map((item) => {
      const active = item.path === activePath;
      return h('a', {
        class: `mobile-tab${active ? ' is-active' : ''}`,
        href: `#${item.path}`,
        ...(active ? { 'aria-current': 'page' } : {}),
      }, icon(item.icon, { size: 22 }), h('span', { class: 'mobile-tab-label' }, item.label));
    }),
  );

  shellEl.append(sidebar, frame, mobileHeader, mobileTabbar);

  /* ---------------------------------------------------------- engine display */

  function setEngine(info) {
    const display = engineDisplay(info);
    engineChip.classList.remove('state-ready', 'state-starting', 'state-paused', 'state-error');
    engineChip.classList.add(`state-${display.state}`);
    engineChipDot.className = `engine-chip-dot dot-${display.dot}`;
    engineChipText.textContent = display.chip;
    engineChip.title = `${display.detail}. Local engine status.`;
    engineCard.classList.remove('state-ready', 'state-starting', 'state-paused', 'state-error');
    engineCard.classList.add(`state-${display.state}`);
    engineCardDot.className = `side-engine-card-dot dot-${display.dot}`;
    engineCardSub.textContent = display.card;
    if (showMock) engineCardMetaMock(true);
  }

  let mockNote = null;
  function engineCardMetaMock(enabled) {
    if (enabled && !mockNote) {
      mockNote = h('p', { class: 'side-engine-card-mock' }, 'Mock API · network layer');
      engineCard.append(mockNote);
    } else if (!enabled && mockNote) {
      mockNote.remove();
      mockNote = null;
    }
  }

  function setSubtitle(text) {
    topSub.textContent = text;
  }

  function setTitle(text) {
    topTitle.textContent = text;
  }

  /* ---------------------------------------------------------- theme toggle */

  function syncThemeButton() {
    const effective = effectiveTheme(readStoredTheme());
    const next = effective === 'dark' ? 'light' : 'dark';
    const iconWrap = themeBtn.querySelector('.icon');
    if (iconWrap) {
      iconWrap.style.setProperty('--icon', `url('/assets/icons/${effective === 'dark' ? 'sun' : 'moon'}.svg')`);
      iconWrap.dataset.icon = effective === 'dark' ? 'sun' : 'moon';
    }
    themeBtn.setAttribute('aria-label', `Switch to ${next} theme`);
    themeBtn.title = `Switch to ${next} theme`;
  }

  function toggleTheme() {
    const next = effectiveTheme(readStoredTheme()) === 'dark' ? 'light' : 'dark';
    const detail = applyTheme(next, { persist: true });
    syncThemeButton();
    announce(`Theme changed to ${detail.effective}.`);
  }
  themeBtn.addEventListener('click', toggleTheme);
  syncThemeButton();
  const onThemeEvent = () => syncThemeButton();
  window.addEventListener('tempo:theme', onThemeEvent);
  listeners.push(() => window.removeEventListener('tempo:theme', onThemeEvent));

  /* ---------------------------------------------------------- palette + shortcuts */

  function shortcutRows() {
    const sections = [];
    const globalMap = keyboardMap?.global || {
      Tab: 'move focus', 'Shift+Tab': 'move focus backwards', 'Cmd/Ctrl+K': 'command palette',
      '1-7': 'jump to Dashboard/Play/Analyze/Puzzles/Openings/Library/Toolbox', '?': 'shortcuts sheet', Esc: 'close/clear',
    };
    const boardMap = keyboardMap?.board || {
      'Arrow keys': 'roving focus across squares', 'Enter/Space': 'select piece then move to highlighted square',
      U: 'takeback', H: 'hint', F: 'flip board', R: 'resign (confirm)', 'N/P': 'next/previous move (analysis)', '[ / ]': 'ply step',
    };
    const puzzleMap = keyboardMap?.puzzle || {
      H: 'hint', S: 'show solution', Enter: 'next puzzle', R: 'retry', Esc: 'end session',
    };
    const titles = { puzzle: 'Puzzles' };
    const extraMaps = Object.entries(keyboardMap || {})
      .filter(([name]) => !['global', 'board', 'puzzle'].includes(name) && name !== 'schema')
      .map(([name, map]) => [titles[name] || name.charAt(0).toUpperCase() + name.slice(1), map]);
    for (const [name, map] of [['Global', globalMap], ['Board & Play', boardMap], ['Puzzles', puzzleMap], ...extraMaps]) {
      const rows = Object.entries(map).map(([key, desc]) => h('tr', {},
        h('th', { scope: 'row' }, h('kbd', null, key)),
        h('td', null, desc),
      ));
      sections.push(h('section', { class: 'shortcut-group' },
        h('h3', null, name),
        h('table', { class: 'shortcut-table' }, h('tbody', null, rows)),
      ));
    }
    return sections;
  }

  function showShortcuts() {
    openDialog({
      title: 'Keyboard shortcuts',
      description: 'Every action has a keyboard path. Press ? outside a text field, or open this sheet from the command palette (Ctrl/Cmd + K) or Settings → Accessibility. Shortcuts are ignored while typing in a field.',
      body: h('div', { class: 'shortcut-list' }, shortcutRows()),
      className: 'shortcuts-dialog',
    });
  }

  function openCommandPalette() {
    const items = [
      ...NAV_STUDY.map((n) => ({ label: `Go to ${n.label}`, hint: n.path === '/' ? 'Home' : n.label, path: n.path })),
      ...NAV_WORKSPACE.map((n) => ({ label: `Go to ${n.label}`, hint: n.label, path: n.path })),
      { label: 'Toggle light or dark theme', hint: 'Appearance', action: toggleTheme },
      { label: 'Keyboard shortcuts', hint: '?', action: showShortcuts },
      { label: 'Play vs engine — start a new game', hint: 'Play', path: '/play' },
      { label: 'Analyse latest game', hint: 'Analyze', path: '/analyze' },
      { label: 'Start a tactics puzzle', hint: 'Puzzles', path: '/puzzles' },
      { label: 'Start endgame drills', hint: 'Puzzles', path: '/puzzles?mode=endgames' },
      { label: 'Practise a custom FEN', hint: 'Puzzles', path: '/puzzles?mode=custom' },
      { label: 'Drill opening repertoire', hint: 'Openings', path: '/openings' },
      { label: 'Open board editor', hint: 'Toolbox', path: '/tools?tool=editor' },
      { label: 'Tablebase lookup', hint: 'Toolbox', path: '/tools?tool=tablebase' },
      { label: 'Import games to library', hint: 'Library', path: '/library' },
      { label: 'About Tempo', hint: 'About', path: '/about' },
    ];
    const input = h('input', {
      type: 'search',
      class: 'palette-input',
      placeholder: 'Jump to a screen or action…',
      role: 'combobox',
      'aria-expanded': 'true',
      'aria-controls': 'palette-listbox',
      'aria-autocomplete': 'list',
      'aria-label': 'Search or jump to',
      autocomplete: 'off',
    });
    const listbox = h('ul', { id: 'palette-listbox', class: 'palette-list', role: 'listbox', 'aria-label': 'Commands' });
    let filtered = items;
    let activeIndex = 0;
    let dialog = null;

    function renderList() {
      clear(listbox);
      filtered.forEach((item, index) => {
        const option = h('li', {
          id: `palette-option-${index}`,
          class: `palette-option${index === activeIndex ? ' is-active' : ''}`,
          role: 'option',
          'aria-selected': index === activeIndex ? 'true' : 'false',
        }, h('span', { class: 'palette-option-label' }, item.label), h('span', { class: 'palette-option-hint' }, item.hint || ''));
        option.addEventListener('mousedown', (event) => {
          event.preventDefault();
          run(item);
        });
        listbox.append(option);
      });
      if (!filtered.length) {
        listbox.append(h('li', { class: 'palette-empty', role: 'option', 'aria-selected': 'false' }, 'No matches. Try “Play”, “Settings” or “theme”.'));
      }
      input.setAttribute('aria-activedescendant', filtered.length ? `palette-option-${activeIndex}` : '');
    }

    function run(item) {
      if (!item) return;
      dialog?.close();
      if (item.path) navigate(item.path);
      else if (item.action) item.action();
    }

    function onInput() {
      const query = input.value.trim().toLowerCase();
      filtered = items.filter((item) => `${item.label} ${item.hint || ''}`.toLowerCase().includes(query));
      activeIndex = 0;
      renderList();
    }
    input.addEventListener('input', onInput);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        activeIndex = Math.min(filtered.length - 1, activeIndex + 1);
        renderList();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        activeIndex = Math.max(0, activeIndex - 1);
        renderList();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        run(filtered[activeIndex]);
      }
    });
    renderList();
    dialog = openDialog({
      title: 'Command palette',
      body: h('div', { class: 'palette' }, input, listbox),
      className: 'palette-dialog',
      initialFocus: input,
    });
  }
  searchBtn.addEventListener('click', openCommandPalette);

  /* ---------------------------------------------------------- global keys */

  function isTypingTarget(target) {
    if (!target || !(target instanceof Element)) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  function onKeyDown(event) {
    const dialogOpen = Boolean(document.querySelector('.dialog-overlay'));
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (!dialogOpen) openCommandPalette();
      return;
    }
    if (dialogOpen || isTypingTarget(event.target) || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === '?') {
      event.preventDefault();
      showShortcuts();
      return;
    }
    if (/^[1-7]$/.test(event.key)) {
      const destination = DESTINATION_BY_KEY[Number(event.key) - 1];
      if (destination) {
        event.preventDefault();
        navigate(destination);
      }
    }
  }
  document.addEventListener('keydown', onKeyDown);
  listeners.push(() => document.removeEventListener('keydown', onKeyDown));

  setEngine(engineInfo);

  function destroy() {
    for (const off of listeners) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
  }

  return { el: shellEl, main, setEngine, setSubtitle, setTitle, toggleTheme, openCommandPalette, showShortcuts, destroy };
}
