/**
 * Openings trainer: offline CC0 opening lookup, optional Lichess/Masters
 * explorer with cached/offline states, repertoire management and the
 * spaced-repetition drill (Again / Hard / Good / Easy).
 */
import { Chess } from '../vendor/chess.js/chess.js';
import { h, icon, announce, toast, openDialog, clear, storeBoardTheme, readStoredBoardTheme, resolveBoardTheme, effectiveTheme } from './ui.js';
import { Board2D } from './board2d.js';
import {
  panel,
  segmentedControl,
  emptyState,
  progressBar,
  ringGauge,
  fieldControl,
  noteRow,
  copyText,
} from './wave2-ui.js';
import {
  START_FEN,
  SRS_GRADES,
  applyUci,
  moveToUci,
  formatInterval,
  formatWdl,
  sortExplorerMoves,
  themeLabel,
  sanListFromUci,
  turnLabel,
} from './wave2-model.js';

const DEFAULT_EXPLORER_PATH = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4'];
const EXPLORER_TABS = [
  { value: 'local', label: 'Local' },
  { value: 'lichess', label: 'Lichess' },
  { value: 'masters', label: 'Masters' },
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

function pieceName(type) {
  return { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' }[type] || 'piece';
}

export async function mountOpenings(root, ctx) {
  const { api, params } = ctx;
  const themesData = ctx.boardThemesData || { themes: {}, defaults: { dark: 'midnight', light: 'linen' } };
  const paramBoard = params.get('board');

  const state = {
    repertoires: [],
    drillStats: null,
    health: null,
    filterRep: 'all',
    queue: [],
    index: 0,
    card: null,
    boardChess: new Chess(),
    status: 'loading', // loading | asking | correct | wrong | revealed | done | empty
    selected: null,
    hintText: '',
    hintVisible: false,
    feedback: null,
    lastArrow: null,
    reviewed: 0,
    correct: 0,
    tab: ['lichess', 'masters', 'local'].includes(params.get('tab')) ? params.get('tab') : 'local',
    explorerPath: [...DEFAULT_EXPLORER_PATH],
    localLookup: null,
    explorer: null,
    explorerError: null,
    explorerLoading: false,
    notes: '',
    loading: false,
    reviewBusy: false,
  };

  let disposed = false;
  let board2d = null;
  let lineChips = [];

  const screen = h('div', { class: 'screen screen--openings screen--w2' });

  /* ---------------------------------------------------------- board column */

  const drillChip = h('span', { class: 'chip chip--accent' }, icon('openings', { size: 14 }), 'Repertoire drill');
  const drillPrompt = h('span', { class: 'w2-prompt-title' }, 'White to move · find the repertoire move');
  const drillProgressText = h('span', { class: 'w2-prompt-index tnum' }, '0 of 0');
  const drillHead = h('div', { class: 'w2-prompt-strip' },
    h('div', { class: 'w2-prompt-main' }, drillChip, drillPrompt),
    h('div', { class: 'w2-prompt-side' }, drillProgressText),
  );

  const feedbackBar = h('div', { class: 'w2-feedback', role: 'status', 'aria-live': 'polite' });
  const boardMount = h('div', { class: 'board2d-mount' });
  const boardStack = h('div', { class: 'board-stack w2-board-stack' }, boardMount);
  const boardCol = h('div', { class: 'w2-board-col' }, drillHead, feedbackBar, boardStack);

  const lineCardHost = h('div', { class: 'w2-line-card' });
  const drillHintText = h('p', { class: 'w2-hint-text' }, 'Select a piece, then the square that remembers the repertoire line.');
  const drillActions = h('div', { class: 'w2-actions-row w2-drill-actions' },
    h('button', { type: 'button', class: 'btn btn--soft btn--sm', onclick: () => showHint() }, icon('hint', { size: 16 }), 'Show hint'),
    h('button', { type: 'button', class: 'btn btn--secondary btn--sm', onclick: () => revealMove() }, icon('eye', { size: 16 }), 'Reveal move'),
    h('button', { type: 'button', class: 'btn btn--secondary btn--sm', onclick: () => explainMove() }, icon('info', { size: 16 }), 'Explain'),
    h('button', { type: 'button', class: 'btn btn--ghost btn--sm', onclick: () => endDrill() }, icon('flag', { size: 16 }), 'End drill'),
  );
  const boardColumn = h('div', { class: 'w2-openings-board-col' }, boardCol, lineCardHost, drillHintText, drillActions);

  /* ---------------------------------------------------------- explorer column */

  const explorerTabs = segmentedControl({
    label: 'Opening explorer source',
    options: EXPLORER_TABS,
    value: state.tab,
    onChange: (value) => {
      state.tab = value;
      loadExplorer();
    },
  });
  const explorerBody = h('div', { class: 'w2-explorer-body' });
  const explorerCard = panel({ title: 'Opening explorer', iconName: 'openings', className: 'w2-explorer-card' },
    explorerTabs.el,
    explorerBody,
  );

  /* ---------------------------------------------------------- repertoire column */

  const dueCountEl = h('span', { class: 'w2-stat-value tnum' }, '0');
  const dueSubEl = h('span', { class: 'w2-muted' }, 'cards due today');
  const learnedRingHost = h('div', { class: 'w2-srs-ring' });
  const nextCardEl = h('span', { class: 'w2-muted' }, 'Next card —');
  const colorFilter = segmentedControl({
    label: 'Repertoire colour',
    options: [{ value: 'all', label: 'All' }, { value: 'white', label: 'White' }, { value: 'black', label: 'Black' }],
    value: 'all',
    onChange: (value) => {
      state.filterRep = value;
      renderSrs();
      rebuildQueue();
    },
  });
  const gradeRow = h('div', { class: 'w2-grade-row', role: 'group', 'aria-label': 'Spaced repetition grade' });
  const gradeButtons = new Map();
  for (const grade of SRS_GRADES) {
    const btn = h('button', {
      type: 'button',
      class: `w2-grade-btn w2-grade-btn--${grade.grade}`,
      'data-grade': grade.grade,
      'aria-label': `${grade.label} — next review in ${grade.text}`,
      onclick: () => gradeCard(grade.grade),
    }, h('span', { class: 'w2-grade-label' }, grade.label), h('span', { class: 'w2-grade-interval' }, grade.text));
    gradeButtons.set(grade.grade, btn);
    gradeRow.append(btn);
  }
  const startDrillBtn = h('button', {
    type: 'button',
    class: 'btn btn--primary w2-full',
    onclick: () => startDrill(),
  }, icon('play', { size: 18 }), 'Start 5-min drill');
  const srsCard = panel({ title: 'Spaced repetition', iconName: 'history', className: 'w2-srs-card' },
    h('div', { class: 'w2-srs-summary' },
      h('div', { class: 'w2-srs-due' }, dueCountEl, dueSubEl, nextCardEl),
      learnedRingHost,
    ),
    colorFilter.el,
    gradeRow,
    startDrillBtn,
    h('p', { class: 'card-note' }, 'Grades set the next due time: Again 1 min · Hard 6 min · Good 3 days · Easy 7 days.'),
  );

  const familiesBody = h('div', { class: 'w2-families' });
  const familiesCard = panel({
    title: 'Repertoire families',
    iconName: 'library',
    action: h('button', { type: 'button', class: 'link-btn', onclick: () => openAddRepertoire() }, icon('plus', { size: 14 }), 'Add'),
    className: 'w2-families-card',
  }, familiesBody);

  const healthBody = h('div', { class: 'w2-health' });
  const healthCard = panel({ title: 'Drill health', iconName: 'target', className: 'w2-health-card' }, healthBody);

  const notesTitle = h('h2', { class: 'card-title' }, 'Position notes');
  const notesBody = h('p', { class: 'w2-muted' }, 'Select a repertoire line to see why the move matters.');
  const notesTags = h('div', { class: 'w2-chip-row' });
  const notesCard = h('section', { class: 'card w2-card w2-notes-card' },
    h('div', { class: 'card-head' },
      icon('bookmark', { size: 20 }),
      notesTitle,
      h('div', { class: 'card-head-action' }, h('button', { type: 'button', class: 'link-btn', onclick: () => openNotesEditor() }, 'Edit')),
    ),
    h('div', { class: 'w2-card-body' }, notesTags, notesBody),
  );

  const rail = h('div', { class: 'w2-openings-rail' }, explorerCard, srsCard, familiesCard, healthCard, notesCard);

  screen.append(h('div', { class: 'w2-openings-grid' }, boardColumn, rail));
  root.append(screen);

  /* ---------------------------------------------------------- helpers */

  function filteredRepertoires() {
    if (state.filterRep === 'all') return state.repertoires;
    return state.repertoires.filter((r) => r.color === state.filterRep);
  }

  function currentRepertoire() {
    if (!state.card) return null;
    return state.repertoires.find((r) => String(r.id) === String(state.card.repertoire_id)) || null;
  }

  function repMovesSan(rep) {
    if (!rep) return [];
    if (Array.isArray(rep.moves_san) && rep.moves_san.length) return rep.moves_san;
    return sanListFromUci(START_FEN, rep.moves_uci || []).san;
  }

  function rebuildQueue() {
    // Re-filter the queue from the full repertoire cards when changing colour.
    rebuildQueueFromAll().catch(() => {});
  }

  async function rebuildQueueFromAll() {
    try {
      const due = await api.repertoireDue({ limit: 50 });
      const cards = (due.cards || []).filter((card) => {
        if (state.filterRep === 'all') return true;
        const rep = state.repertoires.find((r) => String(r.id) === String(card.repertoire_id));
        return rep?.color === state.filterRep;
      });
      state.queue = cards;
      state.index = 0;
      state.reviewed = 0;
      state.correct = 0;
      if (!cards.length) {
        state.card = null;
        state.status = 'empty';
        renderAll();
        return;
      }
      loadCard(cards[0]);
    } catch (error) {
      toast(error?.message || 'Could not load due cards.', { kind: 'warn' });
    }
  }

  function loadCard(card) {
    state.card = card;
    state.status = 'asking';
    state.selected = null;
    state.hintText = '';
    state.hintVisible = false;
    state.feedback = null;
    state.boardChess = new Chess(card.fen);
    state.lastArrow = null;
    if (board2d) {
      const solverTurn = state.boardChess.turn();
      board2d.setOrientation(solverTurn === 'b' ? 'black' : 'white');
      board2d.clearSelection({ silent: true });
    }
    renderAll();
    const rep = currentRepertoire();
    announce(`Drill card ${state.index + 1} of ${state.queue.length}. ${turnLabel(card.fen)}${rep ? ` in ${rep.name}` : ''}. Find the repertoire move.`);
  }

  function syncBoard() {
    if (!board2d) return;
    const interactive = state.status === 'asking';
    board2d.setInteractive(interactive);
    board2d.setPosition(state.boardChess.fen());
    board2d.setHighlights({
      lastMove: state.lastArrow,
      check: checkSquareFor(state.boardChess),
      selected: state.selected,
      legal: state.selected && interactive ? state.boardChess.moves({ square: state.selected, verbose: true }) : [],
    });
    board2d.setArrows(state.lastArrow ? [{ from: state.lastArrow.from, to: state.lastArrow.to, color: 'var(--color-accent)' }] : []);
  }

  function renderPrompt() {
    const card = state.card;
    const rep = currentRepertoire();
    if (!card) {
      drillPrompt.textContent = state.status === 'done' ? 'Drill complete' : state.status === 'empty' ? 'No cards due' : 'Repertoire drill';
      drillProgressText.textContent = `${state.reviewed} reviewed`;
      return;
    }
    const expected = card.expected_san || '';
    const side = turnLabel(card.fen);
    if (state.status === 'asking') drillPrompt.textContent = `${side} · find the repertoire move${rep ? ` in ${rep.name}` : ''}`;
    else if (state.status === 'correct') drillPrompt.textContent = `${side} · ${expected} — correct!`;
    else if (state.status === 'revealed') drillPrompt.textContent = `${side} · the move is ${expected}`;
    else drillPrompt.textContent = `${side} · ${rep ? rep.name : 'Repertoire'}`;
    drillProgressText.textContent = `${Math.min(state.index + 1, state.queue.length)} of ${state.queue.length}`;
  }

  function renderFeedback() {
    clear(feedbackBar);
    feedbackBar.className = 'w2-feedback';
    if (state.feedback) {
      const { kind, title, text } = state.feedback;
      feedbackBar.classList.add(`is-${kind}`);
      feedbackBar.append(
        h('span', { class: 'w2-feedback-icon' }, icon(kind === 'good' ? 'check' : kind === 'bad' ? 'x' : 'info', { size: 20 })),
        h('div', { class: 'w2-feedback-text' }, h('span', { class: 'w2-feedback-title' }, title), text ? h('span', { class: 'w2-feedback-detail' }, text) : null),
      );
    } else if (state.status === 'asking') {
      feedbackBar.classList.add('is-info');
      feedbackBar.append(
        h('span', { class: 'w2-feedback-icon' }, icon('openings', { size: 20 })),
        h('div', { class: 'w2-feedback-text' },
          h('span', { class: 'w2-feedback-title' }, 'Recall the line'),
          h('span', { class: 'w2-feedback-detail' }, 'Play the next move of your repertoire. After answering, grade how it felt.'),
        ),
      );
    } else if (state.status === 'done') {
      feedbackBar.classList.add('is-good');
      feedbackBar.append(
        h('span', { class: 'w2-feedback-icon' }, icon('check', { size: 20 })),
        h('div', { class: 'w2-feedback-text' },
          h('span', { class: 'w2-feedback-title' }, 'Drill complete'),
          h('span', { class: 'w2-feedback-detail' }, `${state.reviewed} card${state.reviewed === 1 ? '' : 's'} reviewed · ${state.correct} correct without reveal.`),
        ),
      );
    } else if (state.status === 'empty') {
      feedbackBar.classList.add('is-info');
      feedbackBar.append(
        h('span', { class: 'w2-feedback-icon' }, icon('check', { size: 20 })),
        h('div', { class: 'w2-feedback-text' },
          h('span', { class: 'w2-feedback-title' }, 'All caught up'),
          h('span', { class: 'w2-feedback-detail' }, 'No cards are due right now. Add a repertoire or come back later.'),
        ),
      );
    } else if (state.status === 'loading') {
      feedbackBar.classList.add('is-info');
      feedbackBar.append(
        h('span', { class: 'w2-feedback-icon' }, icon('refresh', { size: 20 })),
        h('div', { class: 'w2-feedback-text' }, h('span', { class: 'w2-feedback-title' }, 'Loading repertoire…')),
      );
    }
  }

  function renderLineCard() {
    clear(lineCardHost);
    const card = state.card;
    const rep = currentRepertoire();
    if (!card || !rep) {
      lineCardHost.append(h('p', { class: 'w2-muted' }, 'Repertoire line — start a drill to see your moves.'));
      return;
    }
    const san = repMovesSan(rep);
    lineChips = [];
    const flow = h('div', { class: 'w2-line-flow' });
    for (let i = 0; i < san.length; i += 1) {
      const number = Math.floor(i / 2) + 1;
      const isWhite = i % 2 === 0;
      const isNext = i === card.ply_index;
      const answered = state.status === 'correct' || state.status === 'revealed' || state.status === 'graded';
      const label = isNext && !answered ? '?' : san[i];
      if (isWhite) flow.append(h('span', { class: 'w2-line-num tnum' }, `${number}.`));
      flow.append(h('span', {
        class: `w2-line-chip${isNext ? ' is-next' : ''}`,
        'aria-current': isNext ? 'true' : null,
        'aria-label': isNext ? (answered ? `Move ${number} ${isWhite ? 'white' : 'black'}: ${san[i]}` : `Move ${number} ${isWhite ? 'white' : 'black'}: your move`) : null,
      }, label));
      lineChips.push(flow.lastChild);
    }
    const dueCount = state.queue.length - state.index;
    lineCardHost.append(
      h('div', { class: 'w2-line-head' },
        h('span', { class: 'w2-line-title' }, `${rep.name}${rep.eco ? ` · ${rep.eco}` : ''}`),
        h('span', { class: 'chip chip--neutral' }, `${dueCount} in drill`),
      ),
      flow,
      h('p', { class: 'card-note' }, `Line ${card.ply_index + 1} of ${san.length} · next review due ${formatInterval(card.interval_min || 0)}${card.reviews ? ` · reviewed ${card.reviews}×` : ''}`),
    );
  }

  function renderSrs() {
    const stats = state.drillStats || {};
    const health = state.health || {};
    const totalCards = health.total_cards ?? state.repertoires.reduce((n, r) => n + (r.card_count || 0), 0);
    const dueCards = state.queue.length ? Math.max(state.queue.length - state.index, 0) : (stats.due_count ?? health.due_cards ?? 0);
    dueCountEl.textContent = String(dueCards);
    dueSubEl.textContent = dueCards === 1 ? 'card due today' : 'cards due today';
    const learnedCards = health.learned_cards ?? state.repertoires.reduce((n, r) => n + Math.max(0, (r.card_count || 0) - (r.due_count || 0)), 0);
    clear(learnedRingHost).append(
      ringGauge(totalCards ? learnedCards / totalCards : 0, { label: 'Learned cards', text: `${learnedCards}/${totalCards}` }),
      h('span', { class: 'w2-muted' }, 'learned'),
    );
    if (state.card) {
      nextCardEl.textContent = `Next: ${state.card.expected_san || '—'} · ${currentRepertoire()?.name || 'Repertoire'}`;
    } else if (dueCards) {
      nextCardEl.textContent = 'Next card ready — press Start 5-min drill.';
    } else {
      nextCardEl.textContent = 'Nothing due — you are up to date.';
    }
    const hasCard = Boolean(state.card);
    for (const [grade, btn] of gradeButtons) {
      btn.disabled = !hasCard || state.reviewBusy;
      btn.classList.toggle('is-ready', hasCard && (state.status === 'correct' || state.status === 'revealed'));
      void grade;
    }
    startDrillBtn.disabled = state.reviewBusy;
  }

  function renderFamilies() {
    clear(familiesBody);
    if (!state.repertoires.length) {
      familiesBody.append(h('p', { class: 'w2-muted' }, 'No repertoires yet. Add one to start drilling.'));
      return;
    }
    for (const rep of state.repertoires) {
      const learned = Math.max(0, (rep.card_count || 0) - (rep.due_count || 0));
      familiesBody.append(h('div', { class: 'w2-family-row' },
        h('div', { class: 'w2-family-head' },
          h('span', { class: 'w2-family-name' }, rep.name),
          h('span', { class: 'chip chip--neutral' }, rep.color === 'black' ? 'Black' : 'White'),
          h('span', { class: 'w2-muted tnum' }, `${rep.card_count} lines · ${rep.due_count} due`),
        ),
        progressBar(learned, rep.card_count || 1, `${rep.name} learned lines`),
        h('div', { class: 'w2-family-actions' },
          h('button', {
            type: 'button',
            class: 'btn btn--ghost btn--sm',
            'aria-label': `Drill ${rep.name}`,
            onclick: () => startDrill(rep.id),
          }, icon('play', { size: 16 }), 'Drill'),
          h('button', {
            type: 'button',
            class: 'btn btn--ghost btn--sm',
            'aria-label': `Edit ${rep.name}`,
            onclick: () => openNotesEditor(rep),
          }, icon('more', { size: 16 }), 'Notes'),
        ),
      ));
    }
  }

  function renderHealth() {
    clear(healthBody);
    const health = state.health || {};
    const retention = health.retention != null ? Math.round(health.retention * 100) : 0;
    healthBody.append(
      h('div', { class: 'w2-health-grid' },
        h('div', { class: 'w2-health-cell' }, h('span', { class: 'w2-stat-value tnum' }, `${retention}%`), h('span', { class: 'w2-muted' }, 'retention')),
        h('div', { class: 'w2-health-cell' }, h('span', { class: 'w2-stat-value tnum' }, String(health.avg_moves_kept ?? 0)), h('span', { class: 'w2-muted' }, 'avg moves kept')),
        h('div', { class: 'w2-health-cell' }, h('span', { class: 'w2-stat-value tnum' }, String(health.total_cards ?? 0)), h('span', { class: 'w2-muted' }, 'total cards')),
        h('div', { class: 'w2-health-cell' }, h('span', { class: 'w2-stat-value tnum' }, String(health.due_cards ?? 0)), h('span', { class: 'w2-muted' }, 'due now')),
      ),
    );
  }

  function renderNotes() {
    const card = state.card;
    const rep = currentRepertoire();
    clear(notesTags);
    const expectedSan = card?.expected_san || '';
    notesTitle.textContent = expectedSan ? `Why ${expectedSan}?` : 'Position notes';
    if (!rep) {
      notesBody.textContent = 'Select a repertoire line to see why the move matters.';
      return;
    }
    notesTags.append(
      h('span', { class: 'chip chip--accent' }, `${rep.eco || '—'} · ${rep.name}`),
      h('span', { class: 'chip chip--neutral' }, rep.color === 'black' ? 'Black repertoire' : 'White repertoire'),
      h('span', { class: 'chip chip--neutral' }, expectedSan ? themeLabel('opening') === 'Opening' ? 'Opening move' : 'Opening move' : 'Line notes'),
    );
    const base = rep.notes || `Follows the ${rep.name}${rep.eco ? ` (${rep.eco})` : ''}. Develop pieces toward the centre, keep the king safe and follow the plan from your repertoire.`;
    notesBody.textContent = base;
  }

  function renderButtons() {
    for (const btn of drillActions.querySelectorAll('button')) btn.disabled = false;
  }

  function renderAll() {
    renderPrompt();
    renderFeedback();
    renderLineCard();
    renderSrs();
    renderFamilies();
    renderHealth();
    renderNotes();
    renderButtons();
    syncBoard();
  }

  /* ---------------------------------------------------------- explorer */

  async function loadExplorer() {
    state.explorerLoading = true;
    state.explorerError = null;
    renderExplorer();
    const pathSan = state.explorerPath.join(' ');
    try {
      const [local, online] = await Promise.all([
        api.openingsLookup({ play: pathSan }).catch((error) => ({ matched: false, error: error?.message })),
        api.explorer({ source: state.tab === 'local' ? 'masters' : state.tab, play: pathSan }).catch((error) => ({ available: false, error: error?.message, moves: [] })),
      ]);
      if (disposed) return;
      state.localLookup = local;
      state.explorer = online;
    } catch (error) {
      if (disposed) return;
      state.explorerError = error?.message || 'Explorer unavailable.';
    }
    state.explorerLoading = false;
    renderExplorer();
  }

  function renderExplorer() {
    clear(explorerBody);
    const online = state.explorer;
    const local = state.localLookup;
    const pathLabel = state.explorerPath.length ? state.explorerPath.join(' ') : '(starting position)';
    const name = local?.name || online?.opening?.name || 'Uncommon line';
    const eco = local?.eco || online?.opening?.eco || '—';
    const sourceIsLocal = state.tab === 'local';
    const showOffline = online && online.available === false;

    explorerBody.append(
      h('div', { class: 'w2-chip-row' },
        h('span', { class: 'chip chip--accent' }, `${eco} · ${name}`),
        h('span', { class: 'chip chip--neutral' }, sourceIsLocal ? 'Local CC0' : state.tab === 'lichess' ? 'Lichess' : 'Masters'),
        local?.matched ? h('span', { class: 'chip w2-chip-good' }, `CC0 · ${local.eco || '—'} ${local.name}`) : null,
        showOffline ? h('span', { class: 'chip w2-chip-warn' }, icon('info', { size: 12 }), 'Offline · cached') : null,
        online?.stale && !showOffline ? h('span', { class: 'chip w2-chip-warn' }, 'Cached') : null,
      ),
      h('p', { class: 'w2-muted w2-explorer-path' }, `Path: ${pathLabel}`),
      h('div', { class: 'w2-actions-row' },
        h('button', { type: 'button', class: 'btn btn--ghost btn--sm', onclick: () => { state.explorerPath = [...DEFAULT_EXPLORER_PATH]; loadExplorer(); } }, icon('refresh', { size: 16 }), 'Reset path'),
        h('button', { type: 'button', class: 'btn btn--ghost btn--sm', onclick: () => backExplorer() }, icon('chevron_left', { size: 16 }), 'Back'),
      ),
    );

    if (state.explorerError) {
      explorerBody.append(noteRow(state.explorerError, 'warn'));
    }
    if (state.explorerLoading && !online) {
      explorerBody.append(noteRow('Loading explorer…', 'info'));
      return;
    }
    if (sourceIsLocal) {
      explorerBody.append(noteRow(
        local?.matched
          ? `Offline CC0 opening name: ${local.name} (${local.eco})${local.ply ? ` after ${local.ply} plies` : ''}.`
          : 'No named opening matches this exact path in the offline CC0 index — you can still drill the line.',
        local?.matched ? 'good' : 'info',
      ));
    }
    if (!online) return;
    if (showOffline) {
      explorerBody.append(noteRow(online.error || 'No network connection — showing the cached explorer snapshot.', 'warn'));
    }
    const wdl = online.wdl || formatWdl(online.white, online.draws, online.black);
    const summary = h('div', { class: 'w2-wdl' },
      h('div', { class: 'w2-wdl-bar', role: 'img', 'aria-label': wdl.text },
        h('span', { class: 'w2-wdl-white', style: `width:${wdl.whitePct}%` }),
        h('span', { class: 'w2-wdl-draw', style: `width:${wdl.drawsPct}%` }),
        h('span', { class: 'w2-wdl-black', style: `width:${wdl.blackPct}%` }),
      ),
      h('div', { class: 'w2-wdl-labels' },
        h('span', null, `White ${wdl.whitePct}%`),
        h('span', null, `Draws ${wdl.drawsPct}%`),
        h('span', null, `Black ${wdl.blackPct}%`),
      ),
      h('p', { class: 'card-note' }, `${wdl.total ? `${wdl.total.toLocaleString('en-GB')} games · ` : ''}${online.source === 'masters' ? 'Lichess masters database' : 'Lichess opening explorer'} · ${online.stale ? 'cached' : 'live'}`),
    );
    explorerBody.append(summary);

    const moves = sortExplorerMoves(online.moves || []);
    if (!moves.length) {
      explorerBody.append(h('p', { class: 'w2-muted' }, showOffline ? 'No cached continuations for this position.' : 'No continuations recorded yet.'));
    } else {
      const total = moves.reduce((n, m2) => n + (m2.white || 0) + (m2.draws || 0) + (m2.black || 0), 0) || 1;
      const table = h('table', { class: 'w2-table w2-explorer-table' },
        h('caption', { class: 'sr-only' }, 'Explorer continuations for the current position'),
        h('thead', null, h('tr', null,
          h('th', { scope: 'col' }, 'Move'),
          h('th', { scope: 'col' }, 'Games'),
          h('th', { scope: 'col' }, 'Share'),
          h('th', { scope: 'col' }, 'W / D / B'),
        )),
        h('tbody', null, ...moves.map((move) => {
          const games = (move.white || 0) + (move.draws || 0) + (move.black || 0);
          const share = Math.round((games / total) * 100);
          const rowWdl = formatWdl(move.white, move.draws, move.black);
          return h('tr', null,
            h('td', null, h('button', {
              type: 'button',
              class: 'link-btn w2-explorer-move',
              'aria-label': `Play ${move.san} in the explorer`,
              onclick: () => playExplorerMove(move.san),
            }, move.san)),
            h('td', { class: 'tnum' }, games.toLocaleString('en-GB')),
            h('td', { class: 'tnum' }, `${share}%`),
            h('td', null,
              h('span', { class: 'w2-share-bar', 'aria-hidden': 'true' }, h('span', { style: `width:${share}%` })),
              h('span', { class: 'sr-only' }, rowWdl.text),
            ),
          );
        })),
      );
      explorerBody.append(h('div', { class: 'w2-table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Explorer continuations' }, table));
    }
    explorerBody.append(h('p', { class: 'card-note' }, `${online.attribution || 'Lichess open data'}${online.fromCache ? ' · from cache' : ''} · ${online.not_affiliated || 'Tempo is not affiliated with Lichess or Chess.com.'}`));
  }

  function backExplorer() {
    if (state.explorerPath.length) {
      state.explorerPath = state.explorerPath.slice(0, -1);
      loadExplorer();
    }
  }

  async function playExplorerMove(san) {
    const chess = new Chess();
    try {
      for (const m of state.explorerPath) chess.move(m);
      chess.move(san);
    } catch {
      toast('That move is not legal from this explorer position.', { kind: 'warn' });
      return;
    }
    state.explorerPath = [...state.explorerPath, san];
    await loadExplorer();
    announce(`Explorer path ${state.explorerPath.join(' ')}.`);
  }

  /* ---------------------------------------------------------- drill actions */

  async function handleUserMove(move) {
    if (state.status !== 'asking' || !state.card) return;
    const uci = moveToUci(move);
    const expected = state.card.expected_uci;
    const probe = new Chess(state.boardChess.fen());
    const applied = applyUci(probe, uci);
    if (!applied) return;
    state.selected = null;
    if (uci === expected) {
      state.boardChess = probe;
      state.lastArrow = { from: applied.from, to: applied.to };
      state.status = 'correct';
      state.correct += 1;
      state.feedback = { kind: 'good', title: `Correct — ${state.card.expected_san || applied.san}!`, text: 'Grade the card to schedule its next review: Again 1 min · Hard 6 min · Good 3 days · Easy 7 days.' };
      renderAll();
      announce(`Correct, ${state.card.expected_san || applied.san}. Grade the card.`);
      gradeButtons.get('good')?.focus();
    } else {
      state.status = 'wrong';
      state.feedback = { kind: 'bad', title: `Not quite — ${applied.san} is not the repertoire move`, text: 'The board was reset. Try again, or use Show hint / Reveal move.' };
      state.boardChess = new Chess(state.card.fen);
      state.lastArrow = null;
      renderAll();
      // Allow another attempt immediately after feedback.
      state.status = 'asking';
      announce(`Not quite. ${applied.san} is not the repertoire move. Try again.`, { assertive: true });
    }
  }

  function showHint() {
    if (!state.card) return;
    const chess = new Chess(state.card.fen);
    const move = chess.moves({ verbose: true }).find((m) => moveToUci(m) === state.card.expected_uci);
    const from = state.card.expected_uci.slice(0, 2);
    const to = state.card.expected_uci.slice(2, 4);
    state.hintText = move
      ? `Move the ${pieceName(move.piece)} from ${from} to ${to}.`
      : `Look for the move from ${from} to ${to}.`;
    drillHintText.textContent = state.hintText;
    drillHintText.classList.add('is-hint');
    announce(state.hintText);
  }

  function revealMove() {
    if (!state.card) return;
    const chess = new Chess(state.card.fen);
    const applied = applyUci(chess, state.card.expected_uci);
    if (!applied) return;
    state.boardChess = chess;
    state.lastArrow = { from: applied.from, to: applied.to };
    state.status = 'revealed';
    state.feedback = { kind: 'info', title: `The repertoire move is ${state.card.expected_san || applied.san}`, text: 'Grade the card to continue the drill.' };
    renderAll();
    announce(`Revealed: ${state.card.expected_san || applied.san}.`);
    gradeButtons.get('good')?.focus();
  }

  function explainMove() {
    const card = state.card;
    const rep = currentRepertoire();
    if (!card || !rep) {
      toast('Start a drill to see position notes.', { kind: 'info' });
      return;
    }
    const expected = card.expected_san || 'the move';
    const text = rep.notes || `Follows the ${rep.name}${rep.eco ? ` (${rep.eco})` : ''}.`;
    openDialog({
      title: `Why ${expected}?`,
      description: `${rep.name}${rep.eco ? ` · ${rep.eco}` : ''} · ${rep.color === 'black' ? 'Black' : 'White'} repertoire`,
      body: h('div', { class: 'w2-dialog-note' },
        h('p', null, text),
        noteRow('Moves are stored as UCI in your local repertoire; notes sync through the local SQLite profile.', 'info'),
        h('p', { class: 'card-note' }, `Line position ${card.ply_index + 1} · expected ${expected}`),
      ),
      footer: [
        h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => { document.querySelector('.dialog-overlay .dialog-x')?.click(); openNotesEditor(); } }, 'Edit notes'),
        h('button', { type: 'button', class: 'btn btn--primary', onclick: () => document.querySelector('.dialog-overlay .dialog-x')?.click() }, 'Close'),
      ],
    });
  }

  function openNotesEditor(targetRep = null) {
    const rep = targetRep || currentRepertoire() || state.repertoires[0];
    if (!rep) {
      toast('Add a repertoire first.', { kind: 'info' });
      return;
    }
    const noteField = fieldControl({
      id: 'rep-notes',
      label: `Notes for ${rep.name}`,
      value: rep.notes || '',
      placeholder: 'Why do you play this line? Plans, traps, memory cues…',
    });
    let dialog = null;
    dialog = openDialog({
      title: `Edit notes · ${rep.name}`,
      description: 'Notes appear in the Why-does-this-matter card during drills.',
      body: h('div', { class: 'w2-dialog-note' }, noteField.el),
      footer: [
        h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => dialog?.close() }, 'Cancel'),
        h('button', {
          type: 'button',
          class: 'btn btn--primary',
          onclick: async () => {
            try {
              await api.updateRepertoire(rep.id, { notes: noteField.getValue() });
              rep.notes = noteField.getValue();
              dialog?.close();
              renderNotes();
              toast('Repertoire notes saved.', { kind: 'good' });
              announce('Repertoire notes saved.');
            } catch (error) {
              noteField.setError(error?.message || 'Could not save notes.');
            }
          },
        }, icon('check', { size: 16 }), 'Save notes'),
      ],
      initialFocus: '#rep-notes',
    });
  }

  function openAddRepertoire() {
    let color = 'white';
    const nameField = fieldControl({ id: 'rep-new-name', label: 'Repertoire name', value: '', placeholder: 'Italian Game' });
    const movesField = fieldControl({
      id: 'rep-new-moves',
      label: 'Moves (SAN)',
      value: '',
      placeholder: 'e4 e5 Nf3 Nc6 Bc4',
      hint: 'Space-separated SAN moves from the starting position. Leave blank to use the sample Italian line.',
    });
    const colorControl = segmentedControl({
      label: 'Colour',
      options: [{ value: 'white', label: 'White' }, { value: 'black', label: 'Black' }],
      value: color,
      onChange: (value) => { color = value; },
    });
    const errorBox = h('div', { class: 'w2-inline-error', role: 'alert', hidden: true });
    let dialog = null;
    dialog = openDialog({
      title: 'Add repertoire',
      description: 'Cards are generated for every move in the line and scheduled with spaced repetition.',
      body: h('div', { class: 'w2-dialog-note' },
        nameField.el,
        movesField.el,
        h('div', { class: 'settings-row' }, h('span', { class: 'settings-label' }, 'Colour'), colorControl.el),
        errorBox,
      ),
      footer: [
        h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => dialog?.close() }, 'Cancel'),
        h('button', {
          type: 'button',
          class: 'btn btn--primary',
          onclick: async () => {
            const movesSan = (movesField.getValue().trim() || 'e4 e5 Nf3 Nc6 Bc4').split(/\s+/).filter(Boolean);
            try {
              const created = await api.createRepertoire({
                color,
                name: nameField.getValue().trim() || undefined,
                moves_san: movesSan,
              });
              dialog?.close();
              toast(`Repertoire created: ${created.name}.`, { kind: 'good' });
              announce(`Repertoire ${created.name} created.`);
              await refreshData();
            } catch (error) {
              errorBox.hidden = false;
              clear(errorBox).append(icon('x', { size: 16 }), h('span', null, error?.message || 'Could not create that repertoire.'));
            }
          },
        }, icon('plus', { size: 16 }), 'Create repertoire'),
      ],
      initialFocus: '#rep-new-name',
    });
  }

  async function gradeCard(grade) {
    if (!state.card || state.reviewBusy) return;
    state.reviewBusy = true;
    renderSrs();
    try {
      const res = await api.reviewCard(state.card.id, { grade });
      state.reviewed += 1;
      const label = SRS_GRADES.find((g) => g.grade === grade)?.label || grade;
      toast(`${label}: next review in ${res.interval_text || formatInterval(res.interval_min)}.`, { kind: 'good', duration: 3200 });
      announce(`${label}. Next review in ${res.interval_text || formatInterval(res.interval_min)}.`);
      state.card.expected_san = res.card?.expected_san || state.card.expected_san;
      await refreshAfterReview();
    } catch (error) {
      toast(error?.message || 'Could not save that review.', { kind: 'bad' });
    }
    state.reviewBusy = false;
    renderAll();
  }

  async function refreshAfterReview() {
    // Advance to the next due card without losing the reviewed one from the session count.
    const [health, due] = await Promise.all([
      api.repertoireStats().catch(() => state.health),
      api.repertoireDue({ limit: 50 }).catch(() => ({ cards: [] })),
    ]);
    if (disposed) return;
    state.health = health;
    const dueCards = (due.cards || []).filter((card) => {
      if (state.filterRep === 'all') return true;
      const rep = state.repertoires.find((r) => String(r.id) === String(card.repertoire_id));
      return rep?.color === state.filterRep;
    });
    state.queue = dueCards;
    state.index = 0;
    if (!dueCards.length) {
      state.card = null;
      state.status = 'done';
      // Refresh family due counts.
      const list = await api.listRepertoire().catch(() => null);
      if (list && !disposed) {
        state.repertoires = list.repertoires || [];
        state.drillStats = list.drill || null;
      }
      return;
    }
    // Continue with the next due card; keep progress labels reflecting reviewed count.
    const next = dueCards[0];
    state.card = next;
    state.status = 'asking';
    state.selected = null;
    state.hintText = '';
    state.hintVisible = false;
    state.feedback = {
      kind: 'info',
      title: 'Next card ready',
      text: `${turnLabel(next.fen)} · find the repertoire move.`,
    };
    state.boardChess = new Chess(next.fen);
    state.lastArrow = null;
    if (board2d) board2d.setOrientation(state.boardChess.turn() === 'b' ? 'black' : 'white');
    const list = await api.listRepertoire().catch(() => null);
    if (list && !disposed) {
      state.repertoires = list.repertoires || [];
      state.drillStats = list.drill || null;
    }
  }

  async function refreshData() {
    const [list, due, health] = await Promise.all([
      api.listRepertoire(),
      api.repertoireDue({ limit: 50 }),
      api.repertoireStats().catch(() => null),
    ]);
    if (disposed) return;
    state.repertoires = list.repertoires || [];
    state.drillStats = list.drill || null;
    state.health = health;
    const cards = (due.cards || []).filter((card) => {
      if (state.filterRep === 'all') return true;
      const rep = state.repertoires.find((r) => String(r.id) === String(card.repertoire_id));
      return rep?.color === state.filterRep;
    });
    state.queue = cards;
    state.index = 0;
    state.reviewed = 0;
    state.correct = 0;
    if (!cards.length) {
      state.card = null;
      state.status = 'empty';
    } else if (!state.card || state.status === 'done') {
      loadCard(cards[0]);
    } else {
      renderAll();
    }
  }

  async function startDrill(repertoireId = null) {
    state.loading = true;
    try {
      const query = repertoireId ? { repertoire_id: repertoireId, limit: 50 } : { limit: 50 };
      const due = await api.repertoireDue(query);
      if (disposed) return;
      let cards = due.cards || [];
      if (!repertoireId) {
        cards = cards.filter((card) => {
          if (state.filterRep === 'all') return true;
          const rep = state.repertoires.find((r) => String(r.id) === String(card.repertoire_id));
          return rep?.color === state.filterRep;
        });
      }
      if (!cards.length) {
        state.card = null;
        state.queue = [];
        state.status = 'empty';
        state.loading = false;
        renderAll();
        announce('No cards are due right now.');
        return;
      }
      state.queue = cards;
      state.index = 0;
      state.reviewed = 0;
      state.correct = 0;
      state.loading = false;
      loadCard(cards[0]);
      const firstSquare = boardMount.querySelector('[data-square]');
      if (firstSquare) firstSquare.focus();
      toast('5-minute drill started — answer and grade each card.', { kind: 'info', duration: 3200 });
    } catch (error) {
      state.loading = false;
      toast(error?.message || 'Could not start the drill.', { kind: 'warn' });
    }
  }

  function endDrill() {
    state.status = state.reviewed ? 'done' : 'empty';
    state.card = null;
    state.feedback = state.reviewed
      ? { kind: 'good', title: 'Drill ended', text: `${state.reviewed} card${state.reviewed === 1 ? '' : 's'} reviewed · ${state.correct} correct.` }
      : { kind: 'info', title: 'Drill ended', text: 'Progress is saved locally.' };
    renderAll();
    announce('Drill ended.');
  }

  /* ---------------------------------------------------------- debug API */

  window.__tempo = window.__tempo || {};
  window.__tempo.openings = {
    getState: () => ({
      status: state.status,
      tab: state.tab,
      explorerAvailable: state.explorer?.available ?? null,
      explorerStale: Boolean(state.explorer?.stale),
      localMatched: Boolean(state.localLookup?.matched),
      cardId: state.card?.id || null,
      expected: state.card?.expected_uci || null,
      fen: state.boardChess.fen(),
      queueLength: state.queue.length,
      reviewed: state.reviewed,
      correct: state.correct,
      dueText: dueCountEl.textContent,
      offlineNotice: Boolean(onlineNoticeVisible()),
    }),
    playUci: async (uci) => {
      if (!uci || uci.length < 4) return window.__tempo.openings.getState();
      await handleUserMove({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      return window.__tempo.openings.getState();
    },
    grade: async (grade) => {
      await gradeCard(grade);
      return window.__tempo.openings.getState();
    },
    startDrill: () => startDrill(),
    reveal: () => revealMove(),
    hint: () => showHint(),
    setTab: (tab) => {
      explorerTabs.setValue(tab);
      state.tab = tab;
      loadExplorer();
    },
    setExplorerPath: (san) => {
      state.explorerPath = Array.isArray(san) ? san : String(san).split(/\s+/).filter(Boolean);
      return loadExplorer();
    },
    selectRepertoire: (id) => startDrill(id),
    addRepertoire: () => openAddRepertoire(),
  };
  function onlineNoticeVisible() {
    return Boolean(state.explorer && state.explorer.available === false);
  }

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
    if (event.key.toLowerCase() === 'h' && state.status === 'asking') {
      event.preventDefault();
      showHint();
    }
  }
  document.addEventListener('keydown', onKeyDown);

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
      if (state.status !== 'asking') return [];
      try {
        return state.boardChess.moves({ square, verbose: true });
      } catch {
        return [];
      }
    },
    onMove: (move) => handleUserMove(move),
    onSelect: (square) => {
      state.selected = square;
      syncBoard();
    },
    onAnnounce: (message) => announce(message),
  });

  /* ---------------------------------------------------------- boot */

  try {
    const [list, due, health] = await Promise.all([
      api.listRepertoire(),
      api.repertoireDue({ limit: 50 }),
      api.repertoireStats().catch(() => null),
    ]);
    state.repertoires = list.repertoires || [];
    state.drillStats = list.drill || null;
    state.health = health;
    state.queue = due.cards || [];
    state.reviewed = 0;
    state.correct = 0;
    if (state.queue.length) {
      loadCard(state.queue[0]);
    } else {
      state.card = null;
      state.status = 'empty';
      renderAll();
    }
    await loadExplorer();
  } catch (error) {
    state.status = 'empty';
    renderAll();
    explorerBody.append(noteRow(error?.message || 'Openings data could not load.', 'warn'));
  }

  if (params.get('tab')) {
    state.tab = params.get('tab');
    explorerTabs.setValue(state.tab);
    await loadExplorer();
  }
  if (params.get('repertoire')) {
    const rep = state.repertoires.find((r) => String(r.id) === String(params.get('repertoire')));
    if (rep) startDrill(rep.id);
  }

  return () => {
    disposed = true;
    document.removeEventListener('keydown', onKeyDown);
    if (board2d) board2d.destroy();
    if (window.__tempo) delete window.__tempo.openings;
  };
}
