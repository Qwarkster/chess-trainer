/**
 * Puzzle trainer: local CC0 tactics, endgames with tablebase hints, custom FEN
 * positions and the accessible board editor.
 *
 * Lichess semantics: the position starts after the opponent's first move
 * (position_fen); the solution starts at moves[1] and opponent replies are
 * automatic. Every attempt is recorded through /api/puzzles/{id}/attempt.
 */
import { Chess } from '../vendor/chess.js/chess.js';
import { h, icon, announce, toast, clear } from './ui.js';
import { Board2D } from './board2d.js';
import {
  panel,
  fieldControl,
  segmentedControl,
  emptyState,
  progressBar,
  noteRow,
} from './wave2-ui.js';
import { openBoardEditor } from './board-editor.js';
import {
  START_FEN,
  applyUci,
  moveToUci,
  validateFen,
  findMateInOne,
  puzzlePositionFen,
  puzzleSolutionUci,
  themeLabel,
  filterPuzzleThemes,
  formatRatingDelta,
  turnLabel,
} from './wave2-model.js';
import {
  readStoredBoardTheme,
  effectiveTheme,
  storeBoardTheme,
  resolveBoardTheme,
} from './ui.js';

const THEME_FILTERS = [
  { id: 'fork', label: 'Fork' },
  { id: 'pin', label: 'Pin' },
  { id: 'skewer', label: 'Skewer' },
  { id: 'mateIn2', label: 'Mate in 2' },
  { id: 'endgame', label: 'Endgame' },
  { id: 'backRankMate', label: 'Back rank' },
  { id: 'discoveredAttack', label: 'Discovery' },
];
const EXTRA_THEMES = [
  { id: 'mateIn1', label: 'Mate in 1' },
  { id: 'kingsideAttack', label: 'Kingside attack' },
  { id: 'sacrifice', label: 'Sacrifice' },
  { id: 'hangingPiece', label: 'Hanging piece' },
];

function checkSquareFor(chess) {
  if (!chess.inCheck()) return null;
  const turn = chess.turn();
  for (const row of chess.board()) {
    for (const cell of row) {
      if (cell && cell.type === 'k' && cell.color === turn) return cell.square;
    }
  }
  return null;
}

export async function mountPuzzles(root, ctx) {
  const { api, params } = ctx;
  const themesData = ctx.boardThemesData || { themes: {}, defaults: { dark: 'midnight', light: 'linen' } };
  const requestedMode = params.get('mode') === 'endgames' ? 'endgames' : params.get('mode') === 'custom' ? 'custom' : 'tactics';
  const paramBoard = params.get('board');

  const state = {
    mode: requestedMode,
    puzzle: null,
    custom: false,
    startFen: START_FEN,
    chess: new Chess(),
    solutionUci: [],
    solutionSan: [],
    movesPlayed: [],
    status: 'loading',
    hintsUsed: 0,
    hintLevel: 0,
    hintText: '',
    feedback: null,
    selectedThemes: requestedMode === 'endgames' ? ['endgame'] : ['fork'],
    band: 1200,
    session: { index: 1, total: 10, solved: 0, attempted: 0, rating: 1245, delta: 0, streak: 4 },
    tablebase: null,
    tablebaseError: null,
    lastMove: null,
    error: null,
    startedAt: Date.now(),
    loading: false,
    selected: null,
    showExtraThemes: false,
  };

  let disposed = false;
  let board2d = null;

  /* ---------------------------------------------------------- DOM shells */

  const rootScreen = h('div', { class: 'screen screen--puzzles screen--w2' });

  const promptChip = h('span', { class: 'chip chip--accent' }, 'White to move');
  const promptTitle = h('span', { class: 'w2-prompt-title' }, 'Find the winning move');
  const promptThemes = h('div', { class: 'w2-prompt-themes' });
  const promptIndex = h('span', { class: 'w2-prompt-index tnum' }, 'Puzzle 1 of 10');
  const promptStrip = h('div', { class: 'w2-prompt-strip' },
    h('div', { class: 'w2-prompt-main' }, promptChip, promptTitle),
    h('div', { class: 'w2-prompt-side' }, promptThemes, promptIndex),
  );

  const feedbackBar = h('div', {
    class: 'w2-feedback',
    role: 'status',
    'aria-live': 'polite',
  });
  const boardMount = h('div', { class: 'board2d-mount' });
  const boardStack = h('div', { class: 'board-stack w2-board-stack' }, boardMount);
  const boardCol = h('div', { class: 'w2-board-col' }, promptStrip, feedbackBar, boardStack);

  const hintBtn = h('button', { type: 'button', class: 'btn btn--secondary', title: 'Hint (H)', onclick: () => requestHint() }, icon('hint', { size: 18 }), 'Hint');
  const solutionBtn = h('button', { type: 'button', class: 'btn btn--secondary', title: 'Show solution (S)', onclick: () => revealSolution() }, icon('eye', { size: 18 }), 'Show solution');
  const retryBtn = h('button', { type: 'button', class: 'btn btn--secondary', title: 'Retry (R)', onclick: () => retryPuzzle() }, icon('undo', { size: 18 }), 'Retry');
  const nextBtn = h('button', { type: 'button', class: 'btn btn--primary', title: 'Next puzzle (Enter)', onclick: () => nextPuzzle() }, 'Next puzzle', icon('chevron_right', { size: 18 }));
  const actionRow = h('div', { class: 'w2-actions-row w2-puzzle-actions' }, nextBtn, hintBtn, solutionBtn, retryBtn);
  const shortcutLine = h('p', { class: 'w2-shortcut-line' }, 'H hint · S solution · Enter next · R retry · Esc end session');

  /* ---------------------------------------------------------- session card */

  const sessionFillHost = h('div', { class: 'w2-session-progress' });
  const sessionIndexText = h('span', { class: 'w2-session-index tnum' }, '1 of 10');
  const sessionRating = h('span', { class: 'w2-stat-value tnum' }, '1245');
  const sessionDelta = h('span', { class: 'chip w2-chip-neutral' }, 'No change');
  const sessionAccuracy = h('span', { class: 'w2-muted' }, 'Accuracy —');
  const sessionCard = panel({ title: 'Session', iconName: 'puzzle', action: sessionIndexText, className: 'w2-session-card' },
    sessionFillHost,
    h('div', { class: 'w2-session-stats' },
      h('div', { class: 'w2-mini-stat' }, h('span', { class: 'w2-muted' }, 'Puzzle rating'), sessionRating, sessionDelta),
      h('div', { class: 'w2-mini-stat' }, h('span', { class: 'w2-muted' }, 'Session'), sessionAccuracy),
    ),
  );

  /* ---------------------------------------------------------- mode card */

  const modeControl = segmentedControl({
    label: 'Puzzle mode',
    options: [
      { value: 'tactics', label: 'Tactics' },
      { value: 'endgames', label: 'Endgames' },
      { value: 'custom', label: 'Custom' },
    ],
    value: state.mode,
    onChange: (value) => switchMode(value),
  });

  const themeChipsWrap = h('div', { class: 'w2-chip-row w2-theme-chips', role: 'group', 'aria-label': 'Puzzle themes' });
  const themeButtons = new Map();
  function renderThemeChips() {
    clear(themeChipsWrap);
    themeButtons.clear();
    const list = state.showExtraThemes ? [...THEME_FILTERS, ...EXTRA_THEMES] : THEME_FILTERS;
    for (const theme of list) {
      const active = state.selectedThemes.includes(theme.id);
      const btn = h('button', {
        type: 'button',
        class: 'chip w2-toggle-chip',
        'data-theme': theme.id,
        'aria-pressed': active ? 'true' : 'false',
        onclick: () => toggleTheme(theme.id),
      }, theme.label);
      themeButtons.set(theme.id, btn);
      themeChipsWrap.append(btn);
    }
    themeChipsWrap.append(h('button', {
      type: 'button',
      class: 'chip w2-toggle-chip',
      'aria-expanded': state.showExtraThemes ? 'true' : 'false',
      onclick: () => {
        state.showExtraThemes = !state.showExtraThemes;
        renderThemeChips();
      },
    }, state.showExtraThemes ? 'Fewer' : '+ More'));
  }

  const bandInput = h('input', {
    type: 'range',
    id: 'puzzle-band',
    class: 'range',
    min: '800',
    max: '2400',
    step: '100',
    value: String(state.band),
    'aria-label': 'Minimum puzzle rating',
  });
  const bandText = h('span', { class: 'w2-range-value tnum' }, '1200–1800');
  function syncBand() {
    bandText.textContent = `${state.band}–${state.band + 600}`;
    bandInput.setAttribute('aria-valuetext', `Difficulty band ${state.band} to ${state.band + 600}`);
  }
  bandInput.addEventListener('input', () => {
    state.band = Number(bandInput.value);
    syncBand();
  });
  bandInput.addEventListener('change', () => {
    if (state.mode !== 'custom') loadNextPuzzle();
  });

  const modeCard = panel({ title: 'Puzzle mode', iconName: 'target', className: 'w2-mode-card' },
    modeControl.el,
    h('div', { class: 'w2-subhead-row' }, h('h3', { class: 'w2-subhead' }, 'Themes')),
    themeChipsWrap,
    h('div', { class: 'w2-band-row' }, h('label', { for: 'puzzle-band', class: 'option-label' }, 'Difficulty band'), bandInput, bandText),
  );

  /* ---------------------------------------------------------- hint card */

  const hintTitle = h('span', { class: 'w2-hint-title' }, 'Find the winning move');
  const hintBody = h('p', { class: 'w2-hint-text' }, 'Select a piece, then a highlighted square. Your move is checked against the local puzzle solution.');
  const hintMeta = h('p', { class: 'card-note' }, 'Hints used: 0 of 3');
  const hintCard = panel({ title: 'Current puzzle', iconName: 'hint', className: 'w2-hint-card' },
    hintTitle,
    hintBody,
    hintMeta,
  );

  /* ---------------------------------------------------------- custom card */

  const customField = fieldControl({
    id: 'puzzle-custom-fen',
    label: 'Position FEN',
    value: params.get('fen') || '',
    placeholder: '8/8/8/8/8/6K1/4Q3/7k w - - 0 1',
    hint: 'Paste a legal FEN, or build the position in the board editor. Mate-in-one positions become solvable puzzles; others open in free play.',
  });
  const customError = h('div', { class: 'w2-inline-error', role: 'alert', hidden: true });
  const editorBtn = h('button', {
    type: 'button',
    class: 'btn btn--secondary',
    onclick: () => openBoardEditor({
      initialFen: customField.getValue() || START_FEN,
      onApply: (fen) => {
        customField.setValue(fen);
        loadCustomFen(fen);
      },
    }),
  }, icon('grid', { size: 18 }), 'Open board editor');
  const loadFenBtn = h('button', {
    type: 'button',
    class: 'btn btn--primary',
    onclick: () => loadCustomFen(customField.getValue()),
  }, icon('check', { size: 18 }), 'Load FEN');
  const customCard = panel({ title: 'Custom position', iconName: 'grid', desc: 'Practice any position, with mate-in-one detection and endgame tablebase hints.', className: 'w2-custom-card' },
    customField.el,
    customError,
    h('div', { class: 'w2-actions-row' }, loadFenBtn, editorBtn),
    h('div', { class: 'w2-chip-row' },
      h('button', { type: 'button', class: 'chip w2-toggle-chip', onclick: () => { customField.setValue('8/8/8/8/8/6K1/4Q3/7k w - - 0 1'); loadCustomFen(customField.getValue()); } }, 'K+Q vs K sample'),
      h('button', { type: 'button', class: 'chip w2-toggle-chip', onclick: () => { customField.setValue('6k1/1p3ppp/8/8/8/8/5PPP/R5K1 w - - 0 1'); loadCustomFen(customField.getValue()); } }, 'Back-rank sample'),
    ),
    noteRow('Endgame practice: positions with up to 7 pieces also get exact tablebase hints.', 'info'),
  );

  /* ---------------------------------------------------------- tablebase card */

  const tablebaseBody = h('div', { class: 'w2-tablebase-body' },
    h('p', { class: 'w2-muted' }, 'Load an endgame puzzle to see tablebase distance-to-mate and best moves.'),
  );
  const tablebaseCard = panel({ title: 'Tablebase hints', iconName: 'crown', desc: 'Exact endgame values (≤ 7 pieces) from the local tablebase service.', className: 'w2-tablebase-card' }, tablebaseBody);

  const rail = h('div', { class: 'w2-puzzle-rail' }, sessionCard, modeCard, hintCard, customCard, tablebaseCard);

  const layout = h('div', { class: 'w2-puzzle-grid' },
    h('div', { class: 'w2-puzzle-board-col' }, boardCol, actionRow, shortcutLine),
    rail,
  );
  rootScreen.append(layout);
  root.append(rootScreen);

  /* ---------------------------------------------------------- rendering */

  function renderPrompt() {
    const fen = state.chess.fen();
    promptChip.textContent = turnLabel(fen);
    const puzzle = state.puzzle;
    const themes = filterPuzzleThemes(puzzle?.themes || []);
    clear(promptThemes);
    for (const theme of themes) promptThemes.append(h('span', { class: 'chip chip--neutral' }, themeLabel(theme)));
    promptIndex.textContent = `Puzzle ${state.session.index} of ${state.session.total}`;
    if (state.custom) promptTitle.textContent = state.status === 'free' ? 'Free play — practise the position' : 'Find the checkmate';
    else if (state.mode === 'endgames') promptTitle.textContent = 'Find the winning endgame move';
    else promptTitle.textContent = puzzle?.solution?.length === 1 ? 'Find the winning move' : 'Find the winning line';
  }

  function renderFeedback() {
    clear(feedbackBar);
    feedbackBar.className = 'w2-feedback';
    if (state.feedback) {
      const { kind, title, text, meta } = state.feedback;
      feedbackBar.classList.add(`is-${kind}`);
      feedbackBar.append(
        h('span', { class: 'w2-feedback-icon' }, icon(kind === 'good' ? 'check' : kind === 'bad' ? 'x' : 'info', { size: 20 })),
        h('div', { class: 'w2-feedback-text' },
          h('span', { class: 'w2-feedback-title' }, title),
          h('span', { class: 'w2-feedback-detail' }, text),
          meta ? h('span', { class: 'w2-feedback-meta' }, meta) : null,
        ),
      );
    } else if (state.status === 'solving') {
      feedbackBar.classList.add('is-info');
      feedbackBar.append(
        h('span', { class: 'w2-feedback-icon' }, icon('target', { size: 20 })),
        h('div', { class: 'w2-feedback-text' },
          h('span', { class: 'w2-feedback-title' }, state.custom ? 'Find the checkmate' : 'Your move'),
          h('span', { class: 'w2-feedback-detail' }, `${turnLabel(state.chess.fen())} · play the best move on the board.`),
        ),
      );
    } else if (state.status === 'free') {
      feedbackBar.classList.add('is-info');
      feedbackBar.append(
        h('span', { class: 'w2-feedback-icon' }, icon('info', { size: 20 })),
        h('div', { class: 'w2-feedback-text' },
          h('span', { class: 'w2-feedback-title' }, 'Free play'),
          h('span', { class: 'w2-feedback-detail' }, 'No mate in one was found — move either side freely to explore the position.'),
        ),
      );
    } else if (state.status === 'loading') {
      feedbackBar.classList.add('is-info');
      feedbackBar.append(
        h('span', { class: 'w2-feedback-icon' }, icon('refresh', { size: 20 })),
        h('div', { class: 'w2-feedback-text' }, h('span', { class: 'w2-feedback-title' }, 'Loading puzzle…')),
      );
    } else if (state.status === 'error') {
      feedbackBar.classList.add('is-bad');
      feedbackBar.append(
        h('span', { class: 'w2-feedback-icon' }, icon('x', { size: 20 })),
        h('div', { class: 'w2-feedback-text' },
          h('span', { class: 'w2-feedback-title' }, 'No puzzle available'),
          h('span', { class: 'w2-feedback-detail' }, state.error || 'The local puzzle set has no match for these filters.'),
        ),
      );
    }
    feedbackBar.hidden = false;
  }

  function renderSession() {
    clear(sessionFillHost).append(progressBar(state.session.index, state.session.total, 'puzzles'));
    sessionIndexText.textContent = `${state.session.index} of ${state.session.total}`;
    sessionRating.textContent = String(state.session.rating);
    sessionDelta.textContent = state.session.delta ? formatRatingDelta(state.session.delta) : 'No change';
    sessionDelta.className = `chip ${state.session.delta > 0 ? 'w2-chip-good' : state.session.delta < 0 ? 'w2-chip-bad' : 'w2-chip-neutral'}`;
    const attempted = state.session.attempted;
    sessionAccuracy.textContent = attempted
      ? `${state.session.solved} solved of ${attempted} attempted · ${Math.round((state.session.solved / attempted) * 100)}%`
      : 'Accuracy —';
  }

  function renderHint() {
    if (state.hintText) {
      hintTitle.textContent = `Hint · level ${state.hintLevel}`;
      hintBody.textContent = state.hintText;
    } else {
      hintTitle.textContent = state.custom ? 'Custom position' : state.mode === 'endgames' ? 'Endgame puzzle' : 'Find the winning move';
      hintBody.textContent = state.custom
        ? 'Play the checkmate if one exists, or explore freely. Use the board editor for any position.'
        : 'Select a piece, then a highlighted square. Your move is checked against the local puzzle solution.';
    }
    hintMeta.textContent = `Hints used: ${state.hintsUsed} of 3`;
  }

  function renderButtons() {
    const solving = state.status === 'solving';
    const finished = state.status === 'solved' || state.status === 'revealed';
    hintBtn.disabled = !solving || state.custom;
    solutionBtn.disabled = state.status === 'solved' || state.status === 'revealed' || state.status === 'free' || state.status === 'error';
    retryBtn.disabled = !(state.status === 'wrong' || state.status === 'revealed' || state.status === 'free');
    nextBtn.disabled = state.status === 'loading';
    nextBtn.classList.toggle('is-ready', finished || state.status === 'wrong' || state.status === 'free');
    void solving;
  }

  function renderTablebase() {
    clear(tablebaseBody);
    if (state.tablebaseError) {
      tablebaseBody.append(noteRow(state.tablebaseError, 'warn'));
      return;
    }
    const tb = state.tablebase;
    if (!tb) {
      tablebaseBody.append(h('p', { class: 'w2-muted' }, state.mode === 'endgames' ? 'Looking up tablebase…' : 'Endgame mode loads tablebase hints automatically.'));
      return;
    }
    if (!tb.available) {
      tablebaseBody.append(noteRow(tb.error || 'This position has more than 7 pieces — tablebase covers up to 7.', 'warn'));
      return;
    }
    const category = { win: 'Win', loss: 'Loss', draw: 'Draw', blessed_loss: 'Blessed loss', cursed_win: 'Cursed win' }[tb.category] || String(tb.category || '—');
    tablebaseBody.append(
      noteRow(`Tablebase: ${category} · DTZ ${tb.dtz ?? '—'} · DTM ${tb.dtm ?? '—'}`, 'good'),
      h('div', { class: 'w2-tb-moves' },
        ...(tb.moves || []).slice(0, 5).map((move) => h('div', { class: 'w2-tb-move' },
          h('span', { class: 'mv-san' }, move.san),
          h('span', { class: 'w2-muted' }, `${move.category}${move.checkmate ? ' · checkmate' : ''}${move.dtz != null ? ` · DTZ ${move.dtz}` : ''}`),
        )),
      ),
      tb.attribution ? h('p', { class: 'card-note' }, tb.attribution) : null,
    );
  }

  function syncBoard() {
    if (!board2d) return;
    const interactive = state.status === 'solving' || state.status === 'free';
    board2d.setInteractive(Boolean(interactive));
    board2d.setPosition(state.chess.fen());
    board2d.setHighlights({
      lastMove: state.lastMove,
      check: checkSquareFor(state.chess),
      selected: state.selected,
      legal: state.selected && interactive ? state.chess.moves({ square: state.selected, verbose: true }) : [],
    });
    promptChip.textContent = turnLabel(state.chess.fen());
  }

  function renderAll() {
    renderPrompt();
    renderFeedback();
    renderSession();
    renderHint();
    renderButtons();
    renderTablebase();
    syncBoard();
  }

  /* ---------------------------------------------------------- board */

  board2d = new Board2D(boardMount, {
    orientation: 'white',
    theme: resolveBoardTheme({
      requested: paramBoard || readStoredBoardTheme(),
      themesData,
      effective: effectiveTheme('system'),
    }),
    themesData,
    pieceBase: '/assets/pieces/2d/',
    interactive: false,
    getLegalMoves: (square) => {
      if (!(state.status === 'solving' || state.status === 'free')) return [];
      try {
        return state.chess.moves({ square, verbose: true });
      } catch {
        return [];
      }
    },
    onMove: (move) => {
      handleUserMove(move);
    },
    onSelect: (square) => {
      state.selected = square;
      syncBoard();
    },
    onAnnounce: (message) => announce(message),
  });

  /* ---------------------------------------------------------- puzzle loading */

  function resetPuzzleState(fen, { custom = false } = {}) {
    state.startFen = fen;
    state.chess = new Chess(fen);
    state.movesPlayed = [];
    state.lastMove = null;
    state.selected = null;
    state.hintsUsed = 0;
    state.hintLevel = 0;
    state.hintText = '';
    state.feedback = null;
    state.custom = custom;
    state.tablebase = null;
    state.tablebaseError = null;
    state.startedAt = Date.now();
    if (board2d) board2d.clearSelection({ silent: true });
  }

  async function loadNextPuzzle() {
    if (state.loading) return;
    state.loading = true;
    state.status = 'loading';
    state.feedback = null;
    renderAll();
    try {
      const query = {
        rating: state.band + 300,
        rating_band: 600,
        source: 'local',
        mode: state.mode === 'endgames' ? 'endgames' : 'tactics',
      };
      if (state.selectedThemes.length) query.themes = state.selectedThemes.join(',');
      if (state.puzzle && !state.custom) query.exclude = state.puzzle.id;
      const puzzle = await api.puzzlesNext(query);
      if (disposed) return;
      state.puzzle = puzzle;
      const fen = puzzlePositionFen(puzzle);
      resetPuzzleState(fen, { custom: false });
      state.solutionUci = puzzleSolutionUci(puzzle);
      const { san } = (() => {
        const probe = new Chess(fen);
        const out = [];
        for (const uci of state.solutionUci) {
          const move = applyUci(probe, uci);
          if (!move) break;
          out.push(move.san);
        }
        return { san: out };
      })();
      state.solutionSan = san;
      state.status = 'solving';
      if (board2d) {
        const solverTurn = new Chess(fen).turn();
        board2d.setOrientation(solverTurn === 'b' ? 'black' : 'white');
      }
      state.loading = false;
      renderAll();
      if (state.mode === 'endgames') loadTablebase(fen);
      announce(`Puzzle ${state.session.index} loaded. ${turnLabel(fen)}. ${puzzle.themes?.length ? `Themes: ${filterPuzzleThemes(puzzle.themes).map(themeLabel).join(', ')}.` : ''}`);
      hintCard.scrollIntoView?.({ block: 'nearest' });
    } catch (error) {
      if (disposed) return;
      state.loading = false;
      state.puzzle = null;
      state.status = 'error';
      state.error = error?.message || 'No local puzzles match those filters.';
      state.tablebase = null;
      renderAll();
    }
  }

  async function loadTablebase(fen) {
    try {
      const tb = await api.tablebase(fen);
      if (disposed) return;
      state.tablebase = tb;
      state.tablebaseError = null;
    } catch (error) {
      if (disposed) return;
      state.tablebase = null;
      state.tablebaseError = error?.message || 'Tablebase unavailable.';
    }
    renderTablebase();
  }

  function loadCustomFen(fenInput) {
    const fen = String(fenInput || '').trim();
    clear(customError);
    customError.hidden = true;
    const check = validateFen(fen);
    if (!check.valid) {
      customField.setError(check.error);
      customError.hidden = false;
      customError.append(icon('x', { size: 16 }), h('span', null, check.error));
      customField.input.focus();
      announce(`Invalid FEN: ${check.error}`, { assertive: true });
      return;
    }
    customField.setError(null);
    state.puzzle = null;
    resetPuzzleState(check.fen, { custom: true });
    const mate = findMateInOne(check.fen);
    if (mate) {
      state.solutionUci = [mate.uci];
      state.solutionSan = [mate.san];
      state.status = 'solving';
      state.feedback = { kind: 'info', title: 'Custom position loaded', text: `Mate in one detected: find the checkmate for ${turnLabel(check.fen).toLowerCase()}.` };
    } else {
      state.solutionUci = [];
      state.solutionSan = [];
      state.status = 'free';
      state.feedback = { kind: 'info', title: 'Custom position loaded', text: 'No mate in one found — free play is enabled for this position.' };
    }
    if (board2d) board2d.setOrientation(new Chess(check.fen).turn() === 'b' ? 'black' : 'white');
    renderAll();
    if (mate) {
      // Highlight nothing; the solver finds the move.
      announce(`Custom position loaded. ${turnLabel(check.fen)}. Mate in one exists.`);
    } else {
      announce('Custom position loaded. Free play enabled.');
    }
  }

  function switchMode(mode) {
    if (state.mode === mode) return;
    state.mode = mode;
    state.selectedThemes = mode === 'endgames' ? ['endgame'] : mode === 'tactics' ? ['fork'] : [];
    state.showExtraThemes = false;
    renderThemeChips();
    clear(customError);
    customError.hidden = true;
    customField.setError(null);
    if (mode === 'custom') {
      state.puzzle = null;
      state.status = 'free';
      state.startFen = START_FEN;
      state.chess = new Chess(START_FEN);
      state.solutionUci = [];
      state.movesPlayed = [];
      state.hintsUsed = 0;
      state.hintText = '';
      state.feedback = null;
      state.tablebase = null;
      if (board2d) board2d.setOrientation('white');
      renderAll();
      if (customField.getValue()) {
        const check = validateFen(customField.getValue());
        if (check.valid) loadCustomFen(customField.getValue());
      }
    } else {
      loadNextPuzzle();
    }
  }

  function toggleTheme(themeId) {
    const idx = state.selectedThemes.indexOf(themeId);
    if (idx >= 0) state.selectedThemes.splice(idx, 1);
    else state.selectedThemes = [themeId];
    renderThemeChips();
    if (state.mode !== 'custom') loadNextPuzzle();
  }

  /* ---------------------------------------------------------- play flow */

  function computeSolutionFromCurrent() {
    const chess = new Chess(state.chess.fen());
    const out = [];
    for (let i = state.movesPlayed.length * 2; i < state.solutionUci.length; i += 1) {
      const uci = state.solutionUci[i];
      const move = applyUci(chess, uci);
      if (!move) break;
      if (i % 2 === 0) out.push({ uci, san: move.san });
    }
    return out;
  }

  async function recordAttempt(solved) {
    state.session.attempted += 1;
    if (solved) state.session.solved += 1;
    if (state.custom || !state.puzzle) {
      const delta = solved ? 12 : -8;
      state.session.rating = Math.max(400, state.session.rating + delta);
      state.session.delta += delta;
      return { delta, rating_before: state.session.rating - delta, rating_after: state.session.rating };
    }
    try {
      const res = await api.puzzleAttempt(state.puzzle.id, {
        moves_played: state.movesPlayed,
        solved,
        hints_used: state.hintsUsed,
        time_ms: Math.max(1000, Date.now() - state.startedAt),
      });
      state.session.rating = res.rating_after ?? state.session.rating;
      state.session.delta += Number(res.delta) || 0;
      state.session.streak = res.streak ?? state.session.streak;
      return res;
    } catch {
      return { delta: 0 };
    }
  }

  async function handleUserMove(move) {
    if (state.status === 'free') {
      const applied = applyUci(state.chess, moveToUci(move));
      if (!applied) return;
      state.lastMove = { from: applied.from, to: applied.to };
      state.selected = null;
      announce(`${applied.san}.`);
      renderPrompt();
      syncBoard();
      return;
    }
    if (state.status !== 'solving') return;
    const uci = moveToUci(move);
    const before = state.chess.fen();

    if (state.custom) {
      const probe = new Chess(before);
      const applied = applyUci(probe, uci);
      if (!applied) return;
      const expected = state.solutionUci[state.movesPlayed.length * 2];
      const solved = expected ? probe.isCheckmate() : false;
      if (probe.isCheckmate()) {
        state.chess = probe;
        state.movesPlayed = [...state.movesPlayed, uci];
        state.lastMove = { from: applied.from, to: applied.to };
        state.selected = null;
        state.status = 'solved';
        const res = await recordAttempt(true);
        state.feedback = {
          kind: 'good',
          title: 'Solved!',
          text: `Best move: ${applied.san} — checkmate.`,
          meta: `${formatRatingDelta(res.delta)} · ${state.movesPlayed.length} of ${state.solutionUci.length} move${state.solutionUci.length === 1 ? '' : 's'} · ${state.hintsUsed ? `${state.hintsUsed} hint${state.hintsUsed === 1 ? '' : 's'} used` : 'no hint used'}`,
        };
        renderAll();
        announce(`Solved! ${applied.san}. ${formatRatingDelta(res.delta)}.`, { assertive: true });
        return;
      }
      // Not mate: treat as wrong and reset.
      state.chess = new Chess(state.startFen);
      state.lastMove = null;
      state.selected = null;
      state.movesPlayed = [];
      state.status = 'wrong';
      await recordAttempt(false);
      state.feedback = { kind: 'bad', title: 'Not quite — try again', text: `${applied.san} is not checkmate. The board has been reset; Retry when ready.` };
      renderAll();
      announce(`Not quite. ${applied.san} is not checkmate. Board reset.`, { assertive: true });
      return;
    }

    const puzzle = state.puzzle;
    if (!puzzle) return;
    let response;
    try {
      response = await api.puzzleMove(puzzle.id, { uci, moves_played: state.movesPlayed, hints_used: state.hintsUsed });
    } catch (error) {
      toast(error?.message || 'Could not check that move.', { kind: 'bad' });
      return;
    }
    if (disposed) return;
    state.selected = null;
    if (!response.correct) {
      state.chess = new Chess(state.startFen);
      state.lastMove = null;
      state.movesPlayed = [];
      state.status = 'wrong';
      state.session.attempted += 0;
      state.feedback = { kind: 'bad', title: 'Not quite — try again', text: 'That move does not solve the puzzle. The board has been reset — press Retry or pick another piece.' };
      renderAll();
      announce('Not quite. Board reset. Try again.', { assertive: true });
      return;
    }

    const local = new Chess(state.chess.fen());
    const applied = applyUci(local, uci);
    if (!applied) return;
    state.movesPlayed = [...state.movesPlayed, uci];
    let last = { from: applied.from, to: applied.to };
    let replySan = null;
    if (response.opponent_reply) {
      const reply = applyUci(local, response.opponent_reply);
      if (reply) {
        replySan = reply.san;
        last = { from: reply.from, to: reply.to };
      }
    }
    state.chess = local;
    state.lastMove = last;
    announce(`${applied.san}.${replySan ? ` Opponent replied ${replySan}.` : ''}`);

    if (response.finished) {
      state.status = 'solved';
      const res = await recordAttempt(true);
      const best = state.solutionSan[0] || applied.san;
      const themePhrase = (puzzle.themes || []).filter((t) => !['short', 'long', 'crushing', 'advantage', 'master', 'middlegame', 'endgame', 'opening'].includes(t)).map(themeLabel)[0] || 'Tactic';
      state.feedback = {
        kind: 'good',
        title: 'Solved!',
        text: `Best move: ${best} — ${themePhrase.toLowerCase()} on the board.`,
        meta: `${formatRatingDelta(res.delta)} · ${state.movesPlayed.length} of ${puzzleUserCount()} move${puzzleUserCount() === 1 ? '' : 's'} · ${state.hintsUsed ? `${state.hintsUsed} hint${state.hintsUsed === 1 ? '' : 's'} used` : 'no hint used'}`,
      };
      renderAll();
      announce(`Solved! Best move ${best}. ${formatRatingDelta(res.delta)}.`, { assertive: true });
      return;
    }
    state.status = 'solving';
    state.feedback = replySan
      ? { kind: 'info', title: `${applied.san} — correct!`, text: `Opponent replied ${replySan}. Find the next move.` }
      : { kind: 'info', title: `${applied.san} — correct!`, text: 'Keep going.' };
    renderAll();
  }

  function puzzleUserCount() {
    return Math.ceil((state.solutionUci?.length || 0) / 2);
  }

  async function requestHint() {
    if (state.status !== 'solving') return;
    if (state.hintsUsed >= 3) {
      toast('All three hints for this puzzle are used.', { kind: 'warn' });
      return;
    }
    state.hintLevel = Math.min(3, state.hintsUsed + 1);
    state.hintsUsed += 1;
    if (state.custom) {
      const next = state.solutionUci[state.movesPlayed.length * 2];
      if (next) {
        const probe = new Chess(state.chess.fen());
        const move = applyUci(probe, next);
        state.hintText = state.hintLevel === 1
          ? 'Look for a direct checkmate — restrict the king with a check.'
          : state.hintLevel === 2
            ? `Move the ${move?.piece ? { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' }[move.piece] : 'piece'} from ${next.slice(0, 2)} to ${next.slice(2, 4)}.`
            : `Play ${move?.san || next}.`;
      } else {
        state.hintText = 'Explore the position with legal moves — this is free play.';
      }
    } else {
      try {
        const hint = await api.puzzleHint(state.puzzle.id, { level: state.hintLevel, moves_played: state.movesPlayed });
        state.hintText = hint.text;
      } catch (error) {
        state.hintText = error?.message || 'Hint unavailable.';
      }
    }
    renderHint();
    announce(`Hint ${state.hintLevel}: ${state.hintText}`);
  }

  async function revealSolution() {
    if (state.status === 'solved' || state.status === 'free' || state.status === 'error') return;
    if (state.custom) {
      if (!state.solutionUci.length) return;
      resetPuzzleState(state.startFen, { custom: true });
      const probe = new Chess(state.startFen);
      const first = applyUci(probe, state.solutionUci[0]);
      state.chess = probe;
      state.lastMove = first ? { from: first.from, to: first.to } : null;
      state.status = 'revealed';
      const res = await recordAttempt(false);
      state.feedback = {
        kind: 'info',
        title: 'Solution revealed',
        text: `The mating move is ${state.solutionSan[0] || state.solutionUci[0]}.`,
        meta: formatRatingDelta(res.delta),
      };
      renderAll();
      announce(`Solution revealed: ${state.solutionSan[0] || state.solutionUci[0]}.`);
      return;
    }
    if (!state.puzzle) return;
    const remaining = computeSolutionFromCurrent();
    const usedHints = state.hintsUsed;
    const prevHintText = state.hintText;
    const prevHintLevel = state.hintLevel;
    resetPuzzleState(state.startFen, { custom: false });
    state.hintsUsed = usedHints;
    state.hintText = prevHintText;
    state.hintLevel = prevHintLevel;
    state.solutionUci = state.solutionUci || [];
    // Recompute solution SAN from the start position for display.
    const probe = new Chess(state.startFen);
    const lineSan = [];
    for (const uci of state.solutionUci) {
      const m = applyUci(probe, uci);
      if (!m) break;
      lineSan.push(m.san);
    }
    const first = state.solutionUci.length ? (() => {
      const p = new Chess(state.startFen);
      const m = applyUci(p, state.solutionUci[0]);
      return m ? m.san : '';
    })() : '';
    state.status = 'revealed';
    const res = await recordAttempt(false);
    state.feedback = {
      kind: 'info',
      title: 'Solution revealed',
      text: lineSan.length ? `Winning line: ${formatLine(lineSan)}.` : 'No solution stored for this position.',
      meta: `${formatRatingDelta(res.delta)} · ${remaining.length} move${remaining.length === 1 ? '' : 's'} remained`,
    };
    renderAll();
    announce(`Solution revealed: ${lineSan.length ? formatLine(lineSan) : 'unavailable'}.`);
    void first;
  }

  function formatLine(sanList) {
    const parts = [];
    for (let i = 0; i < sanList.length; i += 2) {
      parts.push(`${Math.floor(i / 2) + 1}. ${sanList[i]}${sanList[i + 1] ? ` ${sanList[i + 1]}` : ''}`);
    }
    return parts.join(' ');
  }

  function retryPuzzle() {
    if (!['wrong', 'revealed', 'free'].includes(state.status)) return;
    if (state.custom) {
      resetPuzzleState(state.startFen, { custom: true });
      state.status = state.solutionUci.length ? 'solving' : 'free';
    } else {
      const fen = state.startFen;
      resetPuzzleState(fen, { custom: false });
      state.status = 'solving';
    }
    state.feedback = { kind: 'info', title: 'Board reset', text: 'Try again — take your time and look for the forcing move.' };
    state.hintsUsed = 0;
    state.hintLevel = 0;
    state.hintText = '';
    renderAll();
    announce('Board reset. Try again.');
    const firstBtn = boardMount.querySelector('[data-square]');
    if (firstBtn) firstBtn.focus();
  }

  async function nextPuzzle() {
    if (state.mode === 'custom') {
      customField.input.focus();
      return;
    }
    if (state.session.index >= state.session.total) {
      state.session.index = 1;
      state.session.solved = 0;
      state.session.attempted = 0;
    } else {
      state.session.index += 1;
    }
    await loadNextPuzzle();
  }

  /* ---------------------------------------------------------- debug API for QA and support */

  window.__tempo = window.__tempo || {};
  window.__tempo.puzzles = {
    getState: () => ({
      mode: state.mode,
      puzzleId: state.puzzle?.id || null,
      status: state.status,
      fen: state.chess.fen(),
      startFen: state.startFen,
      movesPlayed: [...state.movesPlayed],
      hintsUsed: state.hintsUsed,
      selected: state.selected,
      rating: state.session.rating,
      delta: state.session.delta,
      custom: state.custom,
      feedback: state.feedback?.title || null,
      tablebaseAvailable: state.tablebase?.available ?? null,
      boardTheme: board2d?.getState().themeName || null,
    }),
    solve: async () => {
      let guard = 0;
      while (state.status === 'solving' && guard < 12) {
        guard += 1;
        const nextUci = state.solutionUci[state.movesPlayed.length * 2];
        if (!nextUci) break;
        const parts = { from: nextUci.slice(0, 2), to: nextUci.slice(2, 4), promotion: nextUci[4] };
        await handleUserMove(parts);
      }
      return window.__tempo.puzzles.getState();
    },
    playWrong: async () => {
      if (state.status !== 'solving') return window.__tempo.puzzles.getState();
      const expected = state.solutionUci[state.movesPlayed.length * 2];
      const legal = state.chess.moves({ verbose: true });
      const wrong = legal.find((m) => `${m.from}${m.to}${m.promotion || ''}` !== expected) || legal[0];
      if (wrong) await handleUserMove({ from: wrong.from, to: wrong.to, promotion: wrong.promotion });
      return window.__tempo.puzzles.getState();
    },
    playUci: async (uci) => {
      if (!uci || uci.length < 4) return window.__tempo.puzzles.getState();
      await handleUserMove({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      return window.__tempo.puzzles.getState();
    },
    select: (square) => {
      if (square) {
        state.selected = square;
        board2d.focusAt(square);
      } else {
        state.selected = null;
        board2d.clearSelection({ silent: true });
      }
      syncBoard();
      return state.selected;
    },
    hint: () => requestHint(),
    reveal: () => revealSolution(),
    retry: () => retryPuzzle(),
    next: () => nextPuzzle(),
    setMode: (mode) => {
      modeControl.setValue(mode);
      switchMode(mode);
    },
    loadCustomFen: (fen) => {
      customField.setValue(fen);
      loadCustomFen(fen);
      return state.status;
    },
    openEditor: () => editorBtn.click(),
    setTheme: (name) => {
      storeBoardTheme(name);
      board2d.setBoardTheme(name);
    },
  };

  /* ---------------------------------------------------------- keyboard */

  function isTyping(target) {
    if (!target || !(target instanceof Element)) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }
  function onKeyDown(event) {
    if (document.querySelector('.dialog-overlay')) return;
    if (isTyping(event.target)) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape') {
      // If a piece is selected, let the board clear the selection first.
      if (state.selected) return;
      event.preventDefault();
      announce('Session paused — progress is saved.');
      toast('Session paused — progress is saved.', { kind: 'info' });
      return;
    }
    if (event.defaultPrevented) return;
    const key = event.key.toLowerCase();
    if (key === 'h') {
      event.preventDefault();
      requestHint();
    } else if (key === 's') {
      event.preventDefault();
      revealSolution();
    } else if (key === 'r') {
      event.preventDefault();
      retryPuzzle();
    } else if (event.key === 'Enter') {
      if (state.status === 'solved' || state.status === 'revealed') {
        event.preventDefault();
        nextPuzzle();
      }
    }
  }
  document.addEventListener('keydown', onKeyDown);

  /* ---------------------------------------------------------- boot */

  renderThemeChips();
  syncBand();
  modeControl.setValue(state.mode);
  customField.setValue(params.get('fen') || customField.getValue());
  renderAll();
  if (state.mode === 'custom') {
    state.status = 'free';
    renderAll();
    if (customField.getValue()) {
      const check = validateFen(customField.getValue());
      if (check.valid) loadCustomFen(customField.getValue());
    }
  } else {
    await loadNextPuzzle();
  }
  if (params.get('scenario') === 'fen-error') {
    customField.setValue('8/8/8/8/8/8/8 w - - 0 1');
    loadCustomFen(customField.getValue());
  }

  return () => {
    disposed = true;
    document.removeEventListener('keydown', onKeyDown);
    if (board2d) board2d.destroy();
    if (window.__tempo) delete window.__tempo.puzzles;
  };
}
