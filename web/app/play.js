/**
 * Play vs engine screen for Tempo (Wave 1B).
 *
 * Server contract: brief §7.1 GET /healthz and POST /api/engine/play, with the
 * network-layer mock from api.js used until the real endpoints land. Rules and
 * move generation come from vendored chess.js; the board adapter never
 * implements chess rules itself.
 */
import { Chess } from '../vendor/chess.js/chess.js';
import {
  h,
  svg,
  icon,
  clear,
  announce,
  toast,
  openDialog,
  navigate,
  resolveBoardTheme,
  effectiveTheme,
  readStoredTheme,
  readStoredBoardTheme,
  loadJson,
} from './ui.js';
import { Board2D } from './board2d.js';
import { Board3D, webgl2Available } from './board3d.js';
import { formatEval, evalToWinProb, evalSummary, pieceInfo, PIECE_NAMES } from './board-model.js';
import {
  STRENGTH_PRESETS,
  DEFAULT_LEVEL,
  clampLevel,
  levelSummary,
  presetIsActive,
  TIME_PRESETS,
  DEFAULT_TIME_CONTROL,
  categoryForTime,
  customTimeControl,
  timeControlNote,
  createClocks,
  timeControlApi,
  formatClock,
  clockState,
  tickClock,
  addIncrement,
  DEMO_SAN,
  DEMO_FEN,
  DEMO_EVALS_CP,
  DEMO_LAST_MOVE,
  DEMO_SELECTED,
  DEMO_HINT,
  DEMO_CLOCKS,
  DEMO_SUBTITLE,
  resultForChess,
  resignResult,
  flagResult,
} from './game-model.js';

const CATEGORY_LABEL = { bullet: 'Bullet', blitz: 'Blitz', rapid: 'Rapid', classical: 'Classical' };
const CATEGORY_DEFAULT = { bullet: '3+0', blitz: '10+0', rapid: '15+10', classical: '30+20' };
const ENGINE_COLOR = 'b';
const USER_COLOR = 'w';
const DIRS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

function emptyWarned() {
  return { w: { 60: false, 10: false }, b: { 60: false, 10: false } };
}

function findKingSquare(chess, color) {
  const board = chess.board();
  for (let row = 0; row < board.length; row += 1) {
    for (let col = 0; col < board[row].length; col += 1) {
      const piece = board[row][col];
      if (piece && piece.type === 'k' && piece.color === color) {
        return `${DIRS[col]}${8 - row}`;
      }
    }
  }
  return null;
}

function moveScoreForMove(move) {
  if (!move) return null;
  if (move.san.includes('#')) {
    return move.color === 'w' ? 10000 : -10000;
  }
  if (move.san.includes('+')) return move.color === 'w' ? 80 : -80;
  if (move.capture) return move.color === 'w' ? 120 : -120;
  return move.color === 'w' ? 15 : -15;
}

function normalizeScore(score, moverColor) {
  if (!score) return null;
  if (score.type === 'mate') {
    const value = Number(score.value) || 0;
    const whiteMate = moverColor === 'w' ? value : -value;
    return { cp: whiteMate > 0 ? 8000 : -8000, mate: whiteMate };
  }
  const cp = Number(score.value) || 0;
  return { cp: moverColor === 'w' ? cp : -cp, mate: null };
}

function moveEvalText(ev) {
  if (!ev) return '—';
  if (ev.mate != null) return formatEval(ev);
  const pawns = ev.cp / 100;
  if (Math.abs(pawns) < 0.05) return '0.0';
  return `${pawns > 0 ? '' : '-'}${Math.abs(pawns).toFixed(1)}`;
}

function tcSummary(tc) {
  return `${tc.label} ${CATEGORY_LABEL[tc.category] || tc.category}`;
}

function isTyping(eventTarget) {
  if (!eventTarget || !(eventTarget instanceof Element)) return false;
  const tag = eventTarget.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || eventTarget.isContentEditable;
}

export async function mountPlay(root, ctx) {
  const { api, params } = ctx;
  const themesData = ctx.boardThemesData || (await loadJson('/data/board-themes.json'));
  const scenario = params.get('scenario');
  const demo = params.get('demo') === '1' || scenario === 'promotion';
  const want3d = params.get('view') === '3d';
  const focusParam = params.get('focus');
  const paramBoard = params.get('board');

  const state = {
    api,
    generation: 0,
    chess: new Chess(),
    startFen: new Chess().fen(),
    moves: [],
    level: { ...DEFAULT_LEVEL },
    timeControl: { ...DEFAULT_TIME_CONTROL },
    clocks: createClocks(DEFAULT_TIME_CONTROL),
    warned: emptyWarned(),
    clockStarted: false,
    options: { evalBar: true, hints: true, takebackEnabled: true, takebackLimit: 3, takebackLeft: 3 },
    lastMove: null,
    checkSquare: null,
    eval: { cp: 0, mate: null },
    hint: null,
    result: null,
    status: 'playing',
    health: null,
    engine: { ok: false, state: 'starting', name: 'Stockfish 19', threads: null, hash_mb: null, detail: '' },
    engineError: null,
    view: '2d',
    isDemo: false,
    demoTouched: false,
    stats3d: null,
    cameraPreset: 'white',
    threeLoading: false,
    sheetOpen: false,
    orientation: 'white',
    boardThemeName: 'midnight',
    moveEvalRows: new Map(),
  };

  let disposed = false;
  let board2d = null;
  let board3d = null;
  let resultDialog = null;
  let sheetLastFocus = null;
  let clockLast = performance.now();
  let boardFocusSquare = focusParam || 'e2';

  /* -------------------------------------------------------------- build DOM */

  const screen = h('div', { class: 'play-screen', dataset: { view: '2d' } });

  const banner = h('div', { class: 'play-banner', role: 'status', 'aria-live': 'polite', hidden: true });

  // Player strips
  function buildStrip(kind) {
    const isOpponent = kind === 'opponent';
    const avatar = h('span', { class: `strip-avatar ${isOpponent ? 'strip-avatar--opp' : 'strip-avatar--me'}`, 'aria-hidden': 'true' }, isOpponent ? 'S' : 'S');
    const name = h('span', { class: 'strip-name' }, isOpponent ? 'Stockfish 19' : 'Study profile');
    const meta = h('span', { class: 'strip-meta' }, isOpponent ? 'Club · Skill 8 · approx. 1800 Elo' : 'White · your move');
    const chip = h('span', { class: `chip chip--neutral strip-chip` });
    const chipIcon = icon(isOpponent ? 'bolt' : 'undo', { size: 14 });
    const chipText = h('span', { class: 'strip-chip-text' }, isOpponent ? 'Engine · ready' : 'Takeback · 3 left');
    chip.append(chipIcon, chipText);
    const clock = h('span', { class: 'clock', role: 'timer' }, isOpponent ? '09:42' : '10:00');
    const clockNote = h('span', { class: 'clock-note', hidden: true }, '');
    const clockWrap = h('div', { class: 'clock-wrap' }, clock, clockNote);
    const textWrap = h('div', { class: 'strip-text' }, name, meta);
    const el = h('div', { class: `player-strip player-strip--${kind}` }, avatar, textWrap, chip, clockWrap);
    return { el, name, meta, chip, chipIcon, chipText, clock, clockNote };
  }
  const oppStrip = buildStrip('opponent');
  const meStrip = buildStrip('me');

  // Eval bar
  const evalFill = h('div', { class: 'eval-fill' });
  const evalLabel = h('span', { class: 'eval-label' }, '0.0');
  const evalBar = h('div', {
    class: 'eval-bar',
    role: 'progressbar',
    'aria-label': 'Evaluation bar (White share)',
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-valuenow': '50',
    'aria-valuetext': 'Evaluation 0.0, roughly equal',
  }, evalFill);
  const evalWrap = h('div', { class: 'eval-wrap' }, evalLabel, evalBar);

  // Board stack
  const board2dMount = h('div', { class: 'board2d-mount' });
  const canvas3d = h('canvas', { class: 'board3d-canvas', hidden: true, 'aria-hidden': 'true', tabindex: '-1' });
  const overlay3d = svg('svg', { class: 'board3d-overlay', 'aria-hidden': 'true' });
  const hudFps = h('span', { class: 'hud-chip' }, '— fps');
  const hudDraws = h('span', { class: 'hud-chip' }, '— draw calls');
  const cameraButtons = new Map();
  const hudCamera = h('div', { class: 'hud-camera', role: 'group', 'aria-label': '3D camera presets' },
    [['white', 'White'], ['black', 'Black'], ['top', 'Top'], ['free', 'Free']].map(([preset, label]) => {
      const btn = h('button', {
        type: 'button',
        class: 'hud-btn',
        'data-camera': preset,
        'aria-pressed': preset === 'white' ? 'true' : 'false',
        onclick: () => {
          if (board3d) board3d.setCameraPreset(preset);
        },
      }, label);
      cameraButtons.set(preset, btn);
      return btn;
    }),
  );
  const hud = h('div', { class: 'board3d-hud', hidden: true, 'aria-hidden': 'false' },
    h('div', { class: 'hud-chips' }, hudFps, hudDraws),
    hudCamera,
  );
  const boardStack = h('div', { class: 'board-stack' }, board2dMount, canvas3d, overlay3d, hud);
  const boardRow = h('div', { class: 'board-row' }, evalWrap, boardStack);

  // Coach hint bar
  const coachIcon = icon('hint', { size: 20 });
  const coachText = h('span', { class: 'coach-text' }, 'Coach: select a piece to see legal moves, or ask for a hint.');
  const coachChipIcon = icon('hint', { size: 14 });
  const coachChipText = h('span', null, 'Hint · on');
  const coachChip = h('span', { class: 'chip chip--accent coach-chip' }, coachChipIcon, coachChipText);
  const coachBar = h('div', { class: 'coach-hint' }, coachIcon, coachText, coachChip);

  // Toolbar
  function toolbarButton(label, iconName, kind, onClick, extra = {}) {
    const btn = h('button', {
      type: 'button',
      class: `btn btn--${kind} toolbar-btn ${extra.className || ''}`.trim(),
      onclick: onClick,
      ...extra.attrs,
    }, icon(iconName, { size: 18 }), h('span', { class: 'btn-label' }, label));
    return btn;
  }
  const newGameBtn = toolbarButton('New game', 'plus', 'secondary', () => requestNewGame(), { className: 'tb-desktop', attrs: { title: 'Start a new game' } });
  const hintBtn = toolbarButton('Hint', 'hint', 'soft', () => requestHint(), { attrs: { title: 'Hint (H)' } });
  const takebackBtn = toolbarButton('Takeback', 'undo', 'secondary', () => takeback(), { attrs: { title: 'Takeback (U)' } });
  const flipBtn = toolbarButton('Flip', 'flip', 'secondary', () => board2d?.flip(), { attrs: { title: 'Flip board (F)' } });
  const threeDBtn = toolbarButton('3D', 'cube', 'secondary', () => toggle3D(), { className: 'tb-desktop', attrs: { title: 'Toggle 3D view', 'aria-pressed': 'false', 'aria-label': '3D view' } });
  const resignBtn = toolbarButton('Resign', 'flag', 'ghost', () => requestResign(), { className: 'tb-desktop', attrs: { title: 'Resign (R)' } });
  const analyzeBtn = toolbarButton('Analyze game', 'analyze', 'primary', () => goAnalyze(), { className: 'tb-desktop', attrs: {} });
  const menuBtn = toolbarButton('Menu', 'more', 'secondary', () => openSheet(), { className: 'tb-mobile' });
  const toolbar = h('div', { class: 'board-toolbar', role: 'toolbar', 'aria-label': 'Board actions' },
    newGameBtn, hintBtn, takebackBtn, flipBtn, threeDBtn, resignBtn, analyzeBtn, menuBtn);

  const viewNote = h('div', { class: 'view-note', role: 'status', hidden: true });

  const budgetCard = h('section', { class: 'card budget-card', hidden: true, 'aria-label': '3D rendering budget' },
    h('div', { class: 'card-head' }, icon('cube', { size: 20 }), h('h2', null, '3D budget')),
    h('dl', { class: 'budget-list' },
      h('div', null, h('dt', null, 'Renderer'), h('dd', { 'data-budget': 'renderer' }, 'WebGL2 · three.js 0.188.0')),
      h('div', null, h('dt', null, 'Pieces'), h('dd', { 'data-budget': 'pieces' }, '0')),
      h('div', null, h('dt', null, 'Draw calls'), h('dd', { 'data-budget': 'draws' }, '— / 48')),
      h('div', null, h('dt', null, 'Frame rate'), h('dd', { 'data-budget': 'fps' }, '— fps')),
      h('div', null, h('dt', null, 'Camera'), h('dd', { 'data-budget': 'camera' }, 'White')),
    ),
    h('p', { class: 'budget-note' }, 'Drag to orbit · pinch or scroll to zoom · tap a square to move.'),
  );

  const boardCol = h('section', { class: 'board-col', 'aria-label': 'Board and game controls' },
    oppStrip.el, boardRow, coachBar, meStrip.el, toolbar, viewNote, budgetCard,
  );

  /* -------------------------------------------------------------- right panel */

  function cardHead(title, iconName, right = null) {
    return h('div', { class: 'card-head' },
      icon(iconName, { size: 20 }),
      h('h2', { class: 'card-title' }, title),
      right || null,
    );
  }

  // Engine opponent card
  const engineAdvancedBtn = h('button', {
    type: 'button',
    class: 'link-btn card-head-action',
    'aria-expanded': 'false',
    'aria-controls': 'engine-advanced',
    onclick: () => {
      const expanded = engineAdvancedBtn.getAttribute('aria-expanded') === 'true';
      engineAdvancedBtn.setAttribute('aria-expanded', expanded ? 'false' : 'true');
      engineAdvancedPanel.hidden = expanded;
    },
  }, 'Advanced');
  const engineAdvancedPanel = h('p', { id: 'engine-advanced', class: 'engine-advanced', hidden: true }, '');

  const modeSkillBtn = h('button', { type: 'button', class: 'segment-btn', 'aria-pressed': 'false', onclick: () => setMode('skill') }, 'Skill level');
  const modeEloBtn = h('button', { type: 'button', class: 'segment-btn', 'aria-pressed': 'false', onclick: () => setMode('elo') }, 'Elo target');
  const modeSeg = h('div', { class: 'segmented', role: 'group', 'aria-label': 'Strength mode' }, modeSkillBtn, modeEloBtn);
  const levelValue = h('span', { class: 'level-value' }, 'Skill 8 · Club');
  const levelApprox = h('span', { class: 'level-approx' }, 'approx. 1800 Elo');
  const levelSlider = h('input', {
    type: 'range',
    class: 'range',
    min: '0',
    max: '20',
    step: '1',
    value: '8',
    'aria-label': 'Engine strength',
  });
  levelSlider.addEventListener('input', () => {
    const value = Number(levelSlider.value);
    state.level = clampLevel({ mode: state.level.mode, value });
    renderPanel();
    renderStrips();
  });
  const rangeMin = h('span', { class: 'range-label' }, 'Beginner');
  const rangeMid = h('span', { class: 'range-label range-label--mid' }, 'Club');
  const rangeMax = h('span', { class: 'range-label range-label--max' }, 'Max');
  const presetButtons = STRENGTH_PRESETS.map((preset) => h('button', {
    type: 'button',
    class: 'preset-btn',
    'data-preset': String(preset.elo),
    'aria-pressed': 'false',
    onclick: () => {
      state.level = clampLevel({ mode: preset.mode, value: preset.value });
      renderPanel();
      renderStrips();
      announce(`Engine strength set to ${preset.elo}.`);
    },
  }, String(preset.elo)));
  const engineNote = h('p', { class: 'card-note' },
    'Tiers 1–8 use Skill Level; 1320–3190 Elo uses UCI_LimitStrength. Labels are engine-scale, not FIDE.');

  const engineCard = h('section', { class: 'card engine-card', 'aria-labelledby': 'engine-card-title' },
    cardHead('Engine opponent', 'cube', engineAdvancedBtn),
    modeSeg,
    h('div', { class: 'level-row' }, levelValue, levelApprox),
    levelSlider,
    h('div', { class: 'range-labels' }, rangeMin, rangeMid, rangeMax),
    h('div', { class: 'preset-row' }, presetButtons),
    engineNote,
    engineAdvancedPanel,
  );

  // Time control card
  const customBtn = h('button', {
    type: 'button',
    class: 'link-btn card-head-action',
    onclick: () => openCustomTimeDialog(),
  }, 'Custom');
  const categoryButtons = new Map();
  const categorySeg = h('div', { class: 'segmented', role: 'group', 'aria-label': 'Time control category' },
    ['bullet', 'blitz', 'rapid', 'classical'].map((cat) => {
      const btn = h('button', {
        type: 'button',
        class: 'segment-btn',
        'data-category': cat,
        'aria-pressed': 'false',
        onclick: () => {
          const defaultId = CATEGORY_DEFAULT[cat];
          const preset = TIME_PRESETS.find((p) => p.id === defaultId) || customTimeControl(30, 20);
          applyTimeControl(preset);
        },
      }, CATEGORY_LABEL[cat]);
      categoryButtons.set(cat, btn);
      return btn;
    }),
  );
  const timePresetButtons = TIME_PRESETS.slice(0, 4).map((preset) => h('button', {
    type: 'button',
    class: 'time-preset',
    'data-time': preset.id,
    'aria-pressed': 'false',
    onclick: () => applyTimeControl(preset),
  },
  h('span', { class: 'time-preset-label' }, preset.label),
  h('span', { class: 'time-preset-sub' }, CATEGORY_LABEL[preset.category])));
  const timeNote = h('p', { class: 'card-note' }, timeControlNote(DEFAULT_TIME_CONTROL));
  const timeCard = h('section', { class: 'card time-card', 'aria-labelledby': 'time-card-title' },
    cardHead('Time control', 'clock', customBtn),
    categorySeg,
    h('div', { class: 'time-preset-row' }, timePresetButtons),
    timeNote,
  );

  // Game options card
  function buildSwitch(labelText, initial, onChange) {
    const labelId = `switch-label-${Math.random().toString(36).slice(2, 8)}`;
    const label = h('span', { class: 'option-label', id: labelId }, labelText);
    const btn = h('button', {
      type: 'button',
      class: 'switch',
      role: 'switch',
      'aria-checked': initial ? 'true' : 'false',
      'aria-labelledby': labelId,
      onclick: () => {
        const next = btn.getAttribute('aria-checked') !== 'true';
        btn.setAttribute('aria-checked', next ? 'true' : 'false');
        onChange(next);
      },
    }, h('span', { class: 'switch-knob' }));
    const row = h('div', { class: 'option-row' }, label, btn);
    return { row, label, btn };
  }
  const evalToggle = buildSwitch('Show evaluation bar', true, (on) => {
    state.options.evalBar = on;
    renderOptions();
    renderEval();
    announce(on ? 'Evaluation bar shown.' : 'Evaluation bar hidden.');
  });
  const hintToggle = buildSwitch('Coach hints', true, (on) => {
    state.options.hints = on;
    if (!on) state.hint = null;
    renderAll();
    syncBoards();
    announce(on ? 'Coach hints on.' : 'Coach hints off.');
  });
  const takebackToggle = buildSwitch('Allow takeback (3 left)', true, (on) => {
    state.options.takebackEnabled = on;
    renderOptions();
    renderToolbar();
    renderStrips();
    announce(on ? 'Takeback enabled.' : 'Takeback disabled.');
  });
  const optionsCard = h('section', { class: 'card options-card', 'aria-labelledby': 'options-card-title' },
    cardHead('Game options', 'settings'),
    evalToggle.row,
    hintToggle.row,
    takebackToggle.row,
  );

  // Move list card
  const copyPgnBtn = h('button', { type: 'button', class: 'link-btn card-head-action', onclick: () => copyPgn() }, 'Copy PGN');
  const movesBody = h('tbody');
  const movesScroll = h('div', { class: 'moves-scroll', tabindex: '0', 'aria-label': 'Move list scroll area' },
    h('table', { class: 'moves-table' },
      h('caption', { class: 'sr-only' }, 'Move list with evaluations'),
      h('thead', null,
        h('tr', null,
          h('th', { scope: 'col', class: 'mv-num' }, '#'),
          h('th', { scope: 'col' }, 'White'),
          h('th', { scope: 'col' }, 'Black'),
          h('th', { scope: 'col', class: 'mv-eval' }, 'Eval'),
        ),
      ),
      movesBody,
    ),
  );
  const movesFoot = h('p', { class: 'moves-foot' }, '0 moves · PGN auto-saved locally');
  const movesCard = h('section', { class: 'card moves-card', 'aria-labelledby': 'moves-card-title' },
    cardHead('Move list', 'history', copyPgnBtn),
    movesScroll,
    movesFoot,
  );

  const sheetHead = h('div', { class: 'sheet-head' },
    h('button', { type: 'button', class: 'sheet-handle', 'aria-label': 'Close game controls', onclick: () => closeSheet() }, h('span', { class: 'sheet-handle-bar' })),
    h('h2', { class: 'sheet-title' }, 'Game controls'),
    h('button', { type: 'button', class: 'icon-btn sheet-close', 'aria-label': 'Close game controls', onclick: () => closeSheet() }, icon('x', { size: 18 })),
  );
  const sheetMobileActions = h('div', { class: 'sheet-mobile-actions' },
    h('button', { type: 'button', class: 'btn btn--secondary btn--lg', onclick: () => requestNewGame() }, icon('plus', { size: 18 }), 'New game'),
    h('button', { type: 'button', class: 'btn btn--secondary btn--lg', onclick: () => requestResign() }, icon('flag', { size: 18 }), 'Resign'),
    h('button', { type: 'button', class: 'btn btn--primary btn--lg', onclick: () => goAnalyze() }, icon('analyze', { size: 18 }), 'Analyze game'),
  );
  const sheet3DRow = buildSwitch('3D view (WebGL2)', false, (on) => {
    if (on) enable3D();
    else disable3D();
  });
  sheet3DRow.row.classList.add('sheet-only');

  const panel = h('aside', { class: 'play-panel', 'aria-label': 'Game setup and moves' },
    sheetHead,
    sheetMobileActions,
    engineCard,
    timeCard,
    optionsCard,
    sheet3DRow.row,
    movesCard,
  );

  const grid = h('div', { class: 'play-grid' }, boardCol, panel);

  // Mobile compact sheet (in flow above the tab bar)
  const compactTitle = h('span', { class: 'compact-title' }, 'Engine · Club (Skill 8)');
  const compactChip = h('span', { class: 'chip chip--accent compact-chip' }, '10+0 Blitz');
  const compactMeta = h('span', { class: 'compact-meta' }, 'approx. 1800 Elo · 1 thread · 128 MB');
  const compactEval = buildSwitch('Eval bar', true, (on) => {
    state.options.evalBar = on;
    renderOptions();
    renderEval();
  });
  const compactHints = buildSwitch('Hints', true, (on) => {
    state.options.hints = on;
    if (!on) state.hint = null;
    renderAll();
    syncBoards();
  });
  const compactChange = h('button', { type: 'button', class: 'link-btn compact-change', onclick: () => openSheet() }, 'Change');
  const compactSheet = h('section', { class: 'mobile-sheet', 'aria-label': 'Game controls summary' },
    h('span', { class: 'compact-handle', 'aria-hidden': 'true' }),
    h('div', { class: 'compact-row' }, compactTitle, compactChip),
    h('span', { class: 'compact-meta-line' }, compactMeta),
    h('div', { class: 'compact-options' },
      compactEval.row,
      compactHints.row,
      compactChange,
    ),
  );
  const sheetBackdrop = h('div', { class: 'sheet-backdrop', hidden: true, onclick: () => closeSheet() });

  screen.append(banner, grid, compactSheet, sheetBackdrop);
  clear(root).append(screen);

  /* -------------------------------------------------------------- board init */

  async function initialiseGame() {
    state.chess = new Chess();
    state.moves = [];
    state.lastMove = null;
    state.checkSquare = null;
    state.hint = null;
    state.eval = { cp: 0, mate: null };
    state.result = null;
    state.movesEvalRows = new Map();
    state.clockStarted = false;
    state.warned = emptyWarned();
    state.isDemo = false;
    state.demoTouched = false;

    if (scenario === 'promotion') {
      state.startFen = '8/1P4k1/8/8/8/8/6K1/8 w - - 0 1';
      state.chess.load(state.startFen);
      state.clocks = createClocks(state.timeControl);
      state.timeControl = { ...DEFAULT_TIME_CONTROL };
      state.clocks = createClocks(state.timeControl);
    } else if (demo) {
      state.startFen = new Chess().fen();
      for (let i = 0; i < DEMO_SAN.length; i += 1) {
        const move = state.chess.move(DEMO_SAN[i]);
        const cp = DEMO_EVALS_CP[Math.floor(i / 2)] ?? 0;
        state.moves.push({
          ply: i + 1,
          uci: `${move.from}${move.to}${move.promotion || ''}`,
          san: move.san,
          from: move.from,
          to: move.to,
          piece: move.piece,
          color: move.color,
          fenBefore: '',
          fenAfter: '',
          eval: { cp, mate: null },
        });
      }
      state.isDemo = true;
      state.lastMove = { ...DEMO_LAST_MOVE };
      state.eval = { cp: DEMO_EVALS_CP[DEMO_EVALS_CP.length - 1], mate: null };
      state.hint = { ...DEMO_HINT };
      state.clocks = { ...DEMO_CLOCKS };
      state.clockStarted = false;
      state.moves = state.moves.map((m) => ({
        ...m,
        fenBefore: state.chess.fen(),
        fenAfter: state.chess.fen(),
      }));
    } else {
      state.startFen = state.chess.fen();
      state.timeControl = { ...state.timeControl };
      state.clocks = createClocks(state.timeControl);
    }
    state.orientation = 'white';
  }

  const health = ctx.health || (await api.getHealth());
  applyHealth(health);
  applyEngineStatusFromHealth();
  await initialiseGame();

  const initialBoardTheme = resolveBoardTheme({
    requested: paramBoard || readStoredBoardTheme(),
    themesData,
    effective: effectiveTheme(readStoredTheme()),
  });
  state.boardThemeName = initialBoardTheme;

  board2d = new Board2D(board2dMount, {
    orientation: state.orientation,
    theme: state.boardThemeName,
    themesData,
    pieceBase: '/assets/pieces/2d/',
    interactive: false,
    getLegalMoves: (square) => legalMovesFor(square),
    onMove: (move) => handleUserMove(move),
    onSelect: () => {
      syncBoards();
      updateDebug();
    },
    onFocusChange: () => {
      syncBoards();
    },
    onFlip: (orientation) => {
      state.orientation = orientation;
      renderEval();
      if (state.view === '3d' && board3d) {
        board3d.setCameraPreset(orientation === 'white' ? 'white' : 'black');
      }
      syncBoards();
      announce(orientation === 'white' ? 'Board flipped — White at the bottom.' : 'Board flipped — Black at the bottom.');
    },
    onAnnounce: (message) => announce(message),
  });

  if (state.isDemo) {
    syncBoards();
    board2d.select(DEMO_SELECTED);
    if (scenario === 'promotion') {
      // not reached for promotion (isDemo false)
    }
  } else if (scenario === 'promotion') {
    syncBoards();
    board2d.select('b7');
    if (params.get('dialog') !== '0') {
      board2d.activateSquare('b8');
    }
  } else {
    syncBoards();
  }
  if (focusParam) {
    const btn = board2dMount.querySelector(`[data-square="${focusParam}"]`);
    if (btn) btn.focus();
  }

  renderAll();

  if (state.status === 'engine_error') {
    toast('Engine crashed — position kept. Restart the engine to continue.', { kind: 'bad', duration: 9000 });
  }
  if (want3d) {
    await enable3D();
  }
  if (state.engine.state === 'error') {
    updateDebug();
  }
  updateDebug();

  /* -------------------------------------------------------------- status helpers */

  function legalMovesFor(square) {
    if (state.result) return [];
    if (state.chess.turn() !== USER_COLOR) return [];
    try {
      return state.chess.moves({ square, verbose: true });
    } catch {
      return [];
    }
  }

  function boardInteractive() {
    return state.status === 'playing' && !state.result;
  }

  function applyHealth(nextHealth) {
    state.health = nextHealth;
    const engine = nextHealth?.engine || { ok: false, state: 'starting', name: 'Stockfish 19', detail: 'Engine not reported' };
    state.engine = { ...engine, mode: nextHealth?.mode || api.getMode() };
    if (typeof ctx.setEngineInfo === 'function') ctx.setEngineInfo(nextHealth);
  }

  function applyEngineStatusFromHealth() {
    const engineState = state.engine.state || (state.engine.ok ? 'ready' : 'starting');
    if (engineState === 'error') state.status = 'engine_error';
    else if (engineState === 'paused') state.status = 'engine_paused';
    else if (engineState === 'starting') state.status = 'engine_starting';
    else state.status = state.result ? 'over' : 'playing';
  }

  function updateSubtitle() {
    if (typeof ctx.setSubtitle !== 'function') return;
    if (state.isDemo && !state.result) {
      ctx.setSubtitle(DEMO_SUBTITLE);
      return;
    }
    const tc = tcSummary(state.timeControl);
    if (state.result) ctx.setSubtitle(`Game over · ${state.result.outcome} · ${tc}`);
    else if (state.moves.length === 0) ctx.setSubtitle(`New game · ${tc} · You play White · friendly, unrated`);
    else ctx.setSubtitle(`Move ${Math.ceil(state.moves.length / 2) + (state.chess.turn() === 'w' ? 1 : 0)} · ${tc} · friendly, unrated`);
  }

  /* -------------------------------------------------------------- rendering */

  function renderAll() {
    renderBanner();
    renderStrips();
    renderEval();
    renderCoach();
    renderMoveList();
    renderPanel();
    renderToolbar();
    renderViewState();
    if (state.view === '2d') board2d?.setInteractive(boardInteractive());
    updateSubtitle();
    if (board2d) {
      board2d.setHighlights({ lastMove: state.lastMove, check: state.checkSquare });
      board2d.setPosition(state.chess.fen());
      board2d.setInteractive(boardInteractive());
    }
    updateDebug();
  }

  function syncBoards() {
    if (!board2d) return;
    board2d.setPosition(state.chess.fen());
    board2d.setHighlights({ lastMove: state.lastMove, check: state.checkSquare });
    board2d.setArrows(state.options.hints && state.hint?.uci
      ? [{ from: state.hint.uci.slice(0, 2), to: state.hint.uci.slice(2, 4) }]
      : []);
    board2d.setInteractive(boardInteractive());
    if (board3d) board3d.setState(board2d.getState());
    updateDebug();
  }

  function renderBanner() {
    clear(banner);
    let message = '';
    let actionLabel = '';
    let action = null;
    let kind = 'warn';
    let iconName = 'clock';
    if (state.status === 'engine_starting') {
      message = 'Engine is starting — Stockfish 19 is warming up. The board unlocks as soon as the engine is ready.';
      actionLabel = 'Check again';
      action = recoverEngine;
      kind = 'warn';
      iconName = 'clock';
    } else if (state.status === 'engine_error') {
      message = `Engine stopped unexpectedly${state.engine.detail ? ` (${state.engine.detail})` : ''}. Your position and clocks are kept.`;
      actionLabel = 'Restart engine';
      action = recoverEngine;
      kind = 'bad';
      iconName = 'info';
    } else if (state.status === 'engine_paused') {
      message = 'Engine is paused. Resume to continue the game.';
      actionLabel = 'Resume engine';
      action = recoverEngine;
      kind = 'warn';
      iconName = 'clock';
    }
    if (!message) {
      banner.hidden = true;
      banner.className = 'play-banner';
      return;
    }
    banner.hidden = false;
    banner.className = `play-banner play-banner--${kind}`;
    banner.append(
      icon(iconName, { size: 18 }),
      h('span', { class: 'play-banner-text' }, message),
      h('button', { type: 'button', class: 'btn btn--secondary btn--sm', onclick: action }, actionLabel),
    );
  }

  function renderStrips() {
    const summary = levelSummary(state.level);
    oppStrip.name.textContent = 'Stockfish 19';
    oppStrip.meta.textContent = summary.meta;
    let oppChipText = 'Engine · ready';
    let oppChipKind = 'neutral';
    let oppIconName = 'cube';
    if (state.status === 'thinking') {
      oppChipText = 'Engine · thinking';
      oppChipKind = 'accent';
      oppIconName = 'bolt';
    } else if (state.status === 'engine_starting') {
      oppChipText = 'Engine · starting';
      oppChipKind = 'warn';
      oppIconName = 'clock';
    } else if (state.status === 'engine_paused') {
      oppChipText = 'Engine · paused';
      oppChipKind = 'warn';
      oppIconName = 'clock';
    } else if (state.status === 'engine_error') {
      oppChipText = 'Engine · error';
      oppChipKind = 'bad';
      oppIconName = 'info';
    } else if (state.result) {
      oppChipText = 'Engine · game over';
      oppChipKind = 'neutral';
      oppIconName = 'flag';
    }
    oppStrip.chip.className = `chip chip--${oppChipKind} strip-chip`;
    oppStrip.chipText.textContent = oppChipText;
    oppStrip.chipIcon.dataset.icon = oppIconName;
    oppStrip.chipIcon.style.setProperty('--icon', `url('/assets/icons/${oppIconName}.svg')`);

    let meMeta = 'White · your move';
    if (state.result) meMeta = 'White · game over';
    else if (state.status === 'engine_starting') meMeta = 'White · engine starting';
    else if (state.status === 'engine_error') meMeta = 'White · engine offline';
    else if (state.status === 'engine_paused') meMeta = 'White · engine paused';
    else if (state.status === 'thinking') meMeta = 'White · engine thinking';
    else if (state.chess.turn() === ENGINE_COLOR) meMeta = 'White · engine to move';
    meStrip.meta.textContent = meMeta;
    const tbLeft = state.options.takebackEnabled ? state.options.takebackLeft : 0;
    meStrip.chipText.textContent = state.options.takebackEnabled ? `Takeback · ${tbLeft} left` : 'Takeback · off';
    meStrip.chip.className = `chip chip--${tbLeft > 0 && state.options.takebackEnabled ? 'neutral' : 'neutral'} strip-chip`;
    renderClocksOnly();
  }

  function renderClocksOnly() {
    const w = clockState(state.clocks.w);
    const b = clockState(state.clocks.b);
    meStrip.clock.textContent = w.text;
    meStrip.clock.className = `clock${w.level === 'danger' ? ' is-danger' : w.level === 'warn' ? ' is-warn' : ''}`;
    meStrip.clock.setAttribute('aria-label', `Your clock, ${w.text}${w.label ? `, ${w.label}` : ''}`);
    meStrip.clockNote.hidden = w.level === 'normal';
    meStrip.clockNote.textContent = w.level === 'danger' ? 'Time!' : w.level === 'warn' ? 'Low time' : '';
    meStrip.clockNote.className = `clock-note${w.level === 'danger' ? ' is-danger' : ''}`;

    oppStrip.clock.textContent = b.text;
    oppStrip.clock.className = `clock${b.level === 'danger' ? ' is-danger' : b.level === 'warn' ? ' is-warn' : ''}`;
    oppStrip.clock.setAttribute('aria-label', `Engine clock, ${b.text}${b.label ? `, ${b.label}` : ''}`);
    oppStrip.clockNote.hidden = b.level === 'normal';
    oppStrip.clockNote.textContent = b.level === 'danger' ? 'Time!' : b.level === 'warn' ? 'Low time' : '';
    oppStrip.clockNote.className = `clock-note${b.level === 'danger' ? ' is-danger' : ''}`;
  }

  function renderEval() {
    evalWrap.hidden = !state.options.evalBar;
    const share = evalToWinProb(state.eval);
    const pct = Math.round(share * 100);
    evalFill.style.height = `${pct}%`;
    const flipped = board2d?.orientation === 'black';
    evalBar.classList.toggle('is-flipped', flipped);
    evalBar.setAttribute('aria-valuenow', String(pct));
    evalBar.setAttribute('aria-valuetext', `Evaluation ${formatEval(state.eval)}, ${evalSummary(state.eval)}; White ${pct} percent`);
    evalLabel.textContent = formatEval(state.eval);
    evalLabel.className = `eval-label ${state.eval.cp > 30 ? 'is-white' : state.eval.cp < -30 ? 'is-black' : ''}`;
  }

  function renderCoach() {
    if (!state.options.hints) {
      coachBar.classList.add('is-off');
      coachText.textContent = 'Coach hints are off. Turn them on in Game options.';
      coachChip.className = 'chip chip--neutral coach-chip';
      coachChipText.textContent = 'Hint · off';
    } else if (state.hint) {
      coachBar.classList.remove('is-off');
      coachText.textContent = `Coach: ${state.hint.text}`;
      coachChip.className = 'chip chip--accent coach-chip';
      coachChipText.textContent = 'Hint · on';
    } else {
      coachBar.classList.remove('is-off');
      coachText.textContent = 'Coach: select a piece to see legal moves, or ask for a hint.';
      coachChip.className = 'chip chip--accent coach-chip';
      coachChipText.textContent = 'Hint · on';
    }
  }

  function renderMoveList() {
    clear(movesBody);
    if (!state.moves.length) {
      movesBody.append(h('tr', { class: 'moves-empty-row' },
        h('td', { colspan: '4' }, 'No moves yet — play 1. e4 or any legal move.')));
    } else {
      for (let i = 0; i < state.moves.length; i += 2) {
        const white = state.moves[i];
        const black = state.moves[i + 1];
        const rowNum = i / 2 + 1;
        const isCurrent = (white && white.ply === state.moves.length) || (black && black.ply === state.moves.length);
        const evalObj = black?.eval || white?.eval || null;
        const row = h('tr', {
          class: `mv-row${isCurrent ? ' is-current' : ''}`,
          ...(isCurrent ? { 'aria-current': 'true' } : {}),
        },
        h('th', { scope: 'row', class: 'mv-num' }, `${rowNum}.`),
        h('td', { class: 'mv-san' }, white ? white.san : ''),
        h('td', { class: 'mv-san mv-san--black' }, black ? black.san : ''),
        h('td', { class: 'mv-eval' }, moveEvalText(evalObj)));
        movesBody.append(row);
      }
    }
    const n = state.moves.length;
    movesFoot.textContent = n === 0
      ? '0 moves · PGN auto-saved locally'
      : `${Math.ceil(n / 2)} move${Math.ceil(n / 2) === 1 ? '' : 's'} · PGN auto-saved locally`;
    if (movesScroll && state.moves.length) {
      movesScroll.scrollTop = movesScroll.scrollHeight;
    }
  }

  function renderPanel() {
    const summary = levelSummary(state.level);
    modeSkillBtn.setAttribute('aria-pressed', state.level.mode === 'skill' ? 'true' : 'false');
    modeEloBtn.setAttribute('aria-pressed', state.level.mode === 'elo' ? 'true' : 'false');
    levelValue.textContent = summary.title;
    levelApprox.textContent = summary.approx;
    if (state.level.mode === 'elo') {
      levelSlider.min = '1320';
      levelSlider.max = '3190';
      levelSlider.step = '10';
      levelSlider.value = String(state.level.value);
      levelSlider.setAttribute('aria-valuetext', `Elo ${state.level.value}, engine scale, not FIDE`);
      rangeMin.textContent = '1320';
      rangeMid.textContent = '2250';
      rangeMax.textContent = '3190';
      levelSlider.style.setProperty('--pct', `${((state.level.value - 1320) / (3190 - 1320)) * 100}%`);
    } else {
      levelSlider.min = '0';
      levelSlider.max = '20';
      levelSlider.step = '1';
      levelSlider.value = String(state.level.value);
      levelSlider.setAttribute('aria-valuetext', `Skill ${state.level.value}, ${skillBandForText(state.level.value)}, ${summary.approx}`);
      rangeMin.textContent = 'Beginner';
      rangeMid.textContent = 'Club';
      rangeMax.textContent = 'Max';
      levelSlider.style.setProperty('--pct', `${(state.level.value / 20) * 100}%`);
    }
    for (const [preset, btn] of STRENGTH_PRESETS.map((p, idx) => [p, presetButtons[idx]])) {
      btn.setAttribute('aria-pressed', presetIsActive(preset, state.level) ? 'true' : 'false');
    }
    engineAdvancedPanel.textContent = state.engine.mock
      ? `${state.engine.name || 'Stockfish 19'} · mock API at the network layer · 1 worker · 128 MB hash`
      : `${state.engine.name || 'Stockfish 19'} · ${state.engine.threads ?? '?'} thread(s) · ${state.engine.hash_mb ?? '?'} MB hash · local UCI process`;

    const activeCategory = state.timeControl.category;
    for (const [cat, btn] of categoryButtons) btn.setAttribute('aria-pressed', cat === activeCategory ? 'true' : 'false');
    for (const btn of timePresetButtons) {
      const id = btn.getAttribute('data-time');
      btn.setAttribute('aria-pressed', id === state.timeControl.id ? 'true' : 'false');
    }
    customBtn.textContent = state.timeControl.custom ? `Custom · ${state.timeControl.label}` : 'Custom';
    timeNote.textContent = timeControlNote(state.timeControl);

    evalToggle.btn.setAttribute('aria-checked', state.options.evalBar ? 'true' : 'false');
    hintToggle.btn.setAttribute('aria-checked', state.options.hints ? 'true' : 'false');
    takebackToggle.btn.setAttribute('aria-checked', state.options.takebackEnabled ? 'true' : 'false');
    const left = state.options.takebackEnabled ? state.options.takebackLeft : 0;
    takebackToggle.label.textContent = `Allow takeback (${left} left)`;

    // compact mobile summary
    compactTitle.textContent = state.level.mode === 'elo'
      ? `Engine · Elo ${state.level.value}`
      : `Engine · ${skillBandForText(state.level.value)} (Skill ${state.level.value})`;
    compactChip.textContent = tcSummary(state.timeControl);
    const threads = state.engine.threads ?? 1;
    const hash = state.engine.hash_mb ?? 128;
    compactMeta.textContent = `${summary.approx} · ${threads} thread${threads === 1 ? '' : 's'} · ${hash} MB`;
    compactEval.btn.setAttribute('aria-checked', state.options.evalBar ? 'true' : 'false');
    compactHints.btn.setAttribute('aria-checked', state.options.hints ? 'true' : 'false');
  }

  function skillBandForText(value) {
    const l = levelSummary({ mode: 'skill', value });
    return l.title.split('·')[1]?.trim() || 'Club';
  }

  function renderOptions() {
    renderPanel();
  }

  function renderToolbar() {
    const canHint = !state.result && !['engine_starting', 'engine_error', 'engine_paused'].includes(state.status);
    hintBtn.disabled = !canHint;
    takebackBtn.disabled = !canTakeback();
    takebackBtn.title = canTakeback() ? 'Takeback (U)' : 'Takeback unavailable';
    threeDBtn.setAttribute('aria-pressed', state.view === '3d' ? 'true' : 'false');
    threeDBtn.classList.toggle('is-active', state.view === '3d');
    threeDBtn.disabled = state.threeLoading;
    resignBtn.disabled = Boolean(state.result) || ['engine_starting', 'engine_error', 'engine_paused'].includes(state.status);
    analyzeBtn.disabled = state.moves.length === 0;
    analyzeBtn.title = state.moves.length === 0 ? 'Play a move first' : 'Open analysis';
    newGameBtn.disabled = state.threeLoading;
    sheet3DRow.btn.setAttribute('aria-checked', state.view === '3d' ? 'true' : 'false');
    if (takebackBtn.title !== 'Takeback (U)' && canTakeback()) takebackBtn.title = 'Takeback (U)';
  }

  function renderViewState() {
    screen.dataset.view = state.view;
    const is3d = state.view === '3d';
    boardStack.classList.toggle('is-3d', is3d);
    canvas3d.hidden = !is3d;
    hud.hidden = !is3d;
    budgetCard.hidden = !is3d;
    threeDBtn.setAttribute('aria-pressed', is3d ? 'true' : 'false');
    threeDBtn.classList.toggle('is-active', is3d);
    sheet3DRow.btn.setAttribute('aria-checked', is3d ? 'true' : 'false');
    if (is3d) {
      const stats = state.stats3d;
      update3DStats(stats);
      updateCameraButtons(state.cameraPreset);
    }
  }

  /* -------------------------------------------------------------- 3D */

  function updateCameraButtons(preset) {
    state.cameraPreset = preset;
    for (const [name, btn] of cameraButtons) btn.setAttribute('aria-pressed', name === preset ? 'true' : 'false');
    const budgetCamera = budgetCard.querySelector('[data-budget="camera"]');
    if (budgetCamera) budgetCamera.textContent = preset.charAt(0).toUpperCase() + preset.slice(1);
  }

  function update3DStats(stats) {
    if (!stats) return;
    state.stats3d = stats;
    hudFps.textContent = `${stats.fps} fps`;
    hudDraws.textContent = `${stats.drawCalls} draw calls`;
    const setBudget = (key, value) => {
      const node = budgetCard.querySelector(`[data-budget="${key}"]`);
      if (node) node.textContent = value;
    };
    setBudget('pieces', String(stats.pieces ?? 32));
    setBudget('draws', `${stats.drawCalls} / 48`);
    setBudget('fps', `${stats.fps} fps`);
    updateCameraButtons(stats.preset || state.cameraPreset);
  }

  async function enable3D() {
    if (state.threeLoading) return;
    if (state.view === '3d' && board3d) return;
    state.threeLoading = true;
    renderToolbar();
    try {
      if (!webgl2Available()) {
        const err = new Error('WebGL2 is not available');
        err.code = 'no_webgl2';
        throw err;
      }
      const instance = new Board3D(boardStack, {
        themesData,
        theme: state.boardThemeName,
        onSquare: (square) => {
          board2d.activateSquare(square);
        },
        onStats: (stats) => update3DStats(stats),
        onCamera: (preset) => updateCameraButtons(preset),
        onContextLost: () => fallbackFrom3D('contextlost'),
      });
      await instance.mount({ canvas: canvas3d, overlay: overlay3d });
      if (disposed) {
        instance.dispose();
        return;
      }
      board3d = instance;
      state.stats3d = { fps: 0, drawCalls: 0, pieces: 32, preset: 'white' };
      state.view = '3d';
      state.cameraPreset = 'white';
      board3d.setBoardTheme(state.boardThemeName);
      board3d.setState(board2d.getState());
      board3d.setCameraPreset(state.orientation === 'white' ? 'white' : 'black');
      state.threeLoading = false;
      clearViewNote();
      renderViewState();
      renderToolbar();
      setTimeout(() => {
        if (board3d) board3d.resize();
      }, 60);
      announce('3D view enabled. Drag to orbit, scroll or pinch to zoom.');
    } catch (error) {
      state.threeLoading = false;
      state.view = '2d';
      board3d?.dispose?.();
      board3d = null;
      renderViewState();
      renderToolbar();
      const reason = error?.code === 'no_webgl2' ? 'webgl' : 'load';
      showViewNote(
        reason === 'webgl'
          ? '3D view unavailable — WebGL2 is off in this browser. Using the 2D board.'
          : '3D view could not load. Using the 2D board.',
        { retry: true },
      );
      toast(reason === 'webgl' ? '3D view unavailable — staying on 2D' : '3D view failed to load — staying on 2D', { kind: 'warn' });
      state.cameraPreset = 'white';
      updateDebug();
    }
  }

  function disable3D() {
    state.view = '2d';
    if (board3d) {
      const instance = board3d;
      board3d = null;
      instance.dispose();
    }
    clearViewNote();
    renderViewState();
    renderToolbar();
    syncBoards();
    announce('3D view off — 2D board active.');
  }

  function toggle3D() {
    if (state.view === '3d') disable3D();
    else enable3D();
  }

  function fallbackFrom3D(reason) {
    if (state.view !== '3d' && !board3d) return;
    if (board3d) {
      const instance = board3d;
      board3d = null;
      instance.dispose();
    }
    state.view = '2d';
    state.stats3d = null;
    renderViewState();
    renderToolbar();
    syncBoards();
    showViewNote('3D view stopped — the 2D board kept your position, clocks and moves.', { retry: true });
    toast('3D view stopped — 2D board restored', { kind: 'warn', duration: 7000 });
    announce('3D view stopped. 2D board restored. Position kept.', { assertive: true });
    updateDebug();
    void reason;
  }

  function showViewNote(message, opts = {}) {
    clear(viewNote);
    viewNote.hidden = false;
    viewNote.append(
      icon('info', { size: 18 }),
      h('span', { class: 'view-note-text' }, message),
      opts.retry
        ? h('button', { type: 'button', class: 'btn btn--secondary btn--sm', onclick: () => { clearViewNote(); enable3D(); } }, 'Retry 3D')
        : null,
    );
  }

  function clearViewNote() {
    clear(viewNote);
    viewNote.hidden = true;
  }

  /* -------------------------------------------------------------- actions */

  function addMove(move, beforeFen, evalObj, clocksBefore) {
    const ply = state.moves.length + 1;
    state.moves.push({
      ply,
      uci: `${move.from}${move.to}${move.promotion || ''}`,
      san: move.san,
      from: move.from,
      to: move.to,
      piece: move.piece,
      color: move.color,
      fenBefore: beforeFen,
      fenAfter: state.chess.fen(),
      eval: evalObj || null,
      clocksBefore: clocksBefore ? { ...clocksBefore } : null,
    });
  }

  function announceMove(move, chess) {
    const info = pieceInfo(`${move.color}${move.piece.toUpperCase()}`);
    const colorName = move.color === 'w' ? 'White' : 'Black';
    let text = `${colorName} ${info ? info.name : 'piece'} from ${move.from} to ${move.to}`;
    if (move.promotion) text += `, promotes to ${PIECE_NAMES[move.promotion] || move.promotion}`;
    if (move.captured) {
      const capInfo = pieceInfo(`${move.color === 'w' ? 'b' : 'w'}${move.captured.toUpperCase()}`);
      if (capInfo) text += `, captures ${capInfo.name}`;
    }
    if (chess.isCheckmate()) text += ', checkmate';
    else if (chess.isCheck()) text += ', check';
    announce(`${text}.`);
  }

  function handleUserMove({ from, to, promotion }) {
    if (state.result || state.status !== 'playing') {
      announce('Moves are not available right now.');
      return false;
    }
    const before = state.chess.fen();
    const clocksBefore = { ...state.clocks };
    let move;
    try {
      move = state.chess.move({ from, to, promotion: promotion || undefined });
    } catch {
      announce(`Illegal move from ${from} to ${to}.`);
      return false;
    }
    if (!move) {
      announce(`Illegal move from ${from} to ${to}.`);
      return false;
    }
    let evalObj = null;
    if (state.chess.isCheckmate()) evalObj = { cp: 8000, mate: 1 };
    else if (move.san.includes('+')) evalObj = { cp: moveScoreForMove(move), mate: null };
    addMove(move, before, evalObj, clocksBefore);
    state.clocks = addIncrement(state.clocks, USER_COLOR);
    state.lastMove = { from: move.from, to: move.to };
    state.checkSquare = state.chess.isCheck() ? findKingSquare(state.chess, state.chess.turn()) : null;
    state.hint = null;
    state.clockStarted = true;
    clockLast = performance.now();
    state.demoTouched = true;
    if (evalObj && !state.eval) state.eval = evalObj;
    renderAll();
    syncBoards();
    announceMove(move, state.chess);
    if (state.chess.isGameOver()) {
      finishGame(resultForChess(state.chess));
      return true;
    }
    state.generation += 1;
    scheduleEngineReply();
    return true;
  }

  async function scheduleEngineReply() {
    if (state.result) return;
    if (['engine_starting', 'engine_error', 'engine_paused'].includes(state.status)) return;
    const generation = state.generation;
    state.status = 'thinking';
    renderStrips();
    renderToolbar();
    renderBanner();
    board2d.setInteractive(false);
    syncBoards();
    updateDebug();
    const payload = {
      fen: state.startFen,
      moves: state.moves.map((m) => m.uci),
      level: clampLevel(state.level),
      time_control: timeControlApi(state.timeControl, state.clocks),
      move_overhead_ms: 30,
    };
    try {
      const response = await api.play(payload);
      if (generation !== state.generation || disposed) return;
      applyEngineResponse(response);
    } catch (error) {
      if (generation !== state.generation || disposed) return;
      const detail = error?.message || 'Engine request failed';
      state.engineError = { code: error?.code || 'engine_error', message: detail };
      state.engine = {
        ...state.engine,
        ok: false,
        state: error?.code === 'engine_starting' ? 'starting' : 'error',
        detail,
      };
      state.status = state.engine.state === 'starting' ? 'engine_starting' : 'engine_error';
      if (typeof ctx.setEngineInfo === 'function') {
        ctx.setEngineInfo({ ...(state.health || {}), engine: state.engine });
      }
      renderAll();
      syncBoards();
      toast(detail || 'Engine crashed — position kept', {
        kind: 'bad',
        duration: 8000,
        action: { label: 'Restart engine', onClick: () => recoverEngine() },
      });
      announce(`Engine error: ${detail}. Position kept. Restart the engine to continue.`, { assertive: true });
    }
  }

  function applyEngineResponse(response) {
    const move = response?.move;
    if (!move) {
      state.status = 'engine_error';
      renderAll();
      return;
    }
    const uci = typeof move.uci === 'string' ? move.uci : '';
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promotion = uci[4];
    const before = state.chess.fen();
    const clocksBefore = { ...state.clocks };
    let applied;
    try {
      applied = state.chess.move({ from, to, promotion: promotion || undefined });
    } catch {
      applied = null;
    }
    if (!applied && move.san) {
      try {
        applied = state.chess.move(move.san);
      } catch {
        applied = null;
      }
    }
    if (!applied) {
      state.status = 'engine_error';
      state.engine = { ...state.engine, ok: false, state: 'error', detail: 'Engine returned an illegal move' };
      renderAll();
      toast('Engine returned an illegal move — restart the engine', { kind: 'bad' });
      return;
    }
    const evalObj = normalizeScore(response.score, ENGINE_COLOR);
    if (evalObj) state.eval = evalObj;
    addMove(applied, before, evalObj, clocksBefore);
    state.clocks = addIncrement(state.clocks, ENGINE_COLOR);
    state.lastMove = { from: applied.from, to: applied.to };
    state.checkSquare = state.chess.isCheck() ? findKingSquare(state.chess, state.chess.turn()) : null;
    state.status = 'playing';
    clockLast = performance.now();
    renderAll();
    syncBoards();
    announceMove(applied, state.chess);
    if (state.chess.isGameOver()) {
      finishGame(resultForChess(state.chess));
    }
  }

  function finishGame(result) {
    if (!result) return;
    state.result = { ...result };
    state.status = 'over';
    state.hint = null;
    renderAll();
    syncBoards();
    if (state.sheetOpen) closeSheet();
    announce(`${result.title}. ${result.detail}`, { assertive: true });
    openResultDialog(result);
  }

  function openResultDialog(result) {
    if (resultDialog) {
      try {
        resultDialog.close();
      } catch {
        /* ignore */
      }
    }
    const chip = h('span', {
      class: `chip chip--${result.outcome === '1/2-1/2' ? 'neutral' : (result.outcome === (USER_COLOR === 'w' ? '1-0' : '0-1') ? 'good' : 'bad')} result-chip`,
    }, result.outcome);
    const body = h('div', { class: 'result-body' },
      h('div', { class: 'result-headline' }, chip, h('span', { class: 'result-reason' }, result.reason.replace(/-/g, ' '))),
      h('p', { class: 'result-detail' }, `${result.detail} ${state.moves.length} plies played.`),
    );
    const analyzeChoice = h('button', {
      type: 'button',
      class: 'btn btn--primary btn--lg dialog-primary',
      onclick: () => {
        resultDialog?.close();
        goAnalyze();
      },
    }, icon('analyze', { size: 18 }), 'Analyze game');
    const newChoice = h('button', {
      type: 'button',
      class: 'btn btn--secondary btn--lg',
      onclick: () => {
        resultDialog?.close();
        resetGame();
      },
    }, icon('plus', { size: 18 }), 'New game');
    const reviewChoice = h('button', {
      type: 'button',
      class: 'btn btn--ghost btn--lg',
      onclick: () => resultDialog?.close(),
    }, 'Review board');
    resultDialog = openDialog({
      title: result.title,
      body,
      role: 'alertdialog',
      className: 'result-dialog',
      initialFocus: '.dialog-primary',
      footer: [analyzeChoice, newChoice, reviewChoice],
      onClose: () => {
        resultDialog = null;
      },
    });
  }

  function requestNewGame() {
    if (state.moves.length > 0 && !state.result) {
      const cancel = h('button', { type: 'button', class: 'btn btn--secondary btn--lg', onclick: () => dlg.close() }, 'Cancel');
      const start = h('button', {
        type: 'button',
        class: 'btn btn--primary btn--lg',
        onclick: () => {
          dlg.close();
          resetGame();
        },
      }, 'Start new game');
      const dlg = openDialog({
        title: 'Start a new game?',
        description: 'The current moves and clocks will be cleared. This cannot be undone.',
        role: 'alertdialog',
        initialFocus: cancel,
        footer: [cancel, start],
      });
      return;
    }
    resetGame();
  }

  function resetGame() {
    state.generation += 1;
    state.chess = new Chess();
    state.startFen = state.chess.fen();
    state.moves = [];
    state.lastMove = null;
    state.checkSquare = null;
    state.hint = null;
    state.eval = { cp: 0, mate: null };
    state.result = null;
    state.clockStarted = false;
    state.warned = emptyWarned();
    state.clocks = createClocks(state.timeControl);
    state.options.takebackLeft = state.options.takebackLimit;
    state.isDemo = false;
    state.demoTouched = true;
    state.engineError = null;
    state.status = state.engine.ok ? 'playing' : (state.engine.state === 'error' ? 'engine_error' : state.engine.state === 'paused' ? 'engine_paused' : 'engine_starting');
    clockLast = performance.now();
    board2d?.clearSelection({ silent: true });
    clearViewNote();
    renderAll();
    syncBoards();
    announce('New game started. You play White.');
  }

  function canTakeback() {
    return Boolean(
      state.options.takebackEnabled
      && state.options.takebackLeft > 0
      && state.moves.length >= 2
      && !state.result
      && state.status === 'playing'
      && state.chess.turn() === USER_COLOR,
    );
  }

  function takeback() {
    if (!state.options.takebackEnabled) {
      announce('Takeback is turned off. Enable it in Game options.');
      return;
    }
    if (state.options.takebackLeft <= 0) {
      announce('No takebacks left.');
      return;
    }
    if (state.status === 'thinking') {
      announce('Wait for the engine to move, then take back.');
      return;
    }
    if (state.moves.length < 2 || state.chess.turn() !== USER_COLOR || state.result) {
      announce('Nothing to take back yet.');
      return;
    }
    state.generation += 1;
    const userMove = state.moves[state.moves.length - 2];
    state.chess.undo();
    state.chess.undo();
    state.moves.pop();
    state.moves.pop();
    state.options.takebackLeft -= 1;
    if (userMove?.clocksBefore) {
      state.clocks = { ...userMove.clocksBefore };
    }
    state.hint = null;
    const last = state.moves[state.moves.length - 1];
    state.lastMove = last ? { from: last.from, to: last.to } : null;
    state.checkSquare = state.chess.isCheck() ? findKingSquare(state.chess, state.chess.turn()) : null;
    if (state.moves.length === 0) state.clockStarted = false;
    state.demoTouched = true;
    board2d?.clearSelection({ silent: true });
    renderAll();
    syncBoards();
    const left = state.options.takebackLeft;
    announce(`Takeback: position restored. ${left} takeback${left === 1 ? '' : 's'} left.`);
    toast(`Takeback restored — ${left} left`, { kind: 'info', duration: 3000 });
  }

  async function requestHint() {
    if (state.result || ['engine_starting', 'engine_error', 'engine_paused'].includes(state.status)) return;
    if (!state.options.hints) {
      toast('Coach hints are off — enable them in Game options', { kind: 'info' });
      return;
    }
    try {
      const res = await api.hint({ fen: state.chess.fen(), moves: [] });
      if (disposed) return;
      if (!res || !res.san) return;
      state.hint = { san: res.san, uci: res.uci, text: res.text };
      renderCoach();
      syncBoards();
      announce(`Hint: ${res.san}. ${res.text}`);
      if (window.matchMedia && window.matchMedia('(max-width: 767px)').matches) {
        toast(`Coach: ${res.text}`, { kind: 'info', duration: 6000 });
      }
    } catch {
      toast('Could not get a hint right now', { kind: 'warn' });
    }
  }

  function requestResign() {
    if (state.result) return;
    if (['engine_starting', 'engine_error', 'engine_paused'].includes(state.status)) return;
    const cancel = h('button', { type: 'button', class: 'btn btn--secondary btn--lg', onclick: () => dlg.close() }, 'Cancel');
    const resign = h('button', {
      type: 'button',
      class: 'btn btn--danger btn--lg',
      onclick: () => {
        dlg.close();
        finishGame(resignResult(USER_COLOR));
      },
    }, 'Resign');
    const dlg = openDialog({
      title: 'Resign game?',
      description: 'Stockfish 19 will win by resignation. Your moves stay on the board for review.',
      role: 'alertdialog',
      initialFocus: cancel,
      footer: [cancel, resign],
    });
  }

  function openCustomTimeDialog() {
    const minutesInput = h('input', {
      type: 'number',
      class: 'text-input',
      id: 'custom-minutes',
      min: '1',
      max: '90',
      step: '1',
      value: String(state.timeControl.baseMin || 10),
    });
    const incInput = h('input', {
      type: 'number',
      class: 'text-input',
      id: 'custom-increment',
      min: '0',
      max: '60',
      step: '1',
      value: String(state.timeControl.incSec || 0),
    });
    const errorText = h('p', { class: 'field-error', role: 'alert', hidden: true }, '');
    const apply = () => {
      const mins = Number(minutesInput.value);
      const inc = Number(incInput.value);
      if (!Number.isFinite(mins) || mins < 1 || mins > 90 || !Number.isFinite(inc) || inc < 0 || inc > 60) {
        errorText.hidden = false;
        errorText.textContent = 'Enter 1–90 minutes and 0–60 seconds of increment.';
        minutesInput.focus();
        return;
      }
      dlg.close();
      applyTimeControl(customTimeControl(mins, inc));
    };
    const cancel = h('button', { type: 'button', class: 'btn btn--secondary btn--lg', onclick: () => dlg.close() }, 'Cancel');
    const ok = h('button', { type: 'button', class: 'btn btn--primary btn--lg', onclick: apply }, 'Apply custom time');
    const body = h('div', { class: 'custom-time-form' },
      h('div', { class: 'field' },
        h('label', { for: 'custom-minutes' }, 'Minutes per side (1–90)'),
        minutesInput,
      ),
      h('div', { class: 'field' },
        h('label', { for: 'custom-increment' }, 'Increment in seconds (0–60)'),
        incInput,
      ),
      errorText,
    );
    const dlg = openDialog({
      title: 'Custom time control',
      description: 'Both sides start with the same time. Increment is added after each move.',
      body,
      initialFocus: minutesInput,
      footer: [cancel, ok],
    });
    const onKey = (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        apply();
      }
    };
    minutesInput.addEventListener('keydown', onKey);
    incInput.addEventListener('keydown', onKey);
  }

  function applyTimeControl(tc) {
    const hadMoves = state.moves.length > 0;
    state.timeControl = { ...tc };
    if (!hadMoves) {
      state.clocks = createClocks(state.timeControl);
      state.clockStarted = false;
      state.warned = emptyWarned();
      clockLast = performance.now();
    } else {
      toast(`${tcSummary(tc)} will apply to the next new game`, { kind: 'info', duration: 4000 });
    }
    renderAll();
    announce(`Time control set to ${tcSummary(tc)}.`);
  }

  function setMode(mode) {
    if (state.level.mode === mode) return;
    if (mode === 'elo') {
      const approx = levelSummary(state.level).approx;
      void approx;
      state.level = { mode: 'elo', value: state.level.mode === 'elo' ? state.level.value : 1800 };
    } else {
      state.level = { mode: 'skill', value: state.level.mode === 'skill' ? state.level.value : 8 };
    }
    renderPanel();
    renderStrips();
    announce(mode === 'elo' ? 'Elo target mode selected.' : 'Skill level mode selected.');
  }

  function goAnalyze() {
    if (state.moves.length === 0) return;
    navigate('/analyze', { game: 'last' });
  }

  async function copyPgn() {
    const pgn = state.chess.pgn();
    if (!pgn) {
      toast('No moves to copy yet', { kind: 'info' });
      return;
    }
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(pgn);
      } else {
        const ta = document.createElement('textarea');
        ta.value = pgn;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.append(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      toast('PGN copied to clipboard', { kind: 'good', duration: 3000 });
      announce('PGN copied to clipboard.');
    } catch {
      toast('Could not copy PGN — check clipboard permissions', { kind: 'warn' });
    }
  }

  async function recoverEngine() {
    const healthNow = await api.checkEngine();
    if (disposed) return;
    applyHealth(healthNow);
    if (healthNow?.engine?.ok) {
      state.engineError = null;
      state.status = state.result ? 'over' : 'playing';
      if (!state.result) {
        clockLast = performance.now();
        state.clockStarted = state.moves.length > 0 ? state.clockStarted : false;
      }
      renderAll();
      syncBoards();
      toast('Engine ready — position kept', { kind: 'good', duration: 4000 });
      announce('Engine restarted. Position kept.');
      if (!state.result && state.chess.turn() === ENGINE_COLOR) {
        state.generation += 1;
        scheduleEngineReply();
      }
    } else {
      state.status = state.result ? 'over' : (healthNow?.engine?.state === 'error' ? 'engine_error' : 'engine_starting');
      renderAll();
      toast('Engine is still starting — check again in a moment', { kind: 'warn' });
    }
  }

  /* -------------------------------------------------------------- sheet */

  function openSheet() {
    if (state.sheetOpen) return;
    sheetLastFocus = document.activeElement;
    state.sheetOpen = true;
    screen.classList.add('sheet-open');
    sheetBackdrop.hidden = false;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', 'Game controls');
    const first = panel.querySelector('button, input, [tabindex]');
    if (first) first.focus();
  }

  function closeSheet() {
    if (!state.sheetOpen) return;
    state.sheetOpen = false;
    screen.classList.remove('sheet-open');
    sheetBackdrop.hidden = true;
    panel.removeAttribute('role');
    panel.removeAttribute('aria-modal');
    panel.removeAttribute('aria-label');
    if (sheetLastFocus && document.contains(sheetLastFocus)) {
      try {
        sheetLastFocus.focus();
      } catch {
        /* ignore */
      }
    }
    sheetLastFocus = null;
  }

  function onSheetKey(event) {
    if (!state.sheetOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeSheet();
      return;
    }
    if (event.key === 'Tab') {
      const list = [...panel.querySelectorAll(
        'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
      )].filter((el) => el.getClientRects().length > 0);
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  }
  document.addEventListener('keydown', onSheetKey);

  // swipe-dismiss on the handle
  let touchStartY = null;
  sheetHead.addEventListener('pointerdown', (event) => {
    touchStartY = event.clientY;
  });
  sheetHead.addEventListener('pointerup', (event) => {
    if (touchStartY != null && event.clientY - touchStartY > 48) closeSheet();
    touchStartY = null;
  });

  /* -------------------------------------------------------------- global keys + clocks */

  function onKeyDown(event) {
    if (document.querySelector('.dialog-overlay')) return;
    if (isTyping(event.target) || event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key.toLowerCase();
    if (key === 'u') {
      event.preventDefault();
      takeback();
    } else if (key === 'h') {
      event.preventDefault();
      requestHint();
    } else if (key === 'f') {
      event.preventDefault();
      board2d?.flip();
    } else if (key === 'r') {
      event.preventDefault();
      requestResign();
    }
  }
  document.addEventListener('keydown', onKeyDown);

  function checkLowTime(color) {
    const ms = state.clocks[color];
    const warned = state.warned[color];
    const who = color === USER_COLOR ? 'Your' : 'Engine';
    if (ms <= 60000 && !warned[60]) {
      warned[60] = true;
      announce(`${who} clock is under one minute.`);
    }
    if (ms <= 10000 && !warned[10]) {
      warned[10] = true;
      announce(`${who} clock is under 10 seconds.`, { assertive: true });
    }
  }

  const clockTimer = window.setInterval(() => {
    const now = performance.now();
    const elapsed = Math.min(1000, now - clockLast);
    clockLast = now;
    if (disposed || state.result || !state.clockStarted) return;
    if (['engine_starting', 'engine_error', 'engine_paused'].includes(state.status)) return;
    const active = state.chess.turn();
    const { clocks, flagged } = tickClock(state.clocks, active, elapsed);
    state.clocks = clocks;
    checkLowTime(active);
    renderClocksOnly();
    if (flagged) {
      finishGame(flagResult(active));
    }
  }, 200);

  /* -------------------------------------------------------------- theme handling */

  function onThemeChange() {
    if (!board2d) return;
    if (paramBoard) return;
    const stored = readStoredBoardTheme();
    if (stored) return; // explicit board theme choice wins
    const next = resolveBoardTheme({ themesData, effective: effectiveTheme(readStoredTheme()) });
    state.boardThemeName = next;
    board2d.setBoardTheme(next);
    if (board3d) board3d.setBoardTheme(next);
  }
  window.addEventListener('tempo:theme', onThemeChange);

  /* -------------------------------------------------------------- debug + cleanup */

  function updateDebug() {
    window.__tempo = window.__tempo || {};
    window.__tempo.play = {
      getState: () => ({
        fen: state.chess.fen(),
        startFen: state.startFen,
        status: state.status,
        view: state.view,
        mode: api.getMode(),
        engineState: state.engine.state,
        boardTheme: board2d?.themeName || state.boardThemeName,
        theme: effectiveTheme(readStoredTheme()),
        orientation: board2d?.orientation || state.orientation,
        selected: board2d?.selected || null,
        moves: state.moves.length,
        result: state.result,
        takebackLeft: state.options.takebackLeft,
        clockStarted: state.clockStarted,
        evalBar: state.options.evalBar,
        hints: state.options.hints,
        options: { ...state.options },
        level: { ...state.level },
        timeControl: { ...state.timeControl },
        clocks: { w: state.clocks.w, b: state.clocks.b, winc: state.clocks.winc, binc: state.clocks.binc },
        stats3d: state.stats3d,
        focused: document.activeElement?.getAttribute?.('data-square') || null,
      }),
      lose3DContext: () => (board3d ? board3d.loseContext() : false),
      recoverEngine,
      openSheet,
      closeSheet,
      openPromotion: () => {
        board2d?.select('b7');
        board2d?.activateSquare('b8');
      },
    };
  }

  updateDebug();

  return () => {
    disposed = true;
    window.clearInterval(clockTimer);
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('keydown', onSheetKey);
    window.removeEventListener('tempo:theme', onThemeChange);
    if (resultDialog) {
      try {
        resultDialog.close();
      } catch {
        /* ignore */
      }
      resultDialog = null;
    }
    if (board3d) {
      board3d.dispose();
      board3d = null;
    }
    if (board2d) {
      board2d.destroy();
      board2d = null;
    }
    if (window.__tempo) delete window.__tempo.play;
  };
}
