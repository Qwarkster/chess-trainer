/**
 * Non-Play routes for Wave 1B: honest placeholders for Wave 2 screens plus a
 * working Settings appearance panel (theme, 4 board themes, licences).
 */
import { h, icon, applyTheme, readStoredTheme, storeBoardTheme, readStoredBoardTheme, resolveBoardTheme, effectiveTheme, announce } from './ui.js';

const PLACEHOLDERS = {
  '/analyze': {
    icon: 'analyze',
    title: 'Analysis & review',
    text: 'Game review, engine lines, move grading and PGN export land in Wave 2. Finish a game on Play and it will be ready here.',
  },
  '/puzzles': {
    icon: 'puzzle',
    title: 'Puzzles',
    text: 'Tactics and endgames from the local CC0 puzzle set land in Wave 2, with hint, reveal and rating tracking.',
  },
  '/openings': {
    icon: 'openings',
    title: 'Openings',
    text: 'Offline CC0 opening names, the explorer and spaced-repetition repertoire drills land in Wave 2.',
  },
  '/library': {
    icon: 'library',
    title: 'Library',
    text: 'Saved games, PGN import and history land in Wave 2. Games played on Play will appear here automatically.',
  },
  '/tools': {
    icon: 'toolbox',
    title: 'Toolbox',
    text: 'Board editor, FEN/PGN tools, tablebase lookup and the progress report land in Wave 2.',
  },
};

export function mountDashboard(root, ctx) {
  const hero = h('section', { class: 'card hero-card' },
    h('div', { class: 'hero-copy' },
      h('span', { class: 'overline' }, 'STUDY AT YOUR OWN TEMPO'),
      h('h2', { class: 'hero-title' }, 'Play a quiet game against Stockfish 19'),
      h('p', { class: 'hero-text' }, 'Choose a strength tier, a time control and play with full keyboard and screen-reader support. Everything stays on this device.'),
      h('div', { class: 'hero-actions' },
        h('a', { class: 'btn btn--primary btn--lg', href: '#/play' }, icon('play', { size: 18 }), 'Play vs engine'),
        h('a', { class: 'btn btn--secondary btn--lg', href: '#/settings' }, icon('settings', { size: 18 }), 'Appearance & board'),
      ),
    ),
    h('div', { class: 'hero-art', 'aria-hidden': 'true' },
      h('div', { class: 'hero-mini-board' },
        ...Array.from({ length: 16 }, (_, i) => h('span', { class: `hero-mini-sq ${(Math.floor(i / 4) + (i % 4)) % 2 === 0 ? 'is-dark' : 'is-light'}` })),
      ),
    ),
  );
  const cards = h('div', { class: 'placeholder-grid' },
    h('section', { class: 'card placeholder-card' },
      h('span', { class: 'placeholder-icon' }, icon('grid', { size: 22 })),
      h('h2', null, 'Accessible 2D board'),
      h('p', null, 'A semantic grid with roving focus, arrow-key movement, Enter/Space moves, coordinates and shape cues for Contour and Tidal.'),
    ),
    h('section', { class: 'card placeholder-card' },
      h('span', { class: 'placeholder-icon' }, icon('cube', { size: 22 })),
      h('h2', null, 'Optional 3D view'),
      h('p', null, 'Tempo Monolith loads lazily when WebGL2 is available and falls back to the same 2D position, clocks and moves.'),
    ),
    h('section', { class: 'card placeholder-card' },
      h('span', { class: 'placeholder-icon' }, icon('library', { size: 22 })),
      h('h2', null, 'Wave 2 is on the way'),
      h('p', null, 'Analysis, puzzles, openings, library import and toolbox screens are specified in the plan and will plug into this shell.'),
    ),
  );
  root.append(h('div', { class: 'screen screen--dashboard' }, hero, cards));
  return () => {};
}

export function mountPlaceholder(path, root, ctx) {
  if (path === '/') return mountDashboard(root, ctx);
  if (path === '/settings') return mountSettings(root, ctx);
  const meta = PLACEHOLDERS[path] || PLACEHOLDERS['/tools'];
  root.append(h('div', { class: 'screen screen--placeholder' },
    h('section', { class: 'card empty-state-card' },
      h('span', { class: 'placeholder-icon placeholder-icon--lg' }, icon(meta.icon, { size: 28 })),
      h('h2', null, meta.title),
      h('p', null, meta.text),
      h('div', { class: 'empty-actions' },
        h('a', { class: 'btn btn--primary btn--lg', href: '#/play' }, icon('play', { size: 18 }), 'Go to Play'),
        h('a', { class: 'btn btn--secondary btn--lg', href: '#/' }, icon('home', { size: 18 }), 'Dashboard'),
      ),
    ),
  ));
  return () => {};
}

export function mountSettings(root, ctx) {
  const cleanups = [];
  const themesData = ctx.boardThemesData || { themes: {}, defaults: { dark: 'midnight', light: 'linen' } };
  const themeButtons = new Map();
  const boardButtons = new Map();

  const themeGroup = h('div', { class: 'segmented segmented--theme', role: 'group', 'aria-label': 'Colour theme' });
  for (const [value, label] of [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']]) {
    const btn = h('button', {
      type: 'button',
      class: 'segment-btn',
      'data-theme-choice': value,
      'aria-pressed': 'false',
      onclick: () => {
        const detail = applyTheme(value, { persist: true });
        syncTheme();
        announce(`Theme set to ${value === 'system' ? `system (${detail.effective})` : value}.`);
      },
    }, label);
    themeButtons.set(value, btn);
    themeGroup.append(btn);
  }

  function syncTheme() {
    const pref = readStoredTheme();
    for (const [value, btn] of themeButtons) btn.setAttribute('aria-pressed', value === pref ? 'true' : 'false');
    syncBoardCards();
  }

  const boardGrid = h('div', { class: 'board-theme-grid', role: 'group', 'aria-label': 'Board theme' });
  function syncBoardCards() {
    const effective = effectiveTheme(readStoredTheme());
    const current = resolveBoardTheme({ themesData, effective });
    for (const [name, btn] of boardButtons) {
      const pressed = name === current;
      btn.setAttribute('aria-pressed', pressed ? 'true' : 'false');
      btn.classList.toggle('is-active', pressed);
    }
  }
  for (const [name, theme] of Object.entries(themesData.themes || {})) {
    const swatches = h('span', { class: 'board-swatch', 'aria-hidden': 'true' });
    for (let i = 0; i < 16; i += 1) {
      const light = (Math.floor(i / 4) + (i % 4)) % 2 === 0;
      swatches.append(h('span', { class: 'board-swatch-sq', style: `background:${light ? theme.light : theme.dark}` }));
    }
    const btn = h('button', {
      type: 'button',
      class: 'board-theme-card',
      'data-board-theme': name,
      'aria-pressed': 'false',
      onclick: () => {
        storeBoardTheme(name);
        syncBoardCards();
        announce(`Board theme set to ${theme.name}.`);
      },
    },
    swatches,
    h('span', { class: 'board-theme-name' }, theme.name),
    h('span', { class: 'board-theme-kind' }, theme.kind),
    h('span', { class: 'board-theme-cue' }, theme.shapeCues ? 'Shape cues on' : 'Colour + ring cues'),
    );
    boardButtons.set(name, btn);
    boardGrid.append(btn);
  }

  const fontList = ['Merriweather (700, 900)', 'Montserrat (600, 700, 800)', 'Inter (400–700)', 'JetBrains Mono (400, 500)'];

  root.append(h('div', { class: 'screen screen--settings' },
    h('section', { class: 'card settings-card' },
      h('div', { class: 'card-head' }, icon('palette', { size: 20 }), h('h2', null, 'Appearance')),
      h('p', { class: 'settings-desc' }, 'System follows your operating system. Light and Dark apply immediately and persist on this device.'),
      h('div', { class: 'settings-row' }, h('span', { class: 'settings-label' }, 'Colour theme'), themeGroup),
    ),
    h('section', { class: 'card settings-card' },
      h('div', { class: 'card-head' }, icon('grid', { size: 20 }), h('h2', null, 'Board theme')),
      h('p', { class: 'settings-desc' }, 'Four original board themes. Contour and Tidal add shape cues so no state relies on colour alone.'),
      boardGrid,
    ),
    h('section', { class: 'card settings-card' },
      h('div', { class: 'card-head' }, icon('keyboard', { size: 20 }), h('h2', null, 'Accessibility')),
      h('ul', { class: 'settings-list' },
        h('li', null, 'Board is a semantic grid: arrow keys move focus, Enter or Space selects and moves, Escape clears.'),
        h('li', null, 'Focus ring is 3 px accent with a 2 px offset and is never removed.'),
        h('li', null, 'Reduced motion cross-fades in 120 ms with no flip transform or pulsing.'),
        h('li', null, 'Forced-colors mode keeps 2 px borders and keyboard operation.'),
        h('li', null, 'Contour and Tidal use brackets, rings, triangles and dashed frames alongside colour.'),
      ),
      h('div', { class: 'settings-row settings-row--buttons' },
        h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => ctx.showShortcuts?.() }, icon('keyboard', { size: 18 }), 'Open shortcuts sheet'),
        h('a', { class: 'btn btn--secondary', href: '#/play' }, icon('play', { size: 18 }), 'Try the Play screen'),
      ),
    ),
    h('section', { class: 'card settings-card' },
      h('div', { class: 'card-head' }, icon('info', { size: 20 }), h('h2', null, 'About & licences')),
      h('dl', { class: 'about-list' },
        h('div', null, h('dt', null, 'Application'), h('dd', null, 'Tempo (working title) · GPL-3.0-or-later')),
        h('div', null, h('dt', null, 'Rules'), h('dd', null, 'chess.js 1.4.0 · BSD-2-Clause (vendored locally)')),
        h('div', null, h('dt', null, '3D view'), h('dd', null, 'three.js 0.188.0 + GLTFLoader · MIT (vendored locally)')),
        h('div', null, h('dt', null, 'Engine'), h('dd', null, 'Stockfish 19 · GPL-3.0-or-later · separate UCI process, source at github.com/official-stockfish/Stockfish')),
        h('div', null, h('dt', null, 'Fonts'), h('dd', null, fontList.join(' · ') + ' · SIL OFL 1.1')),
        h('div', null, h('dt', null, 'Data & art'), h('dd', null, 'Local CC0 opening and puzzle data; original Tempo artwork and 3D models')),
        h('div', null, h('dt', null, 'Notice'), h('dd', null, 'Tempo is not affiliated with, endorsed by or sponsored by Chess.com or Lichess.')),
      ),
    ),
  ));

  syncTheme();
  const onTheme = () => syncTheme();
  window.addEventListener('tempo:theme', onTheme);
  cleanups.push(() => window.removeEventListener('tempo:theme', onTheme));
  return () => cleanups.forEach((fn) => fn());
}
