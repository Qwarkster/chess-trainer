/**
 * Toolbox: board editor, FEN validator/normaliser, PGN tools and tablebase
 * lookup. All operations go through the Wave 2 endpoints (or mock backend).
 */
import { h, icon, announce, toast, clear } from './ui.js';
import { panel, fieldControl, segmentedControl, noteRow, copyText, downloadText } from './wave2-ui.js';
import { openBoardEditor } from './board-editor.js';
import { formatMoveLine } from './wave2-model.js';

const DEMO_TABLEBASE_FEN = '8/8/8/8/8/6K1/4Q3/7k w - - 0 1';
const DEMO_PGN = '[Event "Miniature"]\n[Site "Local"]\n[Date "2026.12.29"]\n[Round "1"]\n[White "Alpha"]\n[Black "Beta"]\n[Result "1-0"]\n\n1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0';

export function mountTools(root, ctx) {
  const { api, params } = ctx;
  const state = { fen: null, pgn: null, tablebase: null };

  /* ---------------------------------------------------------- board editor */

  const editorSummary = h('p', { class: 'w2-muted' }, 'Set up any position, choose side to move and castling rights, then apply it to the FEN tools below.');
  const openEditorBtn = h('button', {
    type: 'button',
    class: 'btn btn--primary',
    onclick: () => openBoardEditor({
      initialFen: fenField.getValue() || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      onApply: (fen) => {
        if (typeof fenField.setValue === 'function') fenField.setValue(fen);
        runFenValidate();
      },
    }),
  }, icon('grid', { size: 18 }), 'Open board editor');

  const editorCard = panel({ title: 'Board editor', iconName: 'grid', desc: 'Build a position with the accessible square grid or paste a FEN first.', className: 'w2-tools-card' },
    h('div', { class: 'w2-actions-row' }, openEditorBtn),
    editorSummary,
  );

  /* ---------------------------------------------------------- FEN tools */

  const fenResult = h('div', { class: 'w2-result-area', 'aria-live': 'polite', hidden: true });
  const fenField = fieldControl({
    id: 'tool-fen',
    label: 'FEN',
    value: '',
    placeholder: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    hint: 'Paste a full FEN. Validation uses the same rules as the server.',
  });

  function renderFenResult(payload) {
    clear(fenResult);
    fenResult.hidden = false;
    const castling = payload.castling?.length ? payload.castling.join(' ') : 'none';
    const rows = [
      ['Canonical FEN', payload.canonical_fen || payload.fen],
      ['Side to move', payload.turn === 'b' ? 'Black' : 'White'],
      ['Castling', payload.castling_text || castling],
      ['En passant', payload.en_passant || '-'],
      ['Move counters', `${payload.halfmove}/${payload.fullmove}`],
      ['Legal moves', String(payload.legal_moves_count ?? 0)],
      ['Status', payload.checkmate ? 'Checkmate' : payload.stalemate ? 'Stalemate' : payload.check ? 'Check' : payload.insufficient_material ? 'Insufficient material' : 'Playable'],
    ];
    fenResult.append(
      noteRow(`Valid position · ${payload.legal_moves_count ?? 0} legal moves`, 'good'),
      h('dl', { class: 'w2-kv-list' }, ...rows.map(([k, v]) => h('div', { class: 'w2-kv' }, h('dt', null, k), h('dd', null, String(v))))),
      payload.legal_moves?.length ? h('div', { class: 'w2-chip-row w2-moves-chips' }, ...payload.legal_moves.slice(0, 24).map((m) => h('span', { class: 'chip chip--neutral' }, m.san))) : null,
      h('div', { class: 'w2-actions-row' },
        h('button', { type: 'button', class: 'btn btn--secondary btn--sm', onclick: () => copyText(payload.canonical_fen || payload.fen, 'Canonical FEN copied.') }, icon('copy', { size: 16 }), 'Copy canonical FEN'),
        h('a', { class: 'btn btn--secondary btn--sm', href: `#/puzzles?mode=custom&fen=${encodeURIComponent(payload.canonical_fen || payload.fen)}` }, icon('puzzle', { size: 16 }), 'Practice this position'),
      ),
    );
  }

  async function runFenValidate() {
    const fen = fenField.getValue().trim();
    if (!fen) {
      fenField.setError('Enter a FEN to validate.');
      fenField.input.focus();
      return;
    }
    try {
      const payload = await api.toolboxFen({ fen, action: fenActions.value || 'validate' });
      fenField.setError(null);
      state.fen = payload;
      renderFenResult(payload);
      announce(`FEN valid: ${payload.legal_moves_count} legal moves.`);
    } catch (error) {
      fenField.setError(error?.message || 'That FEN is not valid.');
      fenField.input.focus();
      fenResult.hidden = false;
      clear(fenResult).append(noteRow(error?.message || 'That FEN is not valid.', 'bad'));
      state.fen = null;
      announce(`FEN error: ${error?.message || 'invalid'}`, { assertive: true });
    }
  }

  const fenActions = segmentedControl({
    label: 'FEN action',
    options: [{ value: 'validate', label: 'Validate' }, { value: 'normalize', label: 'Normalise' }, { value: 'convert', label: 'Convert' }],
    value: 'validate',
  });
  const fenCard = panel({ title: 'FEN tools', iconName: 'toolbox', desc: 'Validate, normalise or convert any position.', className: 'w2-tools-card' },
    fenField.el,
    h('div', { class: 'w2-actions-row' },
      h('button', { type: 'button', class: 'btn btn--primary', onclick: runFenValidate }, icon('check', { size: 18 }), 'Validate FEN'),
      fenActions.el,
    ),
    fenResult,
  );
  Object.defineProperty(fenActions, 'value', {
    get() {
      const pressed = fenActions.el.querySelector('.segment-btn[aria-pressed="true"]');
      return pressed?.getAttribute('data-value') || 'validate';
    },
  });

  /* ---------------------------------------------------------- PGN tools */

  const pgnInput = h('textarea', {
    id: 'tool-pgn',
    class: 'text-input w2-textarea',
    rows: '6',
    placeholder: 'Paste one or more PGN games here…',
    spellcheck: 'false',
    'aria-describedby': 'tool-pgn-hint',
  });
  const pgnResult = h('div', { class: 'w2-result-area', 'aria-live': 'polite', hidden: true });
  let pgnAction = 'validate';
  const pgnActions = segmentedControl({
    label: 'PGN action',
    options: [{ value: 'validate', label: 'Validate' }, { value: 'normalize', label: 'Normalise' }, { value: 'split', label: 'Split' }, { value: 'convert', label: 'Convert' }],
    value: 'validate',
    onChange: (value) => {
      pgnAction = value;
    },
  });

  function renderPgnResult(payload) {
    clear(pgnResult);
    pgnResult.hidden = false;
    const games = payload.games || [];
    pgnResult.append(
      noteRow(
        payload.valid === false
          ? `${payload.errors?.length || 0} problem${(payload.errors?.length || 0) === 1 ? '' : 's'} found across ${payload.count ?? games.length} game${(payload.count ?? games.length) === 1 ? '' : 's'}.`
          : `${payload.parsed ?? games.length} game${(payload.parsed ?? games.length) === 1 ? '' : 's'} parsed cleanly.`,
        payload.valid === false ? 'warn' : 'good',
      ),
    );
    if (payload.errors?.length) {
      pgnResult.append(h('h3', { class: 'w2-subhead' }, 'Errors'),
        h('ul', { class: 'w2-error-list' }, ...payload.errors.map((err) => h('li', null, `Game ${(err.index ?? 0) + 1}: ${err.message}`))));
    }
    if (games.length) {
      pgnResult.append(h('div', { class: 'w2-pgn-games' }, ...games.map((game, index) => {
        const headers = game.headers || {};
        return h('div', { class: 'w2-pgn-game' },
          h('h3', { class: 'w2-subhead' }, `Game ${index + 1}${headers.Event ? ` · ${headers.Event}` : ''}`),
          game.pgn
            ? h('pre', { class: 'w2-pre', tabindex: '0' }, game.pgn)
            : h('dl', { class: 'w2-kv-list' },
              h('div', { class: 'w2-kv' }, h('dt', null, 'Players'), h('dd', null, `${headers.White || 'White'} vs ${headers.Black || 'Black'}`)),
              h('div', { class: 'w2-kv' }, h('dt', null, 'Result'), h('dd', null, game.result || '*')),
              h('div', { class: 'w2-kv' }, h('dt', null, 'Moves'), h('dd', null, String(game.moves_count ?? game.moves?.length ?? 0))),
              h('div', { class: 'w2-kv' }, h('dt', null, 'Final FEN'), h('dd', null, h('code', { class: 'w2-code' }, game.final_fen || '—'))),
              game.moves?.length ? h('div', { class: 'w2-kv' }, h('dt', null, 'SAN'), h('dd', null, formatMoveLine(game.moves.map((m) => m.san)))) : null,
            ),
        );
      })));
    }
  }

  async function runPgnTool() {
    const pgn = pgnInput.value.trim();
    if (!pgn) {
      pgnResult.hidden = false;
      clear(pgnResult).append(noteRow('Paste a PGN to validate, normalise, split or convert.', 'warn'));
      pgnInput.focus();
      return;
    }
    try {
      const payload = await api.toolboxPgn({ pgn, action: pgnAction });
      state.pgn = payload;
      renderPgnResult(payload);
      announce(`PGN ${pgnAction}: ${payload.parsed ?? payload.count ?? 0} game(s).`);
    } catch (error) {
      pgnResult.hidden = false;
      clear(pgnResult).append(noteRow(error?.message || 'That PGN could not be parsed.', 'bad'));
      announce(error?.message || 'PGN error', { assertive: true });
    }
  }

  const pgnCard = panel({ title: 'PGN tools', iconName: 'history', desc: 'Validate, normalise, split multi-game files or convert to move objects.', className: 'w2-tools-card w2-span-2' },
    h('div', { class: 'field w2-field' }, h('label', { for: 'tool-pgn' }, 'PGN text'), pgnInput, h('p', { id: 'tool-pgn-hint', class: 'w2-hint' }, 'Up to 10 MiB. Annotated PGN comments and variations are preserved when imported.')),
    h('div', { class: 'w2-actions-row' },
      h('button', { type: 'button', class: 'btn btn--primary', onclick: runPgnTool }, icon('check', { size: 18 }), 'Run PGN tool'),
      pgnActions.el,
      h('button', {
        type: 'button',
        class: 'btn btn--ghost',
        onclick: () => {
          pgnInput.value = DEMO_PGN;
          pgnAction = 'validate';
          pgnActions.setValue('validate');
          announce('Sample PGN loaded.');
        },
      }, icon('sparkle', { size: 18 }), 'Load sample PGN'),
    ),
    pgnResult,
  );

  /* ---------------------------------------------------------- tablebase */

  const tbField = fieldControl({
    id: 'tool-tb-fen',
    label: 'Tablebase FEN (up to 7 pieces)',
    value: DEMO_TABLEBASE_FEN,
    hint: 'Uses the Lichess tablebase when online, with a bounded local engine fallback.',
  });
  const tbResult = h('div', { class: 'w2-result-area', 'aria-live': 'polite', hidden: true });
  const tbCard = panel({ title: 'Tablebase lookup', iconName: 'crown', desc: 'Exact endgame distance-to-mate and distance-to-zero for positions with up to 7 pieces.', className: 'w2-tools-card' },
    tbField.el,
    h('div', { class: 'w2-actions-row' },
      h('button', { type: 'button', class: 'btn btn--primary', onclick: runTablebase }, icon('search', { size: 18 }), 'Look up position'),
      h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => { tbField.setValue(DEMO_TABLEBASE_FEN); runTablebase(); } }, icon('refresh', { size: 18 }), 'K+Q vs K sample'),
    ),
    tbResult,
  );

  async function runTablebase() {
    const fen = tbField.getValue().trim();
    if (!fen) {
      tbField.setError('Enter a FEN with 7 pieces or fewer.');
      tbField.input.focus();
      return;
    }
    try {
      const payload = await api.tablebase(fen);
      tbField.setError(null);
      state.tablebase = payload;
      clear(tbResult);
      tbResult.hidden = false;
      if (!payload.available) {
        tbResult.append(noteRow(payload.error || payload.reason || 'Tablebase is not available for this position.', 'warn'));
        return;
      }
      const categoryLabel = { win: 'Win', loss: 'Loss', draw: 'Draw', blessed_loss: 'Blessed loss', cursed_win: 'Cursed win' }[payload.category] || 'Unknown';
      tbResult.append(
        noteRow(`Tablebase: ${categoryLabel} · DTZ ${payload.dtz ?? '—'} · DTM ${payload.dtm ?? '—'} · source ${payload.source}`, 'good'),
        h('div', { class: 'w2-tb-moves' },
          ...(payload.moves || []).slice(0, 8).map((move) => h('div', { class: 'w2-tb-move' },
            h('span', { class: 'mv-san' }, move.san),
            h('span', { class: 'w2-muted' }, `${move.category} · DTZ ${move.dtz ?? '—'}${move.checkmate ? ' · checkmate' : ''}`),
          )),
        ),
        payload.attribution ? h('p', { class: 'card-note' }, payload.attribution) : null,
      );
      announce(`Tablebase: ${categoryLabel}.`);
    } catch (error) {
      tbField.setError(error?.message || 'Could not look up that position.');
      tbField.input.focus();
      clear(tbResult).append(noteRow(error?.message || 'Could not look up that position.', 'bad'));
      tbResult.hidden = false;
    }
  }

  /* ---------------------------------------------------------- explorer link */

  const explorerCard = panel({ title: 'Opening explorer', iconName: 'openings', desc: 'Look up opening names, continuations and W/D/L statistics.', className: 'w2-tools-card' },
    h('div', { class: 'w2-actions-row' },
      h('a', { class: 'btn btn--secondary', href: '#/openings' }, icon('openings', { size: 18 }), 'Open explorer'),
      h('a', { class: 'btn btn--ghost', href: '#/puzzles?mode=endgames' }, icon('target', { size: 18 }), 'Endgame drills'),
    ),
    noteRow('Local CC0 opening names work offline. Online Lichess / Masters tabs show cached and offline states clearly.', 'info'),
  );

  root.append(h('div', { class: 'screen screen--tools screen--w2' },
    h('div', { class: 'w2-tools-grid' }, editorCard, tbCard, fenCard, explorerCard, pgnCard),
    h('div', { class: 'w2-actions-row w2-tools-foot' },
      h('button', {
        type: 'button',
        class: 'btn btn--ghost',
        onclick: () => {
          downloadText('tempo-toolbox.txt', `FEN tools\n${fenField.getValue() || '(empty)'}\n\nPGN tools\n${pgnInput.value || '(empty)'}\n`, 'text/plain');
          toast('Toolbox buffer saved as text.', { kind: 'good' });
        },
      }, icon('download', { size: 18 }), 'Save tool buffer'),
    ),
  ));

  window.__tempo = window.__tempo || {};
  window.__tempo.tools = {
    getState: () => ({
      fen: state.fen,
      pgn: state.pgn,
      tablebase: state.tablebase,
    }),
    openEditor: () => openEditorBtn.click(),
  };

  const toolParam = params.get('tool');
  if (toolParam === 'editor') openEditorBtn.click();
  if (toolParam === 'tablebase') runTablebase();

  return () => {
    if (window.__tempo) delete window.__tempo.tools;
  };
}
