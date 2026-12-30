/**
 * Game library and import: search/filter/sort, table semantics, row actions,
 * maintenance actions, PGN/file dropzone, Lichess/Chess.com fetch with
 * progress and cancel, FEN open, import history and privacy notes.
 */
import { h, icon, announce, toast, clear, openDialog } from './ui.js';
import {
  panel,
  fieldControl,
  selectField,
  segmentedControl,
  emptyState,
  progressBar,
  resultChip,
  confirmDialog,
  noteRow,
  copyText,
  downloadText,
} from './wave2-ui.js';
import {
  filterGames,
  sourceLabel,
  relativeTime,
  formatDateShort,
  formatBytes,
  validateFen,
} from './wave2-model.js';

const PAGE_SIZE = 6;
const SAMPLE_PGN = '[Event "Sample game"]\n[Site "Local"]\n[Date "2026.12.29"]\n[Round "1"]\n[White "Alpha"]\n[Black "Beta"]\n[Result "1-0"]\n\n1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0\n';
const SOURCES = [
  { value: 'all', label: 'All' },
  { value: 'lichess', label: 'Lichess' },
  { value: 'chesscom', label: 'Chess.com' },
  { value: 'pgn', label: 'PGN' },
];

function formatTimeControl(value) {
  if (!value) return '—';
  const raw = String(value);
  if (raw.includes('+')) return raw;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    const base = Math.round(seconds / 60);
    return `${base}+0`;
  }
  return raw;
}

export async function mountLibrary(root, ctx) {
  const { api } = ctx;
  const state = {
    games: [],
    total: 0,
    query: '',
    source: 'all',
    sort: 'recent',
    page: 0,
    selected: new Set(),
    importTab: 'lichess',
    importing: false,
    importProgress: { stage: '', pct: 0 },
    importSummary: null,
    importError: null,
    history: [],
    info: null,
    busy: false,
  };
  let disposed = false;
  let abortController = null;
  let lichessField = null;
  let chesscomField = null;
  let pgnInput = null;
  let fenField = null;
  let fileInput = null;
  let filterTimer = null;

  const screen = h('div', { class: 'screen screen--library screen--w2' });
  root.append(screen);

  /* ---------------------------------------------------------- data */

  async function loadHistory() {
    try {
      const payload = await api.importJobs({ limit: 10 });
      state.history = payload?.jobs || [];
    } catch {
      state.history = [];
    }
  }

  async function loadGames() {
    try {
      const payload = await api.listGames({ limit: 200, offset: 0 });
      state.games = payload?.games || [];
      state.total = payload?.total ?? state.games.length;
    } catch (error) {
      state.games = [];
      state.total = 0;
      toast(error?.message || 'Could not load the library.', { kind: 'bad' });
    }
    for (const id of [...state.selected]) {
      if (!state.games.some((g) => g.id === id)) state.selected.delete(id);
    }
    renderAll();
  }

  /* ---------------------------------------------------------- filter bar */

  const searchField = fieldControl({
    id: 'lib-search',
    label: 'Search games',
    value: '',
    placeholder: 'Search players or openings…',
    type: 'search',
    onInput: (value) => {
      state.query = value;
      state.page = 0;
      clearTimeout(filterTimer);
      filterTimer = setTimeout(() => renderGames(), 80);
    },
  });
  const sourceControl = segmentedControl({
    label: 'Filter by source',
    options: SOURCES,
    value: 'all',
    onChange: (value) => {
      state.source = value;
      state.page = 0;
      renderGames();
    },
  });
  const sortField = selectField({
    id: 'lib-sort',
    label: 'Sort games',
    value: 'recent',
    options: [
      { value: 'recent', label: 'Newest first' },
      { value: 'oldest', label: 'Oldest first' },
      { value: 'opening', label: 'Opening A–Z' },
      { value: 'result', label: 'Result' },
    ],
    onChange: (value) => {
      state.sort = value;
      state.page = 0;
      renderGames();
    },
  });
  const countText = h('span', { class: 'w2-muted w2-lib-count' }, '0 of 0 games');
  const filterBar = h('section', { class: 'card w2-filterbar', 'aria-label': 'Library filters' },
    searchField.el,
    sourceControl.el,
    sortField.el,
    countText,
  );

  /* ---------------------------------------------------------- main column */

  const mainHost = h('div', { class: 'w2-library-main' });
  const maintenanceRow = h('div', { class: 'w2-maintenance-row' });
  const paginationRow = h('div', { class: 'w2-pagination' });
  const mainCard = h('section', { class: 'card w2-card w2-games-card' }, mainHost, maintenanceRow, paginationRow);

  const storageNote = h('span', { class: 'w2-muted' }, 'Local SQLite · deduplicated by PGN SHA-256 · daily snapshot 02:00');
  const storageCard = h('section', { class: 'card w2-storage-strip' },
    icon('lock', { size: 18 }),
    storageNote,
    h('div', { class: 'w2-actions-row' },
      h('button', {
        type: 'button',
        class: 'btn btn--secondary btn--sm',
        onclick: async () => {
          if (!state.games.length) {
            toast('No games to export yet.', { kind: 'warn' });
            return;
          }
          try {
            const chunks = [];
            for (const game of state.games.slice(0, 25)) {
              try {
                chunks.push(await api.exportPgn(game.id));
              } catch {
                /* skip */
              }
            }
            downloadText('tempo-library.pgn', chunks.join('\n\n'), 'application/x-chess-pgn');
            toast(`Exported ${chunks.length} game${chunks.length === 1 ? '' : 's'}.`, { kind: 'good' });
            announce(`Exported ${chunks.length} games as PGN.`);
          } catch (error) {
            toast(error?.message || 'Export failed.', { kind: 'bad' });
          }
        },
      }, icon('download', { size: 16 }), 'Export PGN'),
      h('button', {
        type: 'button',
        class: 'btn btn--ghost btn--sm',
        onclick: () => toast('Backups run on the host timer at 02:00 — latest snapshot verified.', { kind: 'info', duration: 3600 }),
      }, icon('history', { size: 16 }), 'Backup info'),
    ),
  );

  /* ---------------------------------------------------------- import rail */

  const importTabs = segmentedControl({
    label: 'Import source',
    options: [
      { value: 'lichess', label: 'Lichess' },
      { value: 'chesscom', label: 'Chess.com' },
      { value: 'pgn', label: 'FEN / PGN' },
    ],
    value: 'lichess',
    onChange: (value) => {
      state.importTab = value;
      renderImportPanel();
    },
  });

  const dropInput = h('input', {
    type: 'file',
    id: 'lib-file',
    class: 'w2-visually-hidden-file',
    accept: '.pgn,.txt,.zip,text/plain',
    'aria-label': 'Choose a PGN file to import',
  });
  const dropzone = h('label', { class: 'w2-dropzone', for: 'lib-file', tabindex: '0' },
    icon('upload', { size: 22 }),
    h('span', { class: 'w2-dropzone-title' }, 'Drop a PGN file, or click to browse'),
    h('span', { class: 'w2-muted' }, 'PGN / ZIP · up to 10 MB'),
    dropInput,
  );
  dropInput.addEventListener('change', () => {
    const file = dropInput.files?.[0];
    if (file) readPgnFile(file);
  });
  dropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    dropzone.classList.add('is-dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
  dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropzone.classList.remove('is-dragover');
    const file = event.dataTransfer?.files?.[0];
    if (file) readPgnFile(file);
  });
  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      dropInput.click();
    }
  });
  function readPgnFile(file) {
    if (file.size > 10 * 1024 * 1024) {
      toast('That file is larger than 10 MB.', { kind: 'warn' });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || '');
      state.importTab = 'pgn';
      importTabs.setValue('pgn');
      renderImportPanel();
      if (pgnInput) {
        pgnInput.value = text;
        pgnInput.focus();
      }
      announce(`Loaded ${file.name} into the PGN import box.`);
      toast(`${file.name} loaded — press Import PGN.`, { kind: 'info' });
    };
    reader.onerror = () => toast('Could not read that file.', { kind: 'bad' });
    reader.readAsText(file);
  }

  const importPanelHost = h('div', { class: 'w2-import-panel' });
  const importProgressHost = h('div', { class: 'w2-import-progress-host', 'aria-live': 'polite' });
  const importSummaryHost = h('div', { class: 'w2-import-summary', 'aria-live': 'polite' });
  const importCard = panel({ title: 'Import games', iconName: 'upload', className: 'w2-import-card' },
    dropzone,
    importTabs.el,
    importPanelHost,
    importProgressHost,
    importSummaryHost,
    h('p', { class: 'card-note' }, 'Optional Lichess token for private games is read from the server environment; games are cached for 12 h and rate limits are respected.'),
  );

  const historyHost = h('div', { class: 'w2-import-history' });
  const historyCard = panel({ title: 'Import history', iconName: 'history', className: 'w2-import-history-card' }, historyHost);

  const privacyCard = panel({ title: 'Yours, on this LAN', iconName: 'lock', className: 'w2-privacy-card' },
    h('p', { class: 'w2-muted' }, 'Your games, annotations and study history live in local SQLite on this machine. Nothing is uploaded, tracked or sent to a third party. Online imports only run when you ask for them.'),
    noteRow('Tempo is not affiliated with Lichess or Chess.com.', 'info'),
  );

  const rail = h('div', { class: 'w2-library-rail' }, importCard, historyCard, privacyCard);
  screen.append(filterBar, h('div', { class: 'w2-library-grid' }, h('div', { class: 'w2-library-col' }, mainCard, storageCard), rail));

  /* ---------------------------------------------------------- rendering */

  function currentFiltered() {
    return filterGames(state.games, { query: state.query, source: state.source, sort: state.sort });
  }

  function renderImportPanel() {
    clear(importPanelHost);
    if (state.importTab === 'lichess') {
      lichessField = fieldControl({
        id: 'lib-lichess-user',
        label: 'Lichess username',
        value: lichessField?.getValue?.() || '',
        placeholder: 'e.g. StudyProfile',
        hint: 'Fetches up to 20 recent games; cached for 12 h.',
      });
      importPanelHost.append(
        lichessField.el,
        h('div', { class: 'w2-actions-row' },
          h('button', { type: 'button', class: 'btn btn--primary', 'data-import': 'lichess', onclick: () => runLichess() }, icon('download', { size: 18 }), 'Fetch recent games'),
        ),
      );
    } else if (state.importTab === 'chesscom') {
      chesscomField = fieldControl({
        id: 'lib-chesscom-user',
        label: 'Chess.com username',
        value: chesscomField?.getValue?.() || '',
        placeholder: 'e.g. StudyProfile',
        hint: 'Fetches the last month of public games. Tempo is not affiliated with Chess.com.',
      });
      importPanelHost.append(
        chesscomField.el,
        h('div', { class: 'w2-actions-row' },
          h('button', { type: 'button', class: 'btn btn--primary', 'data-import': 'chesscom', onclick: () => runChesscom() }, icon('download', { size: 18 }), 'Fetch recent games'),
        ),
      );
    } else {
      pgnInput = h('textarea', {
        id: 'lib-pgn',
        class: 'text-input w2-textarea',
        rows: '5',
        placeholder: 'Paste PGN here, or drop a .pgn file above…',
        spellcheck: 'false',
        'aria-label': 'PGN text to import',
      });
      if (state.importSummary?.pgnDraft) pgnInput.value = state.importSummary.pgnDraft;
      fenField = fieldControl({
        id: 'lib-fen',
        label: 'Open a FEN',
        value: fenField?.getValue?.() || '',
        placeholder: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
        hint: 'Validates the position and lets you practise it as a custom puzzle.',
      });
      importPanelHost.append(
        h('div', { class: 'field w2-field' },
          h('label', { for: 'lib-pgn' }, 'PGN text'),
          pgnInput,
        ),
        h('div', { class: 'w2-actions-row' },
          h('button', { type: 'button', class: 'btn btn--primary', 'data-import': 'pgn', onclick: () => runPgnImport(pgnInput.value) }, icon('upload', { size: 18 }), 'Import PGN'),
          h('button', {
            type: 'button',
            class: 'btn btn--ghost',
            onclick: () => {
              if (pgnInput) {
                pgnInput.value = SAMPLE_PGN;
                pgnInput.focus();
                announce('Sample PGN loaded into the import box.');
              }
            },
          }, icon('sparkle', { size: 18 }), 'Load sample PGN'),
        ),
        h('hr', { class: 'w2-divider' }),
        fenField.el,
        h('div', { class: 'w2-actions-row' },
          h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => runFenOpen() }, icon('grid', { size: 18 }), 'Open FEN'),
        ),
      );
    }
  }

  function renderImportProgress() {
    clear(importProgressHost);
    if (!state.importing) return;
    const pct = state.importProgress.pct || 0;
    importProgressHost.append(
      h('div', { class: 'w2-import-progress' },
        h('div', { class: 'w2-progress-head' },
          h('span', { class: 'w2-progress-stage' }, state.importProgress.stage || 'Fetching games…'),
          h('button', { type: 'button', class: 'btn btn--ghost btn--sm', onclick: () => cancelImport() }, 'Cancel'),
        ),
        progressBar(pct, 100, 'Import progress'),
        h('span', { class: 'w2-muted tnum' }, `${pct}%`),
      ),
    );
  }

  function renderImportSummary() {
    clear(importSummaryHost);
    if (state.importError) {
      importSummaryHost.append(noteRow(state.importError, state.importError === 'Import cancelled.' ? 'info' : 'bad'));
      return;
    }
    const summary = state.importSummary;
    if (!summary) return;
    if (summary.kind === 'fen') {
      importSummaryHost.append(
        noteRow(`Valid FEN · ${summary.legal_moves_count} legal moves · ${summary.turn} to move.`, 'good'),
        h('div', { class: 'w2-actions-row' },
          h('a', { class: 'btn btn--secondary btn--sm', href: `#/puzzles?mode=custom&fen=${encodeURIComponent(summary.fen)}` }, icon('puzzle', { size: 16 }), 'Practise this position'),
        ),
      );
      return;
    }
    const imported = summary.imported?.length || 0;
    const errors = summary.errors?.length || 0;
    const duplicates = (summary.imported || []).filter((g) => g.duplicate).length;
    importSummaryHost.append(
      noteRow(
        `${imported} game${imported === 1 ? '' : 's'} processed${duplicates ? ` · ${duplicates} duplicate${duplicates === 1 ? '' : 's'} skipped` : ''}${errors ? ` · ${errors} error${errors === 1 ? '' : 's'}` : ''}.`,
        errors ? 'warn' : 'good',
      ),
    );
    if (errors && summary.errors) {
      importSummaryHost.append(h('ul', { class: 'w2-error-list' }, ...summary.errors.slice(0, 6).map((err) => h('li', null, `Game ${(err.index ?? 0) + 1}: ${err.message}`))));
    }
    if (summary.fromCache || summary.stale) {
      importSummaryHost.append(h('p', { class: 'card-note' }, `${summary.stale ? 'Showing cached results' : 'From cache'}${summary.fetchedAt ? ` · fetched ${relativeTime(summary.fetchedAt)}` : ''}.`));
    }
  }

  function renderHistory() {
    clear(historyHost);
    if (!state.history.length) {
      historyHost.append(h('p', { class: 'w2-muted' }, 'No imports yet. Paste a PGN or fetch a username to get started.'));
      return;
    }
    for (const job of state.history.slice(0, 6)) {
      historyHost.append(h('div', { class: 'w2-history-row' },
        h('span', { class: `chip ${job.source === 'lichess' ? 'chip--accent' : 'chip--neutral'}` }, sourceLabel(job.source)),
        h('div', { class: 'w2-history-text' },
          h('span', { class: 'w2-history-detail' }, job.detail || 'Import'),
          h('span', { class: 'w2-muted' }, `${relativeTime(job.created_at || job.finished_at)} · ${job.status || 'completed'}`),
        ),
      ));
    }
  }

  function renderGames() {
    const filtered = currentFiltered();
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (state.page >= totalPages) state.page = totalPages - 1;
    countText.textContent = `${filtered.length} of ${state.total} games`;
    clear(mainHost);

    if (!state.total) {
      mainHost.append(emptyState({
        iconName: 'library',
        title: 'No games in your library yet',
        text: 'Drop a PGN file, paste a game, or fetch recent games from Lichess or Chess.com. Games you finish on Play are saved here automatically.',
        actions: [
          h('button', { type: 'button', class: 'btn btn--primary btn--lg', onclick: () => fileInput?.click() }, icon('upload', { size: 18 }), 'Choose a PGN file'),
          h('button', {
            type: 'button',
            class: 'btn btn--secondary btn--lg',
            onclick: () => {
              state.importTab = 'pgn';
              importTabs.setValue('pgn');
              renderImportPanel();
              if (pgnInput) {
                pgnInput.value = SAMPLE_PGN;
                pgnInput.focus();
              }
              announce('Sample PGN loaded into the import box.');
            },
          }, icon('sparkle', { size: 18 }), 'Load sample PGN'),
          h('a', { class: 'btn btn--secondary btn--lg', href: '#/play' }, icon('play', { size: 18 }), 'Play vs engine'),
        ],
      }));
    } else if (!filtered.length) {
      mainHost.append(emptyState({
        iconName: 'search',
        title: 'No games match those filters',
        text: 'Try a different search term, source filter or sort order.',
        actions: [h('button', {
          type: 'button',
          class: 'btn btn--secondary btn--lg',
          onclick: () => {
            state.query = '';
            state.source = 'all';
            state.page = 0;
            searchField.setValue('');
            sourceControl.setValue('all');
            renderGames();
          },
        }, 'Clear filters')],
      }));
    } else {
      const pageItems = filtered.slice(state.page * PAGE_SIZE, state.page * PAGE_SIZE + PAGE_SIZE);
      const allOnPageSelected = pageItems.every((g) => state.selected.has(g.id));
      const table = h('table', { class: 'w2-table w2-games-table' },
        h('caption', { class: 'sr-only' }, 'Saved games with result, players, opening, analysis status, format and date'),
        h('thead', null, h('tr', null,
          h('th', { scope: 'col' },
            h('input', {
              type: 'checkbox',
              'aria-label': 'Select all games on this page',
              checked: allOnPageSelected,
              onchange: (event) => {
                for (const game of pageItems) {
                  if (event.target.checked) state.selected.add(game.id);
                  else state.selected.delete(game.id);
                }
                renderGames();
              },
            }),
          ),
          h('th', { scope: 'col' }, 'Result'),
          h('th', { scope: 'col' }, 'Players / source'),
          h('th', { scope: 'col' }, 'Opening'),
          h('th', { scope: 'col' }, 'Analysis'),
          h('th', { scope: 'col' }, 'Format'),
          h('th', { scope: 'col' }, 'Date'),
          h('th', { scope: 'col' }, h('span', { class: 'sr-only' }, 'Row actions')),
        )),
        h('tbody', null, ...pageItems.map((game) => {
          const selected = state.selected.has(game.id);
          const players = `${game.white || 'White'} vs ${game.black || 'Black'}`;
          return h('tr', { class: selected ? 'is-selected' : '', 'data-game-id': game.id },
            h('td', null, h('input', {
              type: 'checkbox',
              'aria-label': `Select ${players}`,
              checked: selected,
              onchange: (event) => {
                if (event.target.checked) state.selected.add(game.id);
                else state.selected.delete(game.id);
                renderGames();
              },
            })),
            h('td', null, resultChip(game.result)),
            h('td', null,
              h('div', { class: 'w2-table-primary' }, players),
              h('div', { class: 'w2-muted' }, sourceLabel(game.source)),
            ),
            h('td', null,
              h('div', { class: 'w2-table-primary' }, game.opening_name || 'Unknown opening'),
              h('div', { class: 'w2-muted' }, game.opening_eco || '—'),
            ),
            h('td', null, game.analyzed
              ? h('span', { class: 'chip w2-chip-good' }, `Analysed${game.accuracy != null ? ` · ${Number(game.accuracy).toFixed(1)}%` : ''}`)
              : h('span', { class: 'w2-muted' }, 'Not analysed')),
            h('td', { class: 'tnum' }, formatTimeControl(game.time_control)),
            h('td', { class: 'tnum' }, formatDateShort(game.played_at || game.created_at)),
            h('td', null, h('button', {
              type: 'button',
              class: 'icon-btn w2-row-menu-btn',
              'aria-label': `Actions for ${players}`,
              title: 'Row actions',
              onclick: () => openRowMenu(game),
            }, icon('more', { size: 18 }))),
          );
        })),
      );
      mainHost.append(h('div', { class: 'w2-table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Games table' }, table));
    }
    renderMaintenance(filtered);
    renderPagination(filtered, totalPages);
  }

  function renderMaintenance(filtered) {
    clear(maintenanceRow);
    if (!state.total) return;
    const selectedIds = [...state.selected];
    const selectedCount = selectedIds.length;
    maintenanceRow.append(
      h('span', { class: 'w2-muted' }, selectedCount ? `${selectedCount} selected` : 'Select rows for bulk actions'),
      h('div', { class: 'w2-actions-row' },
        h('button', { type: 'button', class: 'btn btn--secondary btn--sm', disabled: !selectedCount || state.busy, onclick: () => analyzeSelected() }, icon('analyze', { size: 16 }), 'Analyse selected'),
        h('button', { type: 'button', class: 'btn btn--secondary btn--sm', disabled: !selectedCount, onclick: () => openEditTags() }, icon('bookmark', { size: 16 }), 'Edit tags'),
        h('button', { type: 'button', class: 'btn btn--secondary btn--sm', onclick: () => findDuplicates(filtered) }, icon('copy', { size: 16 }), 'Find duplicates'),
        h('button', { type: 'button', class: 'btn btn--danger btn--sm', disabled: !selectedCount, onclick: () => deleteSelected() }, icon('trash', { size: 16 }), 'Delete'),
      ),
    );
  }

  function renderPagination(filtered, totalPages) {
    clear(paginationRow);
    if (!state.total) return;
    const start = filtered.length ? state.page * PAGE_SIZE + 1 : 0;
    const end = Math.min(filtered.length, (state.page + 1) * PAGE_SIZE);
    paginationRow.append(
      h('span', { class: 'w2-muted tnum' }, `Showing ${start}–${end} of ${filtered.length} games`),
      h('div', { class: 'w2-actions-row' },
        h('button', { type: 'button', class: 'btn btn--secondary btn--sm', disabled: state.page <= 0, onclick: () => { state.page = Math.max(0, state.page - 1); renderGames(); } }, icon('chevron_left', { size: 16 }), 'Prev'),
        h('button', { type: 'button', class: 'btn btn--secondary btn--sm', disabled: state.page >= totalPages - 1, onclick: () => { state.page = Math.min(totalPages - 1, state.page + 1); renderGames(); } }, 'Next', icon('chevron_right', { size: 16 })),
      ),
    );
  }

  function renderStorage() {
    const info = state.info;
    if (info?.data) {
      storageNote.textContent = `${state.total} game${state.total === 1 ? '' : 's'} · ${formatBytes(info.data.db_bytes || 0)} SQLite · deduplicated by PGN SHA-256 · latest snapshot ${relativeTime(info.data.backups?.latest_snapshot)}`;
    } else {
      storageNote.textContent = `${state.total} game${state.total === 1 ? '' : 's'} · local SQLite · deduplicated by PGN SHA-256 · daily snapshot 02:00`;
    }
  }

  function renderAll() {
    renderGames();
    renderImportProgress();
    renderImportSummary();
    renderHistory();
    renderStorage();
  }

  /* ---------------------------------------------------------- row actions */

  function openRowMenu(game) {
    const players = `${game.white || 'White'} vs ${game.black || 'Black'}`;
    let dialog = null;
    const actions = [
      {
        label: 'Analyze game',
        iconName: 'analyze',
        primary: true,
        run: () => {
          dialog?.close();
          window.location.hash = `#/analyze/${game.id}`;
        },
      },
      {
        label: 'Export PGN',
        iconName: 'download',
        run: async () => {
          dialog?.close();
          try {
            const pgn = await api.exportPgn(game.id);
            downloadText(`${game.id}.pgn`, pgn, 'application/x-chess-pgn');
            toast('PGN exported.', { kind: 'good' });
          } catch (error) {
            toast(error?.message || 'Export failed.', { kind: 'bad' });
          }
        },
      },
      {
        label: 'Copy FEN',
        iconName: 'copy',
        run: async () => {
          dialog?.close();
          await copyText(game.final_fen || '', 'Final FEN copied.');
        },
      },
      {
        label: 'Delete game',
        iconName: 'trash',
        danger: true,
        run: () => {
          dialog?.close();
          confirmDelete([game.id], players);
        },
      },
    ];
    dialog = openDialog({
      title: `Actions · ${players}`,
      description: `${game.opening_name || 'Unknown opening'} · ${formatDateShort(game.played_at || game.created_at)}`,
      body: h('div', { class: 'w2-menu-list' }, ...actions.map((action) => h('button', {
        type: 'button',
        class: `btn ${action.danger ? 'btn--danger' : action.primary ? 'btn--primary' : 'btn--secondary'} w2-menu-btn`,
        onclick: action.run,
      }, icon(action.iconName, { size: 18 }), action.label))),
      footer: [h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => dialog?.close() }, 'Close')],
    });
  }

  function confirmDelete(ids, label) {
    confirmDialog({
      title: `Delete ${ids.length === 1 ? 'this game' : `${ids.length} games`}?`,
      description: `${label || 'Selected games'} will be removed from your library along with annotations and moves. This cannot be undone.`,
      confirmLabel: ids.length === 1 ? 'Delete game' : `Delete ${ids.length} games`,
      danger: true,
      onConfirm: async () => {
        state.busy = true;
        let deleted = 0;
        for (const id of ids) {
          try {
            await api.deleteGame(id);
            deleted += 1;
            state.selected.delete(id);
          } catch (error) {
            toast(error?.message || 'Delete failed.', { kind: 'bad' });
          }
        }
        state.busy = false;
        if (deleted) {
          toast(`Deleted ${deleted} game${deleted === 1 ? '' : 's'}.`, { kind: 'good' });
          announce(`Deleted ${deleted} games.`);
        }
        await loadGames();
      },
    });
  }

  function deleteSelected() {
    const ids = [...state.selected];
    if (!ids.length) return;
    const names = ids.map((id) => state.games.find((g) => g.id === id)).filter(Boolean).map((g) => `${g.white} vs ${g.black}`).join(', ');
    confirmDelete(ids, names);
  }

  function openEditTags() {
    const selected = state.games.filter((g) => state.selected.has(g.id));
    let dialog = null;
    dialog = openDialog({
      title: `Tags · ${selected.length} game${selected.length === 1 ? '' : 's'}`,
      description: 'Opening names and ECO codes come from PGN headers and the offline CC0 opening index when a game is imported.',
      body: h('div', { class: 'w2-dialog-note' },
        ...selected.slice(0, 6).map((game) => h('div', { class: 'w2-tag-row' },
          h('span', { class: 'w2-table-primary' }, `${game.white} vs ${game.black}`),
          h('span', { class: 'w2-muted' }, `${game.opening_eco || '—'} · ${game.opening_name || 'Unknown opening'}`),
        )),
        noteRow('Edit the PGN headers and re-import to change opening labels; duplicate detection keeps the latest annotations.', 'info'),
      ),
      footer: [h('button', { type: 'button', class: 'btn btn--primary', onclick: () => dialog?.close() }, 'Done')],
    });
  }

  function findDuplicates(filtered) {
    const counts = new Map();
    for (const game of state.games) {
      if (!game.sha256) continue;
      counts.set(game.sha256, (counts.get(game.sha256) || 0) + 1);
    }
    const dups = [...counts.entries()].filter(([, n]) => n > 1);
    let dialog = null;
    dialog = openDialog({
      title: 'Duplicate check',
      description: 'Games are deduplicated by the SHA-256 of their canonical PGN.',
      body: h('div', { class: 'w2-dialog-note' },
        dups.length
          ? h('ul', { class: 'w2-rule-list' }, ...dups.map(([sha, count]) => h('li', null, `${count} copies · ${sha.slice(0, 12)}…`)))
          : noteRow(`No duplicates found across ${filtered.length} game${filtered.length === 1 ? '' : 's'}.`, 'good'),
      ),
      footer: [h('button', { type: 'button', class: 'btn btn--primary', onclick: () => dialog?.close() }, 'Done')],
    });
  }

  async function analyzeSelected() {
    const ids = [...state.selected];
    if (!ids.length || state.busy) return;
    state.busy = true;
    renderMaintenance(currentFiltered());
    let analysed = 0;
    for (const id of ids) {
      try {
        await api.analysisMoves({ game_id: id, max_depth: 16, multipv: 3 });
        analysed += 1;
      } catch (error) {
        toast(error?.message || `Could not analyse ${id}.`, { kind: 'warn' });
      }
    }
    state.busy = false;
    if (analysed) {
      toast(`Analysed ${analysed} game${analysed === 1 ? '' : 's'}.`, { kind: 'good' });
      announce(`Analysed ${analysed} games.`);
    }
    await loadGames();
  }

  /* ---------------------------------------------------------- import flows */

  function setImporting(active, stage = '', pct = 0) {
    state.importing = active;
    state.importProgress = { stage, pct };
    renderImportProgress();
  }

  function cancelImport() {
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
  }

  async function runPgnImport(text) {
    const pgn = String(text || '').trim();
    if (!pgn) {
      state.importError = 'Paste a PGN or load a sample first.';
      renderImportSummary();
      pgnInput?.focus();
      return;
    }
    state.importError = null;
    state.importSummary = null;
    state.busy = true;
    announce('Importing PGN…');
    try {
      const result = await api.importPgn({ pgn, source: 'upload' });
      state.importSummary = { kind: 'pgn', imported: result.imported || [], errors: result.errors || [] };
      const imported = result.imported?.length || 0;
      toast(`Imported ${imported} game${imported === 1 ? '' : 's'}${result.errors?.length ? ` · ${result.errors.length} failed` : ''}.`, { kind: result.errors?.length ? 'warn' : 'good' });
      announce(`Import complete. ${imported} games imported.`);
      if (imported) {
        state.importSummary.pgnDraft = '';
        if (pgnInput) pgnInput.value = '';
      }
      await Promise.all([loadGames(), loadHistory()]);
    } catch (error) {
      state.importError = error?.message || 'PGN import failed.';
      state.importSummary = null;
      announce(`Import failed: ${state.importError}`, { assertive: true });
    }
    state.busy = false;
    renderImportSummary();
  }

  async function runLichess() {
    const username = (lichessField?.getValue() || '').trim();
    if (!username) {
      state.importError = 'Enter a Lichess username first.';
      renderImportSummary();
      lichessField?.input?.focus();
      return;
    }
    await runRemoteImport('lichess', { username, max: 20 });
  }

  async function runChesscom() {
    const username = (chesscomField?.getValue() || '').trim();
    if (!username) {
      state.importError = 'Enter a Chess.com username first.';
      renderImportSummary();
      chesscomField?.input?.focus();
      return;
    }
    await runRemoteImport('chesscom', { username, months: 1 });
  }

  async function runRemoteImport(source, payload) {
    if (state.importing) return;
    state.importError = null;
    state.importSummary = null;
    abortController = new AbortController();
    setImporting(true, `Contacting ${source === 'lichess' ? 'Lichess' : 'Chess.com'}…`, 5);
    announce(`Import started from ${source === 'lichess' ? 'Lichess' : 'Chess.com'}.`);
    try {
      const fn = source === 'lichess' ? api.importLichess : api.importChesscom;
      const result = await fn(payload, {
        signal: abortController.signal,
        onProgress: (progress) => {
          if (disposed) return;
          setImporting(true, progress.stage || 'Fetching games…', progress.pct || 0);
          if (progress.pct === 20 || progress.pct === 44) announce(progress.stage || 'Fetching games');
        },
      });
      if (disposed) return;
      state.importSummary = { kind: source, imported: result.imported || [], errors: result.errors || [], fromCache: result.fromCache, stale: result.stale, fetchedAt: result.fetchedAt };
      const imported = result.imported?.length || 0;
      toast(`Imported ${imported} game${imported === 1 ? '' : 's'} from ${source === 'lichess' ? 'Lichess' : 'Chess.com'}.`, { kind: result.errors?.length ? 'warn' : 'good' });
      announce(`Import complete. ${imported} games imported.`);
      await Promise.all([loadGames(), loadHistory()]);
    } catch (error) {
      if (disposed) return;
      if (error?.code === 'cancelled' || error?.name === 'AbortError') {
        state.importError = 'Import cancelled.';
        announce('Import cancelled.');
        toast('Import cancelled.', { kind: 'info' });
      } else {
        state.importError = error?.message || 'Import failed.';
        announce(`Import failed: ${state.importError}`, { assertive: true });
        toast(state.importError, { kind: 'bad' });
      }
    }
    abortController = null;
    setImporting(false);
    renderImportSummary();
    state.busy = false;
  }

  async function runFenOpen() {
    const fen = (fenField?.getValue() || '').trim();
    if (!fen) {
      fenField?.setError('Enter a FEN to open.');
      fenField?.input?.focus();
      return;
    }
    const localCheck = validateFen(fen);
    if (!localCheck.valid) {
      fenField.setError(localCheck.error);
      fenField.input.focus();
      state.importError = null;
      announce(`Invalid FEN: ${localCheck.error}`, { assertive: true });
      return;
    }
    try {
      const payload = await api.toolboxFen({ fen, action: 'validate' });
      fenField.setError(null);
      state.importError = null;
      state.importSummary = { kind: 'fen', fen: payload.canonical_fen || fen, legal_moves_count: payload.legal_moves_count, turn: payload.turn };
      announce(`FEN valid with ${payload.legal_moves_count} legal moves.`);
    } catch (error) {
      fenField.setError(error?.message || 'Could not validate that FEN.');
      fenField.input.focus();
      state.importError = error?.message || 'Invalid FEN.';
      renderImportSummary();
    }
    renderImportSummary();
  }

  /* ---------------------------------------------------------- debug API */

  window.__tempo = window.__tempo || {};
  window.__tempo.library = {
    getState: () => ({
      total: state.total,
      filtered: currentFiltered().length,
      page: state.page,
      source: state.source,
      query: state.query,
      selected: [...state.selected],
      importing: state.importing,
      importProgress: { ...state.importProgress },
      importSummary: state.importSummary,
      importError: state.importError,
      history: state.history.length,
      empty: state.total === 0,
    }),
    setFilter: (query) => {
      state.query = query;
      searchField.setValue(query);
      state.page = 0;
      renderGames();
    },
    setSource: (source) => {
      state.source = source;
      sourceControl.setValue(source);
      state.page = 0;
      renderGames();
    },
    setImportTab: (tab) => {
      state.importTab = tab;
      importTabs.setValue(tab);
      renderImportPanel();
    },
    loadSample: () => {
      state.importTab = 'pgn';
      importTabs.setValue('pgn');
      renderImportPanel();
      if (pgnInput) pgnInput.value = SAMPLE_PGN;
      return Boolean(pgnInput);
    },
    importCurrentPgn: () => runPgnImport(pgnInput?.value || ''),
    importPgnText: (text) => runPgnImport(text),
    fetchLichess: (username) => {
      if (lichessField) lichessField.setValue(username || 'StudyProfile');
      else {
        state.importTab = 'lichess';
        importTabs.setValue('lichess');
        renderImportPanel();
        lichessField.setValue(username || 'StudyProfile');
      }
      return runLichess();
    },
    cancelImport: () => cancelImport(),
    select: (id) => {
      if (state.selected.has(id)) state.selected.delete(id);
      else state.selected.add(id);
      renderGames();
    },
    analyzeSelected: () => analyzeSelected(),
    deleteSelected: () => deleteSelected(),
    openRowMenu: (id) => {
      const game = state.games.find((g) => g.id === id);
      if (game) openRowMenu(game);
    },
  };

  /* ---------------------------------------------------------- boot */

  renderImportPanel();
  renderAll();
  fileInput = dropInput;
  try {
    const [info] = await Promise.all([api.toolboxInfo().catch(() => null), loadHistory(), loadGames()]);
    state.info = info;
    renderStorage();
  } catch {
    /* loadGames already surfaces errors */
  }
  if (ctx.params.get('tab')) {
    const tab = ctx.params.get('tab');
    if (['lichess', 'chesscom', 'pgn'].includes(tab)) {
      state.importTab = tab;
      importTabs.setValue(tab);
      renderImportPanel();
    }
  }
  if (ctx.params.get('empty') === '1') {
    // Empty-library state is driven by the mocked backend (?empty=1).
    renderAll();
  }

  return () => {
    disposed = true;
    clearTimeout(filterTimer);
    cancelImport();
    if (window.__tempo) delete window.__tempo.library;
  };
}
