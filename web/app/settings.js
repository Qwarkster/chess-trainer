/**
 * Settings, Board & pieces, Play defaults, Accessibility, Data & backup,
 * Toolbox and About. Settings persist through PUT /api/settings and mirror
 * appearance preferences (theme, board theme, text scale) locally.
 */
import {
  h,
  icon,
  applyTheme,
  readStoredTheme,
  storeBoardTheme,
  readStoredBoardTheme,
  resolveBoardTheme,
  effectiveTheme,
  announce,
  toast,
} from './ui.js';
import { panel, segmentedControl, switchRow, selectField, ringGauge, noteRow, downloadText } from './wave2-ui.js';
import { STRENGTH_PRESETS, TIME_PRESETS, levelSummary } from './game-model.js';
import { formatBytes, relativeTime } from './wave2-model.js';

const DEFAULTS = {
  theme: 'system',
  accent: 'teal',
  boardTheme: 'midnight',
  coordinates: true,
  animateMoves: true,
  confirmResign: true,
  use3d: false,
  pieceScale: 92,
  highlightLegal: true,
  evalBar: true,
  coachHints: true,
  autoAnalyze: true,
  defaultLevel: { mode: 'skill', value: 8 },
  defaultTimeControl: '10+0',
  reducedMotion: false,
  colorblindCues: false,
  largeText: false,
  focusRings: true,
  sound: false,
};

const ACCENTS = [
  { value: 'teal', label: 'Teal' },
  { value: 'amber', label: 'Amber' },
  { value: 'violet', label: 'Violet' },
];

const SECTIONS = [
  { id: 'appearance', label: 'Appearance', icon: 'palette' },
  { id: 'board', label: 'Board & pieces', icon: 'grid' },
  { id: 'play', label: 'Play & engine', icon: 'play' },
  { id: 'accessibility', label: 'Accessibility', icon: 'eye' },
  { id: 'data', label: 'Data & backup', icon: 'history' },
  { id: 'toolbox', label: 'Toolbox', icon: 'toolbox' },
  { id: 'about', label: 'About', icon: 'info' },
];

export async function mountSettings(root, ctx) {
  const api = ctx.api;
  const themesData = ctx.boardThemesData || { themes: {}, defaults: { dark: 'midnight', light: 'linen' } };
  const cleanups = [];
  let settings = { ...DEFAULTS };
  let info = null;
  try {
    const payload = await api.getSettings();
    settings = { ...DEFAULTS, ...(payload?.settings || {}) };
  } catch {
    settings = { ...DEFAULTS };
  }
  try {
    info = await api.toolboxInfo();
  } catch {
    info = null;
  }
  settings.theme = ['system', 'light', 'dark'].includes(settings.theme) ? settings.theme : readStoredTheme();

  async function save(patch, message = null) {
    settings = { ...settings, ...patch };
    applyLocalSettings();
    try {
      await api.putSettings(patch);
      if (message) {
        toast(message, { kind: 'good', duration: 2600 });
        announce(message);
      }
    } catch (error) {
      toast(error?.message || 'Could not save that setting.', { kind: 'warn' });
    }
  }

  function applyLocalSettings() {
    document.documentElement.style.setProperty('--text-scale', settings.largeText ? '1.25' : '1');
    document.documentElement.dataset.reducedMotion = settings.reducedMotion ? 'true' : 'false';
    document.documentElement.dataset.accent = settings.accent || 'teal';
    document.documentElement.dataset.coords = settings.coordinates ? 'true' : 'false';
    document.documentElement.dataset.focusRings = settings.focusRings ? 'true' : 'false';
  }
  applyLocalSettings();

  const sectionEls = new Map();
  const navButtons = new Map();
  const nav = h('nav', { class: 'w2-settings-nav', 'aria-label': 'Settings sections' },
    ...SECTIONS.map((sec) => {
      const btn = h('button', {
        type: 'button',
        class: 'w2-settings-nav-btn',
        'data-section': sec.id,
        onclick: () => {
          sectionEls.get(sec.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          setActiveSection(sec.id);
        },
      }, icon(sec.icon, { size: 18 }), h('span', null, sec.label));
      navButtons.set(sec.id, btn);
      return btn;
    }),
  );
  function setActiveSection(id) {
    for (const [key, btn] of navButtons) {
      const active = key === id;
      btn.classList.toggle('is-active', active);
      if (active) btn.setAttribute('aria-current', 'true');
      else btn.removeAttribute('aria-current');
    }
  }
  setActiveSection('appearance');

  /* ---------------------------------------------------------- appearance */

  const themeControl = segmentedControl({
    label: 'Colour theme',
    options: [{ value: 'system', label: 'System' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }],
    value: settings.theme,
    onChange: (value) => {
      const detail = applyTheme(value, { persist: true });
      themeControl.setValue(value);
      announce(`Theme set to ${value === 'system' ? `system (${detail.effective})` : value}.`);
      save({ theme: value });
    },
  });
  themeControl.setValue(settings.theme);

  const accentRow = h('div', { class: 'w2-accent-row', role: 'group', 'aria-label': 'Accent colour' });
  const accentButtons = new Map();
  function syncAccents() {
    for (const [val, btn] of accentButtons) btn.setAttribute('aria-pressed', val === settings.accent ? 'true' : 'false');
  }
  for (const accent of ACCENTS) {
    const btn = h('button', {
      type: 'button',
      class: `w2-accent-swatch w2-accent-swatch--${accent.value}`,
      'aria-label': `${accent.label} accent`,
      title: `${accent.label} accent`,
      'aria-pressed': 'false',
      onclick: () => {
        settings = { ...settings, accent: accent.value };
        syncAccents();
        save({ accent: accent.value }, `Accent set to ${accent.label}.`);
      },
    });
    btn.setAttribute('aria-pressed', settings.accent === accent.value ? 'true' : 'false');
    accentButtons.set(accent.value, btn);
    accentRow.append(btn);
  }
  syncAccents();

  const boardGrid = h('div', { class: 'board-theme-grid', role: 'group', 'aria-label': 'Board theme' });
  const boardButtons = new Map();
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
        save({ boardTheme: name }, `Board theme set to ${theme.name}.`);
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
  syncBoardCards();

  const appearanceSection = panel({ title: 'Appearance', iconName: 'palette', desc: 'Theme, accent and board colours apply immediately and are stored with your profile.', className: 'settings-card' },
    h('div', { class: 'settings-row' }, h('span', { class: 'settings-label' }, 'Colour theme'), themeControl.el),
    h('div', { class: 'settings-row' }, h('span', { class: 'settings-label' }, 'Accent colour'), accentRow),
    h('div', { class: 'w2-subhead-row' }, h('h3', { class: 'w2-subhead' }, 'Board theme')),
    boardGrid,
    switchRow({ id: 'set-coordinates', label: 'Show board coordinates', checked: settings.coordinates, onChange: (value) => save({ coordinates: value }), hint: 'File and rank labels on every board.' }).el,
    switchRow({ id: 'set-animate', label: 'Animate piece moves', checked: settings.animateMoves, onChange: (value) => save({ animateMoves: value }), hint: 'Respects reduced motion.' }).el,
    switchRow({ id: 'set-confirm-resign', label: 'Confirm before resigning', checked: settings.confirmResign, onChange: (value) => save({ confirmResign: value }) }).el,
  );
  sectionEls.set('appearance', appearanceSection);

  /* ---------------------------------------------------------- board & pieces */

  const piecesStrip = h('div', { class: 'w2-piece-strip', role: 'img', 'aria-label': 'Preview of all twelve Tempo Geometric 2D pieces' },
    ...['wK', 'wQ', 'wR', 'wB', 'wN', 'wP', 'bK', 'bQ', 'bR', 'bB', 'bN', 'bP'].map((code) => h('img', {
      src: `/assets/pieces/2d/${code}.svg`,
      alt: '',
      width: '40',
      height: '40',
      draggable: 'false',
    })),
  );

  const scaleValue = h('span', { class: 'w2-range-value tnum' }, `${settings.pieceScale}%`);
  const scaleInput = h('input', {
    type: 'range',
    id: 'set-piece-scale',
    class: 'range',
    min: '70',
    max: '110',
    step: '2',
    value: String(settings.pieceScale),
    'aria-label': 'Piece size',
    'aria-valuetext': `${settings.pieceScale}% of square size`,
  });
  scaleInput.addEventListener('input', () => {
    const val = Number(scaleInput.value);
    scaleValue.textContent = `${val}%`;
    scaleInput.setAttribute('aria-valuetext', `${val}% of square size`);
    document.documentElement.style.setProperty('--piece-scale', String(val / 100));
  });
  scaleInput.addEventListener('change', () => save({ pieceScale: Number(scaleInput.value) }));

  const boardSection = panel({ title: 'Board & pieces', iconName: 'grid', desc: 'Tempo Geometric 2D pieces are original SVGs served from /assets; the 3D set is Tempo Monolith.', className: 'settings-card' },
    piecesStrip,
    switchRow({ id: 'set-use3d', label: 'Use 3D view when WebGL2 is available', checked: settings.use3d, onChange: (value) => save({ use3d: value }), hint: 'Falls back to the 2D board automatically on context loss.' }).el,
    h('div', { class: 'option-row w2-option-row' },
      h('label', { for: 'set-piece-scale', class: 'option-label' }, 'Piece size'),
      scaleInput,
      scaleValue,
    ),
    switchRow({ id: 'set-highlight', label: 'Highlight legal moves', checked: settings.highlightLegal, onChange: (value) => save({ highlightLegal: value }) }).el,
    noteRow('Tempo Monolith 3D set: 6 piece GLBs + board GLB, Y-up metres, ≤ 4,662 triangles per piece, one material per side. Loaded lazily only when 3D is enabled.', 'info'),
  );
  sectionEls.set('board', boardSection);

  /* ---------------------------------------------------------- play & engine */

  const levelSummaryText = levelSummary(settings.defaultLevel || DEFAULTS.defaultLevel);
  const levelSlider = h('input', {
    type: 'range',
    id: 'set-level',
    class: 'range',
    min: '0',
    max: '20',
    step: '1',
    value: String(settings.defaultLevel?.value ?? 8),
    'aria-label': 'Default opponent skill level',
    'aria-valuetext': levelSummaryText.meta,
  });
  const levelValue = h('span', { class: 'level-value tnum' }, levelSummaryText.title);
  levelSlider.addEventListener('input', () => {
    const next = { mode: 'skill', value: Number(levelSlider.value) };
    const summary = levelSummary(next);
    levelValue.textContent = summary.title;
    levelSlider.setAttribute('aria-valuetext', summary.meta);
  });
  levelSlider.addEventListener('change', () => save({ defaultLevel: { mode: 'skill', value: Number(levelSlider.value) } }, 'Default opponent saved.'));

  const timeChips = h('div', { class: 'w2-chip-row', role: 'group', 'aria-label': 'Default time control' });
  const timeButtons = new Map();
  function syncTimeChips() {
    for (const [id, btn] of timeButtons) btn.setAttribute('aria-pressed', id === settings.defaultTimeControl ? 'true' : 'false');
  }
  for (const tc of TIME_PRESETS) {
    const btn = h('button', {
      type: 'button',
      class: 'chip w2-toggle-chip',
      'data-time': tc.id,
      'aria-pressed': tc.id === settings.defaultTimeControl ? 'true' : 'false',
      onclick: () => {
        settings = { ...settings, defaultTimeControl: tc.id };
        syncTimeChips();
        save({ defaultTimeControl: tc.id }, `Default time control set to ${tc.label}.`);
      },
    }, tc.label);
    timeButtons.set(tc.id, btn);
    timeChips.append(btn);
  }
  syncTimeChips();

  const engineInfo = info?.engine || ctx.health?.engine || { name: 'Stockfish 19', threads: 1, hash_mb: 128 };
  const engineRows = [
    ['Engine', `${engineInfo.name || 'Stockfish 19'} · ${engineInfo.ok === false ? 'not ready' : 'ready'}`],
    ['Runtime', `${engineInfo.threads ?? 1} thread${(engineInfo.threads ?? 1) === 1 ? '' : 's'} · ${engineInfo.hash_mb ?? 128} MB hash · local UCI sidecar`],
    ['Licence', engineInfo.licence || 'GPL-3.0-or-later'],
    ['Worker nodes', String(engineInfo.workers ?? '1 worker node (local)')],
  ];

  const playSection = panel({ title: 'Play & engine defaults', iconName: 'play', desc: 'Defaults for new games. Strength tiers 1–8 use Skill Level; 1320–3190 Elo uses UCI_LimitStrength — engine scale, not FIDE.', className: 'settings-card' },
    h('div', { class: 'w2-slider-row' }, h('label', { for: 'set-level', class: 'option-label' }, 'Default opponent'), levelSlider, levelValue),
    h('div', { class: 'w2-subhead-row' }, h('h3', { class: 'w2-subhead' }, 'Default time control')),
    timeChips,
    h('dl', { class: 'w2-kv-list' }, ...engineRows.map(([k, v]) => h('div', { class: 'w2-kv' }, h('dt', null, k), h('dd', null, v)))),
    h('div', { class: 'w2-chip-row', role: 'group', 'aria-label': 'Strength presets (reference)' }, ...STRENGTH_PRESETS.map((p) => h('span', { class: 'chip chip--neutral' }, `${p.elo} Elo`))),
    switchRow({ id: 'set-evalbar', label: 'Show evaluation bar', checked: settings.evalBar, onChange: (value) => save({ evalBar: value }) }).el,
    switchRow({ id: 'set-coach', label: 'Coach hints', checked: settings.coachHints, onChange: (value) => save({ coachHints: value }) }).el,
    switchRow({ id: 'set-autoanalyze', label: 'Auto-analyze imported games', checked: settings.autoAnalyze, onChange: (value) => save({ autoAnalyze: value }) }).el,
  );
  sectionEls.set('play', playSection);

  /* ---------------------------------------------------------- accessibility */

  const a11ySection = panel({ title: 'Accessibility', iconName: 'eye', desc: 'Every switch persists and is announced. Focus rings are never removed.', className: 'settings-card' },
    switchRow({ id: 'set-reduced-motion', label: 'Reduced motion', checked: settings.reducedMotion, onChange: (value) => save({ reducedMotion: value }), hint: 'Cross-fade only, no flip transform or pulsing.' }).el,
    switchRow({ id: 'set-colorblind', label: 'Colourblind shape cues', checked: settings.colorblindCues, onChange: (value) => save({ colorblindCues: value }), hint: 'Corner brackets, dashed frames and check triangles in every board theme.' }).el,
    switchRow({ id: 'set-large-text', label: 'Large text (125%)', checked: settings.largeText, onChange: (value) => save({ largeText: value }) }).el,
    switchRow({ id: 'set-focus-rings', label: 'Always show focus rings', checked: settings.focusRings, onChange: (value) => save({ focusRings: value }) }).el,
    h('div', { class: 'settings-row settings-row--buttons' },
      h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => ctx.showShortcuts?.() }, icon('keyboard', { size: 18 }), 'Open shortcuts sheet'),
      h('a', { class: 'btn btn--secondary', href: '#/play' }, icon('play', { size: 18 }), 'Try the Play screen'),
    ),
    noteRow('Board themes pair colour with shapes (selection brackets, legal dot vs capture ring, check triangle, dashed last-move frame). Text meets at least 4.5:1 in light, dark and forced-colours modes.', 'info'),
  );
  sectionEls.set('accessibility', a11ySection);

  /* ---------------------------------------------------------- data & backup */

  const dataInfo = info?.data || null;
  const backupInfo = dataInfo?.backups || null;
  const dataSection = panel({ title: 'Data & backup', iconName: 'history', desc: 'Everything lives in local SQLite under the data directory; backups run daily on this host.', className: 'settings-card' },
    h('dl', { class: 'w2-kv-list' },
      h('div', { class: 'w2-kv' }, h('dt', null, 'Database'), h('dd', null, dataInfo ? `${formatBytes(dataInfo.db_bytes)} · ${dataInfo.journal_mode?.toUpperCase?.() || 'WAL'} · schema v${dataInfo.schema_version ?? 2}` : 'Local SQLite (mock mode)')),
      h('div', { class: 'w2-kv' }, h('dt', null, 'Data directory'), h('dd', null, dataInfo?.data_dir || '~/.local/share/chess-trainer/')),
      h('div', { class: 'w2-kv' }, h('dt', null, 'Last snapshot'), h('dd', null, backupInfo?.latest_snapshot ? `${relativeTime(backupInfo.latest_snapshot)} · verified` : 'Daily snapshot 02:00')),
      h('div', { class: 'w2-kv' }, h('dt', null, 'Snapshots kept'), h('dd', null, backupInfo ? `${backupInfo.snapshots} snapshots · ${backupInfo.pre_migration_backups} pre-migration` : 'Daily rotation')),
      h('div', { class: 'w2-kv' }, h('dt', null, 'Openings data'), h('dd', null, dataInfo ? (dataInfo.openings?.available ? 'CC0 chess-openings available offline' : 'Not installed') : 'CC0 chess-openings available offline')),
      h('div', { class: 'w2-kv' }, h('dt', null, 'Puzzles data'), h('dd', null, dataInfo ? (dataInfo.puzzles?.available ? 'Local CC0 puzzle set available' : 'Not installed') : 'Local CC0 puzzle set available')),
    ),
    h('div', { class: 'settings-row settings-row--buttons' },
      h('button', {
        type: 'button',
        class: 'btn btn--secondary',
        onclick: async () => {
          try {
            const games = await api.listGames({ limit: 200 });
            const chunks = [];
            for (const game of games.games.slice(0, 25)) {
              try {
                chunks.push(await api.exportPgn(game.id));
              } catch {
                /* skip unexportable game */
              }
            }
            if (!chunks.length) {
              toast('No games to export yet.', { kind: 'warn' });
              return;
            }
            downloadText('tempo-games.pgn', chunks.join('\n\n'), 'application/x-chess-pgn');
            toast(`Exported ${chunks.length} game${chunks.length === 1 ? '' : 's'} as PGN.`, { kind: 'good' });
          } catch (error) {
            toast(error?.message || 'Export failed.', { kind: 'bad' });
          }
        },
      }, icon('download', { size: 18 }), 'Export PGN'),
      h('button', {
        type: 'button',
        class: 'btn btn--secondary',
        onclick: async () => {
          try {
            const text = await api.exportProgress('json');
            downloadText('tempo-progress.json', text, 'application/json');
            toast('Progress exported as JSON.', { kind: 'good' });
          } catch (error) {
            toast(error?.message || 'Export failed.', { kind: 'bad' });
          }
        },
      }, icon('download', { size: 18 }), 'Progress JSON'),
      h('button', {
        type: 'button',
        class: 'btn btn--secondary',
        onclick: async () => {
          try {
            const text = await api.exportProgress('csv');
            downloadText('tempo-progress.csv', text, 'text/csv');
            toast('Progress exported as CSV.', { kind: 'good' });
          } catch (error) {
            toast(error?.message || 'Export failed.', { kind: 'bad' });
          }
        },
      }, icon('download', { size: 18 }), 'Progress CSV'),
    ),
    noteRow('Backups are verified VACUUM INTO snapshots created by the host timer at 02:00; restore steps live in docs/RUNBOOK.md.', 'info'),
  );
  sectionEls.set('data', dataSection);

  /* ---------------------------------------------------------- toolbox */

  const tiles = [
    { href: '#/tools?tool=editor', icon: 'grid', title: 'Board editor', text: 'Set up any position, side to move and castling rights.' },
    { href: '#/tools', icon: 'toolbox', title: 'FEN / PGN tools', text: 'Validate, normalise, convert and split PGN or FEN.' },
    { href: '#/tools?tool=tablebase', icon: 'crown', title: 'Tablebase lookup', text: 'Local ≤ 7 pieces · Lichess tablebase with engine fallback.' },
    { href: '#/openings', icon: 'openings', title: 'Opening explorer', text: 'Offline CC0 opening names · online stats optional.' },
  ];
  const toolboxSection = panel({ title: 'Toolbox', iconName: 'toolbox', desc: 'Quick tools for positions, games and endgames.', className: 'settings-card' },
    h('div', { class: 'w2-tile-grid' }, ...tiles.map((tile) => h('a', { class: 'w2-tile', href: tile.href },
      h('span', { class: 'w2-tile-icon' }, icon(tile.icon, { size: 22 })),
      h('span', { class: 'w2-tile-title' }, tile.title),
      h('span', { class: 'w2-tile-text' }, tile.text),
    ))),
  );
  sectionEls.set('toolbox', toolboxSection);

  /* ---------------------------------------------------------- about */

  const aboutData = info?.about || {
    name: 'Tempo',
    version: ctx.health?.version || '0.1.0',
    licence: 'GPL-3.0-or-later',
    engine: { name: 'Stockfish 19', licence: 'GPL-3.0-or-later', note: 'Separate local UCI process.' },
    data_sources: [
      { name: 'lichess-org/chess-openings', licence: 'CC0-1.0', usage: 'Offline opening names and ECO codes' },
      { name: 'Lichess puzzle database', licence: 'CC0-1.0', usage: 'Local tactics and endgames' },
    ],
    not_affiliated: 'Tempo is not affiliated with, endorsed by or sponsored by Chess.com or Lichess.',
  };
  const aboutSection = panel({ title: 'About & licences', iconName: 'info', desc: `${aboutData.name} ${aboutData.version} · ${aboutData.licence}`, className: 'settings-card' },
    h('dl', { class: 'about-list' },
      h('div', null, h('dt', null, 'Application'), h('dd', null, `Tempo ${aboutData.version} · ${aboutData.licence} — free software; distributed modifications keep the same licence.`)),
      h('div', null, h('dt', null, 'Rules'), h('dd', null, 'chess.js 1.4.0 · BSD-2-Clause (vendored locally at /vendor/chess.js/)')),
      h('div', null, h('dt', null, '3D view'), h('dd', null, 'three.js 0.188.0 + GLTFLoader · MIT (vendored locally at /vendor/three/)')),
      h('div', null, h('dt', null, 'Engine'), h('dd', null, `${aboutData.engine?.name || 'Stockfish 19'} · ${aboutData.engine?.licence || 'GPL-3.0-or-later'} · ${aboutData.engine?.note || 'separate UCI process'}`)),
      h('div', null, h('dt', null, 'Fonts'), h('dd', null, 'Merriweather, Montserrat, Inter, JetBrains Mono · SIL OFL 1.1 (licence texts under /fonts/licenses/)')),
      h('div', null, h('dt', null, 'Artwork & 3D'), h('dd', null, 'Original Tempo Geometric 2D pieces, board themes, icons, brand marks and Tempo Monolith 3D models · GPL-3.0-or-later')),
      ...(aboutData.data_sources || []).map((src) => h('div', null, h('dt', null, 'Data'), h('dd', null, `${src.name} · ${src.licence} · ${src.usage}`))),
      h('div', null, h('dt', null, 'Notice'), h('dd', null, aboutData.not_affiliated || 'Tempo is not affiliated with Chess.com or Lichess.')),
    ),
    noteRow('Full LICENSE and NOTICE ship with the source tree; every asset hash is in /assets/manifest.json and assets/provenance.json.', 'info'),
    h('div', { class: 'settings-row settings-row--buttons' },
      h('a', { class: 'btn btn--secondary', href: '#/about' }, icon('info', { size: 18 }), 'Open About page'),
      h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => ctx.showShortcuts?.() }, icon('keyboard', { size: 18 }), 'Keyboard shortcuts'),
    ),
  );
  sectionEls.set('about', aboutSection);

  /* ---------------------------------------------------------- assemble */

  const sectionsWrap = h('div', { class: 'w2-settings-sections' },
    sectionEls.get('appearance'),
    sectionEls.get('board'),
    sectionEls.get('play'),
    sectionEls.get('accessibility'),
    sectionEls.get('data'),
    sectionEls.get('toolbox'),
    sectionEls.get('about'),
  );

  root.append(h('div', { class: 'screen screen--settings screen--w2' },
    h('div', { class: 'w2-settings-layout' }, nav, sectionsWrap),
  ));

  const onTheme = () => {
    themeControl.setValue(readStoredTheme());
    syncBoardCards();
  };
  window.addEventListener('tempo:theme', onTheme);
  cleanups.push(() => window.removeEventListener('tempo:theme', onTheme));
  void ringGauge;
  void selectField;
  void readStoredBoardTheme;
  return () => {
    cleanups.forEach((fn) => fn());
    applyLocalSettings();
    document.documentElement.style.setProperty('--text-scale', '1');
    document.documentElement.dataset.reducedMotion = 'false';
    document.documentElement.dataset.accent = 'teal';
  };
}
