/**
 * Analysis / review / annotate screen.
 *
 * Combines the stored game, classification report (POST /api/analysis/moves
 * or classify), engine lines, an evaluation graph and persisted annotations /
 * variations (PUT /api/games/:id/annotations/:ply, POST /api/games/:id/variations).
 */
import { Chess } from '../vendor/chess.js/chess.js';
import {
  h,
  svg,
  icon,
  announce,
  toast,
  openDialog,
  clear,
  loadJson,
  navigate,
} from './ui.js';
import { Board2D } from './board2d.js';
import {
  panel,
  fieldControl,
  segmentedControl,
  classificationChip,
  resultChip,
  progressBar,
  emptyState,
  noteRow,
  downloadText,
  copyText,
} from './wave2-ui.js';
import {
  CLASS_ORDER,
  classificationInfo,
  formatDateShort,
  relativeTime,
} from './wave2-model.js';
import { formatEval, evalToWinProb, evalSummary } from './board-model.js';
import { resolveBoardTheme, readStoredBoardTheme, effectiveTheme } from './ui.js';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function moveNumberLabel(ply) {
  const number = Math.ceil(ply / 2);
  return `${number}${ply % 2 === 1 ? '.' : '...'}`;
}

function moveLabel(ply, moves) {
  const move = moves?.[ply - 1];
  return move ? `${moveNumberLabel(ply)} ${move.san}` : `Ply ${ply}`;
}

function evalValue(move) {
  if (!move) return 0;
  if (move.eval_mate != null) return move.eval_mate > 0 ? 900 : -900;
  return Number(move.eval_cp) || 0;
}

function evalForPly(moves, ply) {
  if (ply <= 0) {
    const first = moves?.[0];
    return { cp: first?.eval_cp != null ? Number(first.eval_cp) : 20, mate: null };
  }
  const move = moves[ply - 1];
  if (move?.eval_mate != null) return { cp: 0, mate: Number(move.eval_mate) };
  return { cp: Number(move?.eval_cp) || 0, mate: null };
}

function checkSquareForFen(fen) {
  try {
    const chess = new Chess(fen);
    if (!chess.inCheck()) return null;
    const turn = chess.turn();
    for (const row of chess.board()) {
      for (const cell of row) {
        if (cell && cell.type === 'k' && cell.color === turn) return cell.square;
      }
    }
  } catch {
    /* invalid fen */
  }
  return null;
}

export async function mountAnalyze(root, ctx, routeParams = null) {
  const { api, params } = ctx;
  const themesData = ctx.boardThemesData || { themes: {}, defaults: { dark: 'midnight', light: 'linen' } };
  const paramBoard = params.get('board');
  const scenario = params.get('scenario') || (routeParams?.params?.get?.('scenario')) || null;
  let gameId = routeParams?.gameId || params.get('game') || null;
  if (gameId) gameId = decodeURIComponent(gameId);

  let classesData = null;
  try {
    classesData = await loadJson('/data/move-classification.json');
  } catch {
    classesData = null;
  }

  const state = {
    gameId,
    game: null,
    games: [],
    moves: [],
    annotations: [],
    classes: classesData,
    ply: 0,
    status: 'loading', // loading | ready | running | error | empty
    error: null,
    report: null,
    counts: Object.fromEntries(CLASS_ORDER.map((k) => [k, 0])),
    accuracy: { white: null, black: null, overall: null },
    lines: [],
    linesTab: 'multipv',
    tablebase: null,
    tablebaseError: null,
    panelTab: 'moves',
    orientation: 'white',
    running: false,
    progress: { pct: 0, stage: '', classified: 0, total: 0 },
    partial: false,
    partialCount: 0,
    savedComment: '',
    variationError: null,
    annotationBusy: false,
    linesCache: new Map(),
    lastExport: null,
    lastSharedLine: null,
  };

  let disposed = false;
  let board2d = null;
  let lineToken = 0;
  let runTimer = null;

  const screen = h('div', { class: 'screen screen--analyze screen--w2' });
  root.append(screen);

  const summaryHost = h('div', { class: 'w2-analysis-summary-host' });
  const boardMount = h('div', { class: 'board2d-mount' });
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
  const boardStack = h('div', { class: 'board-stack w2-board-stack w2-analysis-board' }, boardMount);
  const boardRow = h('div', { class: 'board-row w2-board-row' }, evalWrap, boardStack);

  const navMoveLabel = h('span', { class: 'w2-nav-move' }, 'Initial position');
  const navClassHost = h('span', { class: 'w2-nav-class' });
  const navButtons = {};
  const navRow = h('div', { class: 'w2-nav-row' },
    h('div', { class: 'w2-nav-buttons', role: 'group', 'aria-label': 'Move navigation' },
      ...[
        ['first', 'chevron_left', 'First move', () => selectPly(0)],
        ['prev', 'chevron_left', 'Previous move (P or [)', () => selectPly(Math.max(0, state.ply - 1))],
        ['next', 'chevron_right', 'Next move (N or ])', () => selectPly(Math.min(state.moves.length, state.ply + 1))],
        ['last', 'chevron_right', 'Last move', () => selectPly(state.moves.length)],
        ['flip', 'flip', 'Flip board (F)', () => flipBoard()],
      ].map(([key, iconName, label, handler]) => {
        const btn = h('button', {
          type: 'button',
          class: 'btn btn--secondary btn--sm w2-nav-btn',
          'aria-label': label,
          title: label,
          onclick: handler,
        }, icon(iconName, { size: 18 }));
        if (key === 'first' || key === 'prev') btn.classList.add('w2-nav-back');
        navButtons[key] = btn;
        return btn;
      }),
    ),
    h('div', { class: 'w2-nav-current' },
      h('span', { class: 'chip chip--neutral tnum', id: 'analysis-ply-chip' }, '0 / 0'),
      navMoveLabel,
      navClassHost,
    ),
  );

  const exportPgnBtn = h('button', { type: 'button', class: 'btn btn--primary btn--sm', onclick: () => exportPgn() }, icon('download', { size: 16 }), 'Export PGN');
  const commentBtn = h('button', { type: 'button', class: 'btn btn--secondary btn--sm', onclick: () => focusComment() }, icon('bookmark', { size: 16 }), 'Comment');
  const copyArmBtn = h('button', { type: 'button', class: 'btn btn--secondary btn--sm', onclick: () => copyFen() }, icon('copy', { size: 16 }), 'Copy FEN');
  const shortCutNote = h('p', { class: 'w2-shortcut-line' }, 'N / P or [ / ] step moves · F flip board · click any move to annotate');
  const boardActions = h('div', { class: 'w2-actions-row w2-board-actions' }, exportPgnBtn, commentBtn, copyArmBtn);

  const graphHost = h('section', { class: 'card w2-graph-card', 'aria-label': 'Evaluation graph' });
  const boardCol = h('div', { class: 'w2-analysis-board-col' }, boardRow, navRow, boardActions, shortCutNote, graphHost);

  const reportHost = h('section', { class: 'card w2-card w2-report-card' });
  const linesHost = h('section', { class: 'card w2-card w2-lines-card' });
  const movesHost = h('section', { class: 'card w2-card w2-moves-ann-card' });
  const panelCol = h('div', { class: 'w2-analysis-panel' }, reportHost, linesHost, movesHost);

  screen.append(summaryHost, h('div', { class: 'w2-analysis-grid' }, boardCol, panelCol));

  /* ---------------------------------------------------------- helpers */

  function currentMove() {
    return state.ply > 0 ? state.moves[state.ply - 1] : null;
  }

  function currentFen() {
    if (state.ply <= 0) return state.game?.moves?.[0]?.fen_before || START_FEN;
    const move = state.moves[state.ply - 1];
    return move?.fen_after || move?.fen_before || START_FEN;
  }

  function annotationFor(ply) {
    return state.annotations.find((a) => Number(a.ply) === Number(ply)) || null;
  }

  function classInfoForMove(move) {
    const key = move?.classification;
    if (!key) return null;
    return classificationInfo(key, state.classes);
  }

  function buildClassifyInput(moves, count = moves.length) {
    const out = [];
    let prev = 20;
    for (let i = 0; i < Math.min(count, moves.length); i += 1) {
      const move = moves[i];
      const after = move.eval_mate != null
        ? (move.eval_mate > 0 ? 10000 - Math.abs(move.eval_mate) * 10 : -10000 + Math.abs(move.eval_mate) * 10)
        : (move.eval_cp != null ? Number(move.eval_cp) : prev);
      out.push({
        ply: move.ply,
        uci: move.uci,
        mover: move.ply % 2 === 1 ? 'white' : 'black',
        best_uci: move.bestmove_uci || move.uci,
        eval_before: prev,
        eval_after: after,
        is_book: move.classification === 'book',
      });
      prev = after;
    }
    return out;
  }

  function countsFromMoves(moves) {
    const counts = Object.fromEntries(CLASS_ORDER.map((k) => [k, 0]));
    for (const move of moves) {
      if (move.classification && move.classification in counts) counts[move.classification] += 1;
    }
    return counts;
  }

  async function ensureReport({ partialCount = null } = {}) {
    const moves = state.moves;
    if (!moves.length) return;
    const count = partialCount == null ? moves.length : Math.min(partialCount, moves.length);
    let report = null;
    if (moves.some((m) => m.eval_cp != null || m.eval_mate != null)) {
      try {
        report = await api.analysisClassify({ moves: buildClassifyInput(moves, count) });
      } catch {
        report = null;
      }
    }
    if (!report) {
      const subset = moves.slice(0, count);
      const counts = countsFromMoves(subset);
      const values = Object.values(counts);
      const classified = values.reduce((n, v) => n + v, 0);
      report = {
        moves: subset.map((move) => ({
          ply: move.ply,
          classification: move.classification,
          cp_loss: move.cp_loss,
          accuracy: null,
        })),
        counts,
        accuracy: {
          white: null,
          black: null,
          overall: state.game?.accuracy ?? null,
        },
        moves_classified: classified,
        moves_total: moves.length,
      };
    }
    if (disposed) return report;
    const byPly = new Map((report.moves || []).map((m) => [m.ply, m]));
    state.moves.forEach((move, index) => {
      if (index < count) {
        const entry = byPly.get(move.ply);
        if (entry) {
          if (entry.classification) move.classification = entry.classification;
          if (entry.cp_loss != null) move.cp_loss = entry.cp_loss;
          if (entry.best_uci && !move.bestmove_uci) move.bestmove_uci = entry.best_uci;
        }
      }
    });
    state.report = report;
    state.counts = partialCount != null ? countsFromMoves(state.moves.slice(0, count)) : (report.counts || countsFromMoves(state.moves));
    state.accuracy = report.accuracy || state.accuracy;
    if (state.accuracy.overall == null && state.game?.accuracy != null) state.accuracy.overall = state.game.accuracy;
    return report;
  }

  /* ---------------------------------------------------------- rendering */

  function renderSummary() {
    clear(summaryHost);
    if (state.status === 'error' || state.status === 'empty' || !state.game) return;
    const game = state.game;
    const headers = game.headers || {};
    const white = game.white || headers.White || 'White';
    const black = game.black || headers.Black || 'Black';
    const opening = game.opening_name || headers.Opening || 'Unknown opening';
    const eco = game.opening_eco || headers.ECO || '—';
    const total = state.moves.length;

    const gameSelect = h('select', { id: 'analysis-game-select', class: 'text-input w2-select w2-game-select', 'aria-label': 'Choose a game to review' },
      ...state.games.map((g) => h('option', { value: g.id }, `${g.white || 'White'} vs ${g.black || 'Black'} · ${g.opening_name || 'Unknown'}`)));
    gameSelect.value = String(game.id);
    gameSelect.addEventListener('change', () => {
      const nextId = gameSelect.value;
      if (nextId && nextId !== game.id) navigate(`/analyze/${encodeURIComponent(nextId)}`);
    });

    const statusChip = state.status === 'running'
      ? h('span', { class: 'chip w2-chip-warn' }, icon('refresh', { size: 12 }), 'Analysing…')
      : state.partial
        ? h('span', { class: 'chip w2-chip-warn' }, 'Partial analysis')
        : state.moves.some((m) => m.classification)
          ? h('span', { class: 'chip w2-chip-good' }, `Depth 22 · done`)
          : h('span', { class: 'chip chip--neutral' }, 'Not analysed');

    const actionBtn = state.status === 'running'
      ? h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => cancelAnalysis() }, icon('x', { size: 18 }), 'Cancel')
      : h('button', { type: 'button', class: 'btn btn--primary', onclick: () => runAnalysis() }, icon('analyze', { size: 18 }), state.moves.some((m) => m.classification) ? 'Re-analyse' : 'Analyse game');

    const summary = h('section', { class: 'card w2-analysis-summary' },
      h('div', { class: 'w2-summary-main' },
        resultChip(game.result),
        h('div', { class: 'w2-summary-players' },
          h('span', { class: 'w2-summary-title' }, `${white} vs ${black}`),
          h('span', { class: 'w2-muted' }, `${opening}${eco ? ` · ${eco}` : ''} · ${formatDateShort(game.played_at || game.created_at)} · ${formatTimeControl(game.time_control)}`),
        ),
      ),
      h('div', { class: 'w2-summary-side' },
        h('span', { class: 'chip chip--neutral tnum' }, `${total} moves`),
        statusChip,
        h('label', { for: 'analysis-game-select', class: 'sr-only' }, 'Game'),
        gameSelect,
        actionBtn,
      ),
    );
    if (state.status === 'running') {
      summary.append(h('div', { class: 'w2-analysis-progress' },
        h('div', { class: 'w2-progress-head' },
          h('span', { class: 'w2-progress-stage' }, state.progress.stage || 'Analysing game…'),
          h('span', { class: 'w2-muted tnum' }, `${state.progress.pct}% · ${state.progress.classified} of ${state.progress.total} moves`),
        ),
        progressBar(state.progress.pct, 100, 'Analysis progress'),
      ));
    }
    if (state.partial) {
      summary.append(h('div', { class: 'w2-inline-note' }, noteRow('Analysis was cancelled after the first moves shown. Press Re-analyse to finish the game.', 'warn')));
    }
    summaryHost.append(summary);
  }

  function formatTimeControl(value) {
    if (!value) return '—';
    const raw = String(value);
    if (raw.includes('+')) return raw;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) return `${Math.round(seconds / 60)}+0`;
    return raw;
  }

  function renderBoard() {
    if (!board2d) return;
    const fen = currentFen();
    const move = currentMove();
    const prev = state.ply > 1 ? state.moves[state.ply - 2] : null;
    const lastMove = move ? { from: move.uci.slice(0, 2), to: move.uci.slice(2, 4) } : prev ? { from: prev.uci.slice(0, 2), to: prev.uci.slice(2, 4) } : null;
    board2d.setOrientation(state.orientation);
    board2d.setPosition(fen);
    board2d.setHighlights({ lastMove, check: checkSquareForFen(fen), selected: null });
    board2d.setArrows([]);
    const best = move?.bestmove_uci || null;
    if (best && best.length >= 4) {
      board2d.setArrows([{ from: best.slice(0, 2), to: best.slice(2, 4), color: 'var(--color-accent)' }]);
    }
    const ev = evalForPly(state.moves, state.ply);
    const pct = Math.round(evalToWinProb(ev) * 100);
    evalFill.style.height = `${pct}%`;
    evalLabel.textContent = formatEval(ev);
    evalBar.setAttribute('aria-valuenow', String(pct));
    evalBar.setAttribute('aria-valuetext', `Evaluation ${formatEval(ev)}, ${evalSummary(ev)}`);
    if (state.orientation === 'black') evalBar.classList.add('is-flipped');
    else evalBar.classList.remove('is-flipped');

    document.getElementById('analysis-ply-chip').textContent = `${state.ply} / ${state.moves.length}`;
    navMoveLabel.textContent = state.ply > 0 ? moveLabel(state.ply, state.moves) : 'Initial position';
    clear(navClassHost);
    const info = classInfoForMove(move);
    if (info) navClassHost.append(classificationChip(move.classification, state.classes));
    else if (state.ply > 0) navClassHost.append(h('span', { class: 'w2-muted' }, 'Unclassified'));
    navButtons.prev.disabled = state.ply <= 0;
    navButtons.first.disabled = state.ply <= 0;
    navButtons.next.disabled = state.ply >= state.moves.length;
    navButtons.last.disabled = state.ply >= state.moves.length;
  }

  function graphSummary() {
    let biggest = null;
    for (let i = 1; i < state.moves.length; i += 1) {
      const delta = evalValue(state.moves[i]) - evalValue(state.moves[i - 1]);
      if (!biggest || Math.abs(delta) > Math.abs(biggest.delta)) biggest = { index: i, delta };
    }
    if (!biggest || Math.abs(biggest.delta) < 80) return 'Evaluation stayed roughly equal through the game.';
    const move = state.moves[biggest.index];
    const direction = biggest.delta > 0 ? 'White advantage grew' : 'Black advantage grew';
    return `${direction} after ${moveLabel(biggest.index + 1, state.moves)}, ${formatEval(evalForPly(state.moves, biggest.index + 1))}.`;
  }

  function renderGraph() {
    clear(graphHost);
    const moves = state.moves;
    const n = moves.length;
    const W = 600;
    const H = 120;
    const padL = 34;
    const padR = 12;
    const padT = 12;
    const padB = 24;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const xFor = (index) => padL + (n <= 0 ? 0 : (index / n) * plotW);
    const yFor = (cp) => {
      const clamped = Math.max(-600, Math.min(600, cp));
      return padT + plotH / 2 - (clamped / 600) * (plotH / 2);
    };
    const values = [0];
    for (const move of moves) values.push(evalValue(move));
    const points = values.map((v, i) => `${Math.round(xFor(i) * 10) / 10},${Math.round(yFor(v) * 10) / 10}`);
    const linePath = points.length > 1 ? `M${points.join(' L')}` : '';
    const areaPath = points.length > 1
      ? `${linePath} L${Math.round(xFor(n) * 10) / 10},${padT + plotH} L${padL},${padT + plotH} Z`
      : '';
    const summary = graphSummary();
    const label = `Evaluation graph: ${summary} ${n} plies.`;
    const currentX = xFor(state.ply);

    const graphSvg = svg('svg', {
      viewBox: `0 0 ${W} ${H}`,
      class: 'w2-graph-svg',
      role: 'img',
      'aria-label': label,
      preserveAspectRatio: 'none',
      width: '100%',
      height: '120',
    },
    svg('line', { x1: padL, y1: padT + plotH / 2, x2: W - padR, y2: padT + plotH / 2, class: 'w2-graph-mid' }),
    svg('line', { x1: padL, y1: padT, x2: padL, y2: padT + plotH, class: 'w2-graph-axis' }),
    svg('text', { x: 4, y: padT + 8, class: 'w2-graph-label' }, '+6'),
    svg('text', { x: 4, y: padT + plotH / 2 + 4, class: 'w2-graph-label' }, '0.0'),
    svg('text', { x: 4, y: padT + plotH, class: 'w2-graph-label' }, '−6'),
    areaPath ? svg('path', { d: areaPath, class: 'w2-graph-area' }) : null,
    linePath ? svg('path', { d: linePath, class: 'w2-graph-line', fill: 'none' }) : null,
    ...moves.map((move, index) => {
      if (move.classification !== 'blunder' && move.classification !== 'mistake') return null;
      const cx = xFor(index + 1);
      const cy = yFor(evalValue(move));
      return svg('circle', { cx: Math.round(cx * 10) / 10, cy: Math.round(cy * 10) / 10, r: 4, class: `w2-graph-dot w2-graph-dot--${move.classification}` });
    }),
    svg('line', { x1: Math.round(currentX * 10) / 10, y1: padT, x2: Math.round(currentX * 10) / 10, y2: padT + plotH, class: 'w2-graph-cursor' }),
    svg('circle', { cx: Math.round(currentX * 10) / 10, cy: Math.round(yFor(values[state.ply] || 0) * 10) / 10, r: 4, class: 'w2-graph-current' }),
    svg('text', { x: padL, y: H - 6, class: 'w2-graph-label' }, 'Move 0'),
    svg('text', { x: W - padR - 40, y: H - 6, class: 'w2-graph-label' }, `Move ${Math.ceil(n / 2)}`),
    );

    graphHost.append(
      h('div', { class: 'card-head' }, icon('analyze', { size: 20 }), h('h2', { class: 'card-title' }, 'Evaluation graph')),
      graphSvg,
      h('p', { class: 'w2-graph-summary' }, summary),
    );
  }

  function renderReport() {
    clear(reportHost);
    reportHost.append(
      h('div', { class: 'card-head' },
        icon('analyze', { size: 20 }),
        h('h2', { class: 'card-title' }, 'Game report'),
        h('div', { class: 'card-head-action' }, h('button', { type: 'button', class: 'link-btn', onclick: () => openFullReport() }, 'Full report')),
      ),
    );
    const acc = state.accuracy || {};
    const accText = (value) => (value == null ? '—' : `${Number(value).toFixed(1)}%`);
    reportHost.append(
      h('div', { class: 'w2-accuracy-row' },
        h('div', { class: 'w2-accuracy-cell' },
          h('span', { class: 'w2-muted' }, 'White'),
          h('span', { class: 'w2-accuracy-value tnum' }, accText(acc.white)),
        ),
        h('div', { class: 'w2-accuracy-cell' },
          h('span', { class: 'w2-muted' }, 'Black'),
          h('span', { class: 'w2-accuracy-value tnum' }, accText(acc.black)),
        ),
      ),
      h('div', { class: 'w2-count-grid' },
        ...CLASS_ORDER.map((key) => {
          const info = classificationInfo(key, state.classes);
          return h('div', { class: 'w2-count-tile', 'data-class': key },
            h('span', { class: 'w2-class-chip', 'data-class': key },
              h('span', { class: 'w2-class-glyph', 'aria-hidden': 'true' }, info.glyph),
              h('span', { class: 'w2-class-label' }, info.label),
            ),
            h('span', { class: 'w2-count-value tnum' }, String(state.counts?.[key] ?? 0)),
          );
        }),
      ),
      h('p', { class: 'card-note' }, state.status === 'running'
        ? `Partial results — ${state.report?.moves_classified ?? 0} of ${state.moves.length} moves classified so far.`
        : 'Grades pair colour, glyph and text. Accuracy uses the Lichess-style win-drop curve; cp-loss bands are 20/50/100/250.'),
    );
    if (!state.moves.some((m) => m.classification) && state.status !== 'running') {
      reportHost.append(h('div', { class: 'w2-inline-note' }, noteRow('No move grades yet — run the analysis to classify each move.', 'info')));
    }
  }

  async function loadLinesForCurrentPly() {
    if (state.status === 'error' || state.status === 'empty') return;
    const token = ++lineToken;
    const fen = currentFen();
    const ev = evalForPly(state.moves, state.ply);
    const cacheKey = `${fen}|${ev.cp}|${ev.mate ?? ''}`;
    let lines = state.linesCache.get(cacheKey);
    if (!lines) {
      try {
        lines = await api.analysisLines({ fen, cp: ev.cp, mate: ev.mate });
      } catch {
        lines = [];
      }
      if (disposed || token !== lineToken) return;
      state.linesCache.set(cacheKey, lines);
    }
    state.lines = lines || [];
    if (state.linesTab === 'tablebase') {
      try {
        state.tablebase = await api.tablebase(fen);
        state.tablebaseError = null;
      } catch (error) {
        state.tablebase = null;
        state.tablebaseError = error?.message || 'Tablebase unavailable.';
      }
      if (disposed || token !== lineToken) return;
    } else if (!state.tablebase) {
      try {
        const tb = await api.tablebase(fen);
        if (!disposed && token === lineToken) {
          state.tablebase = tb;
          state.tablebaseError = null;
        }
      } catch (error) {
        if (!disposed && token === lineToken) {
          state.tablebase = null;
          state.tablebaseError = error?.message || null;
        }
      }
    }
    if (token !== lineToken) return;
    renderLines();
  }

  function renderLines() {
    clear(linesHost);
    const linesTabs = segmentedControl({
      label: 'Engine line view',
      options: [
        { value: 'multipv', label: 'MultiPV 3' },
        { value: 'wdl', label: 'WDL' },
        { value: 'tablebase', label: 'Tablebase' },
      ],
      value: state.linesTab,
      onChange: (value) => {
        state.linesTab = value;
        if (value === 'tablebase') loadLinesForCurrentPly();
        else renderLines();
      },
    });
    linesHost.append(
      h('div', { class: 'card-head' },
        icon('bolt', { size: 20 }),
        h('h2', { class: 'card-title' }, 'Engine lines'),
        h('div', { class: 'card-head-action' }, linesTabs.el),
      ),
      h('p', { class: 'w2-muted w2-lines-position' }, `${state.ply > 0 ? moveLabel(state.ply, state.moves) : 'Initial position'} · ${formatEval(evalForPly(state.moves, state.ply))} · White POV`),
    );
    if (state.linesTab === 'tablebase') {
      const tb = state.tablebase;
      if (state.tablebaseError) {
        linesHost.append(noteRow(state.tablebaseError, 'warn'));
      } else if (!tb) {
        linesHost.append(noteRow('Looking up tablebase…', 'info'));
      } else if (!tb.available) {
        linesHost.append(noteRow(tb.error || tb.reason === 'too_many_pieces' ? 'More than 7 pieces — tablebase unavailable for this position; use the MultiPV lines.' : 'Tablebase unavailable for this position.', 'info'));
      } else {
        const category = { win: 'Win', loss: 'Loss', draw: 'Draw' }[tb.category] || String(tb.category || '—');
        linesHost.append(
          noteRow(`Tablebase: ${category} · DTZ ${tb.dtz ?? '—'} · DTM ${tb.dtm ?? '—'}`, 'good'),
          h('div', { class: 'w2-tb-moves' }, ...(tb.moves || []).slice(0, 5).map((move) => h('div', { class: 'w2-tb-move' },
            h('span', { class: 'mv-san' }, move.san),
            h('span', { class: 'w2-muted' }, `${move.category}${move.checkmate ? ' · checkmate' : ''}${move.dtz != null ? ` · DTZ ${move.dtz}` : ''}`),
          ))),
          tb.attribution ? h('p', { class: 'card-note' }, tb.attribution) : null,
        );
      }
    } else if (!state.lines.length) {
      linesHost.append(noteRow('No engine lines for this position yet — run analysis or install the local engine.', 'info'));
    } else if (state.linesTab === 'wdl') {
      for (const line of state.lines) {
        const wdl = line.wdl || { win: 33, draws: 34, loss: 33 };
        linesHost.append(h('div', { class: 'w2-wdl-line' },
          h('div', { class: 'w2-line-head' }, h('span', { class: 'mv-san' }, line.label || `Line ${line.rank}`), h('span', { class: 'tnum' }, formatEval(line.eval || { cp: 0 }))),
          h('div', { class: 'w2-wdl-bar', role: 'img', 'aria-label': `White ${wdl.win}% · Draws ${wdl.draws}% · Black ${wdl.loss}%` },
            h('span', { class: 'w2-wdl-white', style: `width:${wdl.win}%` }),
            h('span', { class: 'w2-wdl-draw', style: `width:${wdl.draws}%` }),
            h('span', { class: 'w2-wdl-black', style: `width:${wdl.loss}%` }),
          ),
          h('div', { class: 'w2-wdl-labels' }, h('span', null, `White ${wdl.win}%`), h('span', null, `Draws ${wdl.draws}%`), h('span', null, `Black ${wdl.loss}%`)),
          h('p', { class: 'w2-line-pv' }, line.pv),
        ));
      }
    } else {
      for (const line of state.lines) {
        linesHost.append(h('div', { class: 'w2-engine-line' },
          h('div', { class: 'w2-line-head' },
            h('span', { class: 'w2-line-rank' }, line.label || `Line ${line.rank}`),
            h('span', { class: 'w2-line-eval tnum' }, formatEval(line.eval || { cp: 0 })),
          ),
          h('p', { class: 'w2-line-pv' }, line.pv),
          progressBar(line.depth ?? 0, line.maxDepth ?? 24, 'depth'),
          h('span', { class: 'w2-muted tnum' }, `Depth ${line.depth ?? 0} / ${line.maxDepth ?? 24}`),
        ));
      }
    }
    linesHost.append(h('p', { class: 'card-note' }, 'Engine lines show SAN and depth/WDL only — raw UCI is never displayed.'));
  }

  function renderMoves() {
    clear(movesHost);
    const tabs = segmentedControl({
      label: 'Moves and annotations panel',
      options: [
        { value: 'moves', label: 'Moves' },
        { value: 'comments', label: 'Comments' },
        { value: 'variations', label: 'Variations' },
      ],
      value: state.panelTab,
      onChange: (value) => {
        state.panelTab = value;
        renderMoves();
      },
    });
    movesHost.append(
      h('div', { class: 'card-head' },
        icon('bookmark', { size: 20 }),
        h('h2', { class: 'card-title' }, 'Moves & annotations'),
        h('div', { class: 'card-head-action' }, tabs.el),
      ),
    );

    const tabsHost = h('div', { class: 'w2-moves-tab-body' });
    if (state.panelTab === 'moves') {
      if (!state.moves.length) {
        tabsHost.append(h('p', { class: 'w2-muted' }, 'This game has no moves to review.'));
      } else {
        const rows = [];
        for (let i = 0; i < state.moves.length; i += 2) {
          const whiteMove = state.moves[i];
          const blackMove = state.moves[i + 1] || null;
          rows.push(h('tr', { class: Number(state.ply) === whiteMove.ply || (blackMove && Number(state.ply) === blackMove.ply) ? 'is-current' : '' },
            h('th', { scope: 'row', class: 'mv-num tnum' }, `${Math.floor(i / 2) + 1}.`),
            h('td', null, moveButton(whiteMove)),
            h('td', null, blackMove ? moveButton(blackMove) : null),
          ));
        }
        tabsHost.append(h('div', { class: 'w2-table-wrap w2-moves-wrap', tabindex: '0', role: 'region', 'aria-label': 'Move list' },
          h('table', { class: 'w2-table w2-moves-table' },
            h('caption', { class: 'sr-only' }, 'Moves with classification; select a move to view or edit its annotation'),
            h('thead', null, h('tr', null, h('th', { scope: 'col' }, '#'), h('th', { scope: 'col' }, 'White'), h('th', { scope: 'col' }, 'Black'))),
            h('tbody', null, ...rows),
          ),
        ));
      }
    } else if (state.panelTab === 'comments') {
      const withComments = state.annotations.filter((a) => a.comment).sort((a, b) => a.ply - b.ply);
      if (!withComments.length) {
        tabsHost.append(h('p', { class: 'w2-muted' }, 'No comments yet — select a move and add one in the annotation card below.'));
      } else {
        tabsHost.append(h('div', { class: 'w2-comment-list' }, ...withComments.map((ann) => h('div', { class: 'w2-comment-item' },
          h('div', { class: 'w2-line-head' }, h('span', { class: 'w2-table-primary' }, moveLabel(ann.ply, state.moves)), h('button', { type: 'button', class: 'link-btn', onclick: () => selectPly(ann.ply) }, 'Jump')),
          h('p', { class: 'w2-comment-text' }, ann.comment),
        ))));
      }
    } else {
      const withVariations = state.annotations.filter((a) => (a.variations || []).length).sort((a, b) => a.ply - b.ply);
      if (!withVariations.length) {
        tabsHost.append(h('p', { class: 'w2-muted' }, 'No variations yet — add one for the selected move below.'));
      } else {
        tabsHost.append(h('div', { class: 'w2-comment-list' }, ...withVariations.flatMap((ann) => (ann.variations || []).map((variation, index) => h('div', { class: 'w2-comment-item' },
          h('div', { class: 'w2-line-head' },
            h('span', { class: 'w2-table-primary' }, `${moveNumberLabel(ann.ply)} alternative — ${formatVariation(ann.ply, variation)}`),
            h('button', { type: 'button', class: 'link-btn', onclick: () => selectPly(ann.ply) }, 'Jump'),
          ),
        )))));
      }
    }
    movesHost.append(tabsHost);

    /* selected-move annotation card */
    const move = currentMove();
    const ann = move ? annotationFor(state.ply) : null;
    const info = classInfoForMove(move);
    const annCard = h('div', { class: 'w2-ann-card' });
    if (!move) {
      annCard.append(h('p', { class: 'w2-muted' }, 'Select a move to see its grade, comment and variations.'));
    } else {
      const cpLoss = move.cp_loss != null ? `${move.cp_loss} cp${move.cp_loss >= 100 ? ` (${(move.cp_loss / 100).toFixed(2)} pawns)` : ''}` : '—';
      annCard.append(
        h('div', { class: 'w2-ann-head' },
          info ? classificationChip(move.classification, state.classes) : h('span', { class: 'chip chip--neutral' }, 'Unclassified'),
          h('span', { class: 'w2-ann-move' }, moveLabel(state.ply, state.moves)),
          h('span', { class: 'w2-muted tnum' }, `Centipawn loss: ${cpLoss}`),
        ),
      );
      const commentValue = ann?.comment || '';
      const commentInput = h('textarea', {
        id: 'analysis-comment',
        class: 'text-input w2-textarea w2-comment-input',
        rows: '2',
        placeholder: 'Add a comment…',
        'aria-label': `Comment on ${moveLabel(state.ply, state.moves)}`,
      });
      commentInput.value = commentValue;
      const saveCommentBtn = h('button', {
        type: 'button',
        class: 'btn btn--primary btn--sm',
        onclick: () => saveComment(commentInput.value),
      }, icon('check', { size: 16 }), 'Save comment');
      const deleteCommentBtn = h('button', {
        type: 'button',
        class: 'btn btn--ghost btn--sm',
        disabled: !ann?.comment,
        onclick: () => deleteComment(),
      }, icon('trash', { size: 16 }), 'Remove');
      annCard.append(
        h('div', { class: 'field w2-field w2-ann-comment' },
          h('label', { for: 'analysis-comment' }, 'Comment'),
          commentInput,
        ),
        h('div', { class: 'w2-actions-row' }, saveCommentBtn, deleteCommentBtn),
      );
      const variations = ann?.variations || [];
      if (variations.length) {
        annCard.append(h('div', { class: 'w2-variation-list' }, ...variations.map((variation, index) => h('div', { class: 'w2-variation-row' },
          h('span', { class: 'w2-var-chip' }, formatVariation(state.ply, variation)),
          h('button', { type: 'button', class: 'link-btn', onclick: () => promoteVariation(index) }, 'Use as mainline'),
          h('button', { type: 'button', class: 'link-btn', onclick: () => deleteVariation(index) }, 'Remove'),
        ))));
      }
      const varField = fieldControl({
        id: 'analysis-variation',
        label: 'Add a variation (SAN moves)',
        value: '',
        placeholder: 'e.g. Nf3 d5',
        hint: 'Alternatives start from the position before the selected move.',
      });
      annCard.append(
        h('div', { class: 'w2-ann-variation-add' }, varField.el,
          h('button', {
            type: 'button',
            class: 'btn btn--secondary btn--sm',
            onclick: () => addVariation(varField.getValue(), varField),
          }, icon('plus', { size: 16 }), 'Add variation'),
        ),
        h('div', { class: 'w2-ann-footer' },
          h('button', { type: 'button', class: 'link-btn', onclick: () => exportPgn() }, icon('download', { size: 14 }), 'Export PGN'),
          h('button', { type: 'button', class: 'link-btn', onclick: () => copyFen() }, icon('copy', { size: 14 }), 'Copy FEN'),
          h('button', { type: 'button', class: 'link-btn', onclick: () => shareLine() }, icon('share', { size: 14 }), 'Share line'),
        ),
      );
    }
    movesHost.append(annCard);
  }

  function moveButton(move) {
    const selected = Number(state.ply) === move.ply;
    const info = classInfoForMove(move);
    const label = `${moveLabel(move.ply, state.moves)}${info ? `, ${info.label}` : ''}`;
    return h('button', {
      type: 'button',
      class: `w2-move-btn${selected ? ' is-selected' : ''}${move.classification ? ` is-${move.classification}` : ''}`,
      'data-ply': move.ply,
      'aria-label': label,
      'aria-current': selected ? 'true' : null,
      onclick: () => selectPly(move.ply),
    },
    h('span', { class: 'mv-san' }, move.san),
    info ? h('span', { class: 'w2-class-chip w2-class-chip--compact', 'data-class': move.classification, title: info.label },
      h('span', { class: 'w2-class-glyph', 'aria-hidden': 'true' }, info.glyph),
      h('span', { class: 'sr-only' }, info.label),
    ) : null,
    );
  }

  function formatVariation(ply, variation) {
    const san = (variation?.moves || []).map((m) => m.san || m.uci).filter(Boolean);
    if (!san.length) return '(empty)';
    const prefix = `${Math.ceil(ply / 2)}${ply % 2 === 1 ? '.' : '...'}`;
    return `${prefix} ${san.join(' ')}`;
  }

  function renderAll() {
    renderSummary();
    renderBoard();
    renderGraph();
    renderReport();
    renderLines();
    renderMoves();
  }

  /* ---------------------------------------------------------- actions */

  function selectPly(ply) {
    const next = Math.max(0, Math.min(state.moves.length, Number(ply) || 0));
    if (next === state.ply) return;
    const hadMoveFocus = Boolean(document.activeElement?.classList?.contains('w2-move-btn'));
    state.ply = next;
    renderBoard();
    renderGraph();
    renderMoves();
    loadLinesForCurrentPly();
    if (hadMoveFocus) {
      const btn = movesHost.querySelector(`.w2-move-btn[data-ply="${next}"]`);
      if (btn) btn.focus();
    }
    announce(state.ply > 0 ? `${moveLabel(state.ply, state.moves)}.` : 'Initial position.');
  }

  function flipBoard() {
    state.orientation = state.orientation === 'white' ? 'black' : 'white';
    renderBoard();
    announce(state.orientation === 'white' ? 'Board flipped — White at the bottom.' : 'Board flipped — Black at the bottom.');
  }

  function focusComment() {
    const input = document.getElementById('analysis-comment');
    if (input) {
      state.panelTab = 'moves';
      renderMoves();
      const fresh = document.getElementById('analysis-comment');
      fresh?.focus();
    } else {
      toast('Select a move first to comment on it.', { kind: 'info' });
    }
  }

  async function saveComment(comment) {
    if (!state.game || state.ply <= 0 || state.annotationBusy) return;
    const text = String(comment || '').trim();
    state.annotationBusy = true;
    try {
      if (!text) {
        await api.deleteAnnotation(state.game.id, state.ply);
        state.annotations = state.annotations.filter((a) => Number(a.ply) !== Number(state.ply));
        toast('Comment removed.', { kind: 'info' });
        announce('Comment removed.');
      } else {
        const saved = await api.saveAnnotation(state.game.id, state.ply, { comment: text });
        upsertAnnotation(saved, { comment: text });
        toast('Comment saved.', { kind: 'good' });
        announce('Comment saved.');
      }
    } catch (error) {
      toast(error?.message || 'Could not save the comment.', { kind: 'bad' });
    }
    state.annotationBusy = false;
    renderMoves();
  }

  async function deleteComment() {
    if (!state.game || state.ply <= 0) return;
    try {
      await api.deleteAnnotation(state.game.id, state.ply);
      state.annotations = state.annotations.filter((a) => Number(a.ply) !== Number(state.ply));
      toast('Comment removed.', { kind: 'info' });
      announce('Comment removed.');
    } catch (error) {
      toast(error?.message || 'Could not remove the comment.', { kind: 'bad' });
    }
    renderMoves();
  }

  function upsertAnnotation(saved, patch = {}) {
    const ply = Number(saved?.ply ?? patch.ply ?? state.ply);
    const existing = annotationFor(ply);
    if (saved?.deleted) {
      state.annotations = state.annotations.filter((a) => Number(a.ply) !== ply);
      return;
    }
    const next = {
      ply,
      comment: saved?.comment ?? patch.comment ?? existing?.comment ?? '',
      nags: saved?.nags ?? patch.nags ?? existing?.nags ?? [],
      variations: saved?.variations ?? patch.variations ?? existing?.variations ?? [],
    };
    state.annotations = state.annotations.filter((a) => Number(a.ply) !== ply).concat(next).sort((a, b) => a.ply - b.ply);
  }

  async function addVariation(text, field) {
    if (!state.game || state.ply <= 0) return;
    const tokens = String(text || '').trim().split(/[\s,]+/).filter(Boolean);
    if (!tokens.length) {
      field?.setError('Enter at least one SAN move.');
      field?.input?.focus();
      return;
    }
    try {
      const result = await api.variations(state.game.id, { action: 'add', ply: state.ply, moves: tokens });
      if (result?.annotation) upsertAnnotation(result.annotation);
      field?.setError(null);
      field?.setValue('');
      toast('Variation added.', { kind: 'good' });
      announce(`Variation added: ${tokens.join(' ')}.`);
    } catch (error) {
      field?.setError(error?.message || 'Those moves are not legal here.');
      field?.input?.focus();
      toast(error?.message || 'Could not add that variation.', { kind: 'bad' });
    }
    renderMoves();
  }

  async function deleteVariation(index) {
    if (!state.game || state.ply <= 0) return;
    try {
      const result = await api.variations(state.game.id, { action: 'delete', ply: state.ply, index });
      if (result?.annotation) upsertAnnotation(result.annotation);
      toast('Variation removed.', { kind: 'info' });
      announce('Variation removed.');
    } catch (error) {
      toast(error?.message || 'Could not remove that variation.', { kind: 'bad' });
    }
    renderMoves();
  }

  async function promoteVariation(index) {
    if (!state.game || state.ply <= 0) return;
    try {
      const prevUiPly = state.ply;
      const result = await api.variations(state.game.id, { action: 'promote', ply: state.ply, variation_index: index });
      toast('Variation promoted to mainline.', { kind: 'good' });
      announce('Variation promoted to the mainline.');
      await reloadGameAfterPromote(prevUiPly, result);
    } catch (error) {
      toast(error?.message || 'Could not promote that variation.', { kind: 'bad' });
    }
  }

  async function reloadGameAfterPromote(promotedPly, result) {
    try {
      const game = await api.getGame(state.game.id);
      state.game = game;
      state.moves = game.moves || [];
      state.annotations = game.annotations || [];
      state.ply = Math.min(promotedPly, state.moves.length);
      await ensureReport();
      renderAll();
      loadLinesForCurrentPly();
    } catch (error) {
      toast(error?.message || 'Could not reload the game.', { kind: 'bad' });
      void result;
    }
  }

  async function exportPgn() {
    if (!state.game) return;
    try {
      const pgn = await api.exportPgn(state.game.id);
      state.lastExport = pgn;
      downloadText(`${state.game.id}.pgn`, pgn, 'application/x-chess-pgn');
      toast('Annotated PGN exported.', { kind: 'good' });
      announce('Annotated PGN exported.');
    } catch (error) {
      toast(error?.message || 'Could not export PGN.', { kind: 'bad' });
    }
  }

  async function copyFen() {
    await copyText(currentFen(), 'Current FEN copied.');
  }

  function shareLine() {
    const line = state.moves.map((move, index) => {
      const number = index % 2 === 0 ? `${Math.floor(index / 2) + 1}. ` : '';
      return `${number}${move.san}`;
    }).join(' ');
    state.lastSharedLine = line;
    copyText(line, 'Line copied to clipboard.');
  }

  function openFullReport() {
    const thresholds = [
      ['Best', 'played the engine’s top move'],
      ['Excellent', '≤ 20 cp loss'],
      ['Good', '≤ 50 cp loss'],
      ['Book', 'opening book move'],
      ['Inaccuracy', '≤ 100 cp loss'],
      ['Mistake', '≤ 250 cp loss'],
      ['Blunder', '> 250 cp loss'],
    ];
    let dialog = null;
    dialog = openDialog({
      title: 'Full game report',
      description: `${state.game?.white || 'White'} vs ${state.game?.black || 'Black'} · ${state.moves.length} plies classified`,
      body: h('div', { class: 'w2-dialog-note' },
        h('div', { class: 'w2-accuracy-row' },
          h('div', { class: 'w2-accuracy-cell' }, h('span', { class: 'w2-muted' }, 'White accuracy'), h('span', { class: 'w2-accuracy-value tnum' }, state.accuracy?.white != null ? `${Number(state.accuracy.white).toFixed(1)}%` : '—')),
          h('div', { class: 'w2-accuracy-cell' }, h('span', { class: 'w2-muted' }, 'Black accuracy'), h('span', { class: 'w2-accuracy-value tnum' }, state.accuracy?.black != null ? `${Number(state.accuracy.black).toFixed(1)}%` : '—')),
        ),
        h('table', { class: 'w2-table' },
          h('caption', { class: 'sr-only' }, 'Move classification counts'),
          h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Grade'), h('th', { scope: 'col' }, 'Count'), h('th', { scope: 'col' }, 'Rule'))),
          h('tbody', null, ...CLASS_ORDER.map((key, index) => h('tr', null,
            h('td', null, classificationChip(key, state.classes)),
            h('td', { class: 'tnum' }, String(state.counts?.[key] ?? 0)),
            h('td', null, thresholds[index]?.[1] || ''),
          ))),
        ),
        noteRow('Accuracy is the Lichess-style win-percentage-drop curve averaged per side. Grades never rely on colour alone.', 'info'),
      ),
      footer: [h('button', { type: 'button', class: 'btn btn--primary', onclick: () => dialog?.close() }, 'Close')],
    });
  }

  /* ---------------------------------------------------------- analysis jobs */

  function stopProgressTimer() {
    if (runTimer) clearInterval(runTimer);
    runTimer = null;
  }

  function startProgressSimulation(initial = 12) {
    stopProgressTimer();
    state.progress = { pct: initial, stage: 'Classifying moves…', classified: 0, total: state.moves.length };
    runTimer = setInterval(() => {
      if (state.status !== 'running') return;
      const nextPct = Math.min(88, state.progress.pct + 9);
      const classified = Math.round((nextPct / 100) * state.moves.length);
      state.progress = {
        pct: nextPct,
        stage: `Analysing move ${classified} of ${state.moves.length} · depth 18`,
        classified,
        total: state.moves.length,
      };
      renderSummary();
    }, 220);
  }

  async function runAnalysis() {
    if (!state.game || state.running) return;
    if (!state.moves.length) {
      toast('This game has no moves to analyse.', { kind: 'warn' });
      return;
    }
    state.running = true;
    state.status = 'running';
    state.partial = false;
    startProgressSimulation(12);
    renderAll();
    announce('Analysis started.');
    try {
      const payload = { game_id: state.game.id, max_depth: 22, multipv: 3 };
      const result = await api.analysisMoves(payload);
      if (disposed) return;
      stopProgressTimer();
      const report = result?.report;
      if (report) {
        state.report = report;
        state.accuracy = report.accuracy || state.accuracy;
        state.counts = report.counts || countsFromMoves(state.moves);
        const byPly = new Map((report.moves || []).map((m) => [m.ply, m]));
        for (const move of state.moves) {
          const entry = byPly.get(move.ply);
          if (entry) {
            move.classification = entry.classification || move.classification;
            move.cp_loss = entry.cp_loss ?? move.cp_loss;
            if (entry.best_uci) move.bestmove_uci = entry.best_uci;
          }
        }
      } else {
        await ensureReport();
      }
      state.game.analyzed = true;
      state.status = 'ready';
      state.progress = { pct: 100, stage: 'Analysis complete', classified: state.moves.length, total: state.moves.length };
      state.running = false;
      toast('Analysis complete.', { kind: 'good' });
      announce('Analysis complete.');
      state.linesCache.clear();
      renderAll();
      loadLinesForCurrentPly();
      await refreshGameList();
    } catch (error) {
      if (disposed) return;
      stopProgressTimer();
      state.running = false;
      state.status = 'ready';
      toast(error?.message || 'Analysis failed.', { kind: 'bad' });
      announce(`Analysis failed: ${error?.message || 'error'}`, { assertive: true });
      renderAll();
    }
  }

  async function runPartialScenario() {
    state.status = 'running';
    state.partialCount = Math.min(10, state.moves.length);
    state.progress = {
      pct: 45,
      stage: `Analysing move ${state.partialCount} of ${state.moves.length} · depth 18`,
      classified: state.partialCount,
      total: state.moves.length,
    };
    await ensureReport({ partialCount: state.partialCount });
    if (disposed) return;
    state.ply = state.partialCount;
    renderAll();
    loadLinesForCurrentPly();
    announce(`Analysis in progress: ${state.partialCount} of ${state.moves.length} moves classified.`);
  }

  function cancelAnalysis() {
    if (state.status === 'running' && !state.running) {
      // Partial (deterministic) scenario: keep partial results and offer Re-analyse.
      state.status = 'ready';
      state.partial = true;
      renderAll();
      toast('Analysis cancelled — partial results kept.', { kind: 'info' });
      announce('Analysis cancelled. Partial results are shown.');
      return;
    }
    if (state.running) {
      stopProgressTimer();
      state.running = false;
      state.status = 'ready';
      state.partial = state.report?.moves_classified < state.moves.length;
      renderAll();
      toast('Analysis cancelled — partial results kept.', { kind: 'info' });
      announce('Analysis cancelled. Partial results are shown.');
    }
  }

  async function refreshGameList() {
    try {
      const payload = await api.listGames({ limit: 50 });
      state.games = payload?.games || state.games;
    } catch {
      /* keep previous list */
    }
  }

  /* ---------------------------------------------------------- loading */

  async function loadGame() {
    state.status = 'loading';
    if (!gameId) {
      // Pick the most recent game for /analyze.
      try {
        const payload = await api.listGames({ limit: 20 });
        state.games = payload?.games || [];
        if (!state.games.length) {
          state.status = 'empty';
          renderEmpty();
          return;
        }
        gameId = state.games[0].id;
      } catch (error) {
        state.status = 'error';
        state.error = error?.message || 'Could not load games.';
        renderEmpty();
        return;
      }
    }
    try {
      const [game, listResult] = await Promise.all([
        api.getGame(gameId),
        api.listGames({ limit: 50 }).catch(() => ({ games: [] })),
      ]);
      if (disposed) return;
      state.games = listResult?.games?.length ? listResult.games : [game];
      state.game = game;
      state.gameId = game.id;
      state.moves = game.moves || [];
      state.annotations = (game.annotations || []).slice().sort((a, b) => a.ply - b.ply);
      state.ply = 0;
      state.linesCache.clear();
      state.report = null;
      state.counts = Object.fromEntries(CLASS_ORDER.map((k) => [k, 0]));
      state.accuracy = { white: null, black: null, overall: game.accuracy ?? null };
      state.partial = false;
      state.partialCount = 0;
      state.status = 'ready';
      state.error = null;

      if (scenario === 'running') {
        await runPartialScenario();
        return;
      }
      const hasEvals = state.moves.some((m) => m.eval_cp != null || m.eval_mate != null);
      const hasGrades = state.moves.some((m) => m.classification);
      if (hasEvals || hasGrades) {
        await ensureReport();
      }
      if (disposed) return;
      renderAll();
      await loadLinesForCurrentPly();
    } catch (error) {
      if (disposed) return;
      state.status = 'error';
      state.error = error?.code === 'game_not_found' ? 'That game could not be found in your library.' : (error?.message || 'Could not load that game.');
      renderEmpty();
    }
  }

  function renderEmpty() {
    clear(summaryHost);
    clear(boardCol);
    clear(panelCol);
    root.querySelector('.w2-analysis-grid')?.classList.add('is-empty');
    const host = root.querySelector('.w2-analysis-grid') || screen;
    if (state.status === 'empty') {
      host.append(emptyState({
        iconName: 'analyze',
        title: 'Nothing to analyse yet',
        text: 'Finish a game on Play or import a PGN in the Library, then come back to review it with engine lines, move grades and annotations.',
        actions: [
          h('a', { class: 'btn btn--primary btn--lg', href: '#/play' }, icon('play', { size: 18 }), 'Play vs engine'),
          h('a', { class: 'btn btn--secondary btn--lg', href: '#/library' }, icon('library', { size: 18 }), 'Open library'),
        ],
      }));
    } else {
      host.append(emptyState({
        iconName: 'info',
        title: 'This game could not be loaded',
        text: state.error || 'Something went wrong while loading the game.',
        actions: [
          h('a', { class: 'btn btn--primary btn--lg', href: '#/library' }, icon('library', { size: 18 }), 'Back to library'),
          h('button', { type: 'button', class: 'btn btn--secondary btn--lg', onclick: () => window.location.reload() }, icon('refresh', { size: 18 }), 'Reload'),
        ],
      }));
    }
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
    getLegalMoves: () => [],
    onAnnounce: (message) => announce(message),
    onFocusChange: () => {},
  });

  /* ---------------------------------------------------------- keyboard */

  function isTyping(target) {
    if (!target || !(target instanceof Element)) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }
  function onKeyDown(event) {
    if (event.defaultPrevented) return;
    if (document.querySelector('.dialog-overlay')) return;
    if (isTyping(event.target)) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (state.status !== 'ready') return;
    const key = event.key;
    if (key === 'n' || key === 'N' || key === ']') {
      event.preventDefault();
      selectPly(Math.min(state.moves.length, state.ply + 1));
    } else if (key === 'p' || key === 'P' || key === '[') {
      event.preventDefault();
      selectPly(Math.max(0, state.ply - 1));
    } else if (key === 'f' || key === 'F') {
      event.preventDefault();
      flipBoard();
    }
  }
  document.addEventListener('keydown', onKeyDown);

  /* ---------------------------------------------------------- debug API */

  const paramsGet = routeParams?.params?.get ? (name) => routeParams.params.get(name) : (name) => params.get(name);
  window.__tempo = window.__tempo || {};
  window.__tempo.analyze = {
    getState: () => ({
      status: state.status,
      gameId: state.gameId,
      ply: state.ply,
      moves: state.moves.length,
      classified: state.moves.filter((m) => m.classification).length,
      accuracy: state.accuracy,
      counts: state.counts,
      lines: state.lines.length,
      linesTab: state.linesTab,
      panelTab: state.panelTab,
      annotations: state.annotations.length,
      comment: annotationFor(state.ply)?.comment || '',
      variations: annotationFor(state.ply)?.variations?.length || 0,
      exported: state.lastExport ? state.lastExport.length : 0,
      shared: state.lastSharedLine,
      orientation: state.orientation,
      progress: { ...state.progress },
      partial: state.partial,
      boardFen: currentFen(),
    }),
    selectPly: (ply) => selectPly(ply),
    next: () => selectPly(Math.min(state.moves.length, state.ply + 1)),
    prev: () => selectPly(Math.max(0, state.ply - 1)),
    flip: () => flipBoard(),
    analyse: () => runAnalysis(),
    cancel: () => cancelAnalysis(),
    setLinesTab: (tab) => {
      state.linesTab = tab;
      renderLines();
      if (tab === 'tablebase') loadLinesForCurrentPly();
    },
    setPanelTab: (tab) => {
      state.panelTab = tab;
      renderMoves();
    },
    saveComment: (text) => saveComment(text),
    addVariation: (text) => addVariation(text, null),
    promoteVariation: (index) => promoteVariation(index),
    exportPgn: () => exportPgn(),
    copyFen: () => copyFen(),
    shareLine: () => shareLine(),
  };

  await loadGame();

  return () => {
    disposed = true;
    stopProgressTimer();
    document.removeEventListener('keydown', onKeyDown);
    if (board2d) board2d.destroy();
    if (window.__tempo) delete window.__tempo.analyze;
  };
}
