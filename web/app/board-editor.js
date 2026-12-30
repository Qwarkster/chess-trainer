/**
 * Accessible board editor dialog shared by Puzzles (custom positions) and
 * Toolbox (FEN tools). Pure state helpers live in wave2-model.js.
 */
import { h, icon, openDialog, announce } from './ui.js';
import { boardSquares, pieceInfo, isLightSquare } from './board-model.js';
import { editorFromFen, editorSetPiece, editorFen, editorStart, validateFen, START_FEN } from './wave2-model.js';
import { segmentedControl, switchRow } from './wave2-ui.js';

const PALETTE = [
  { code: '', label: 'Empty square' },
  { code: 'wK', label: 'White king' },
  { code: 'wQ', label: 'White queen' },
  { code: 'wR', label: 'White rook' },
  { code: 'wB', label: 'White bishop' },
  { code: 'wN', label: 'White knight' },
  { code: 'wP', label: 'White pawn' },
  { code: 'bK', label: 'Black king' },
  { code: 'bQ', label: 'Black queen' },
  { code: 'bR', label: 'Black rook' },
  { code: 'bB', label: 'Black bishop' },
  { code: 'bN', label: 'Black knight' },
  { code: 'bP', label: 'Black pawn' },
];

export function openBoardEditor({ initialFen = START_FEN, onApply = null, title = 'Board editor', description = 'Place pieces, choose who moves next and castling rights, then apply the position.' } = {}) {
  let editor = editorFromFen(initialFen || START_FEN);
  let palette = 'wQ';
  const squares = new Map();
  const paletteButtons = new Map();

  const errorBox = h('div', { class: 'w2-editor-error', role: 'alert', hidden: true });
  const fenPreview = h('code', { class: 'w2-fen-preview' }, editorFen(editor));

  const grid = h('div', { class: 'w2-editor-board', role: 'group', 'aria-label': 'Board editor squares' });
  for (const sq of boardSquares('white')) {
    const btn = h('button', {
      type: 'button',
      class: `w2-editor-sq ${isLightSquare(sq) ? 'is-light' : 'is-dark'}`,
      'data-square': sq,
      'aria-label': `${sq}, empty`,
      onclick: () => placeOnSquare(sq),
    }, h('img', { class: 'w2-editor-piece', alt: '', draggable: 'false', hidden: true }));
    squares.set(sq, btn);
    grid.append(btn);
  }

  const paletteRow = h('div', { class: 'w2-editor-palette', role: 'group', 'aria-label': 'Piece palette' });
  for (const item of PALETTE) {
    const info = item.code ? pieceInfo(item.code) : null;
    const btn = h('button', {
      type: 'button',
      class: 'w2-palette-btn',
      'data-piece': item.code || 'empty',
      'aria-label': item.label,
      title: item.label,
      'aria-pressed': item.code === palette ? 'true' : 'false',
      onclick: () => selectPalette(item.code),
    }, info ? h('img', { src: `/assets/pieces/2d/${info.file}.svg`, alt: '', draggable: 'false' }) : icon('x', { size: 18 }));
    paletteButtons.set(item.code, btn);
    paletteRow.append(btn);
  }

  const turnControl = segmentedControl({
    label: 'Side to move',
    options: [{ value: 'w', label: 'White to move' }, { value: 'b', label: 'Black to move' }],
    value: editor.turn,
    onChange: (value) => {
      editor = { ...editor, turn: value };
      render();
    },
  });

  const castleRows = {};
  const castleWrap = h('div', { class: 'w2-editor-castling' });
  for (const [key, label] of [['K', 'White kingside'], ['Q', 'White queenside'], ['k', 'Black kingside'], ['q', 'Black queenside']]) {
    const row = switchRow({
      id: `castle-${key}`,
      label,
      checked: editor.castling.includes(key),
      onChange: (checked) => {
        const set = new Set(editor.castling.split('').filter(Boolean));
        if (checked) set.add(key);
        else set.delete(key);
        editor = { ...editor, castling: [...'KQkq'].filter((c) => set.has(c)).join('') };
        render();
      },
    });
    castleRows[key] = row;
    castleWrap.append(row.el);
  }

  function selectPalette(code) {
    palette = code;
    for (const [c, btn] of paletteButtons) btn.setAttribute('aria-pressed', c === palette ? 'true' : 'false');
    announce(`${code ? pieceInfo(code).label : 'Empty square'} selected. Choose a square to place it.`);
  }

  function placeOnSquare(sq) {
    editor = editorSetPiece(editor, sq, palette || null);
    render();
    announce(palette ? `${pieceInfo(palette).label} placed on ${sq}.` : `${sq} cleared.`);
  }

  function render() {
    for (const [sq, btn] of squares) {
      const code = editor.pieces[sq];
      const img = btn.querySelector('.w2-editor-piece');
      const info = code ? pieceInfo(code) : null;
      if (info) {
        const src = `/assets/pieces/2d/${info.file}.svg`;
        if (img.getAttribute('src') !== src) img.setAttribute('src', src);
        img.hidden = false;
        btn.setAttribute('aria-label', `${sq}, ${info.label}`);
      } else {
        img.hidden = true;
        img.removeAttribute('src');
        btn.setAttribute('aria-label', `${sq}, empty`);
      }
      btn.classList.toggle('is-occupied', Boolean(info));
    }
    turnControl.setValue(editor.turn);
    for (const [key, row] of Object.entries(castleRows)) row.setChecked(editor.castling.includes(key), true);
    fenPreview.textContent = editorFen(editor);
  }

  function loadPosition(fen) {
    editor = editorFromFen(fen);
    errorBox.hidden = true;
    render();
  }

  const toolsRow = h('div', { class: 'w2-editor-tools' },
    h('button', { type: 'button', class: 'btn btn--secondary btn--sm', onclick: () => loadPosition(START_FEN) }, icon('refresh', { size: 16 }), 'Starting position'),
    h('button', {
      type: 'button',
      class: 'btn btn--secondary btn--sm',
      onclick: () => {
        editor = { ...editor, pieces: {} };
        render();
        announce('Board cleared.');
      },
    }, icon('trash', { size: 16 }), 'Clear board'),
  );

  const body = h('div', { class: 'w2-editor' },
    h('div', { class: 'w2-editor-main' }, grid),
    h('div', { class: 'w2-editor-side' },
      h('h3', { class: 'w2-subhead' }, 'Piece palette'),
      paletteRow,
      h('h3', { class: 'w2-subhead' }, 'Side to move'),
      turnControl.el,
      h('h3', { class: 'w2-subhead' }, 'Castling rights'),
      castleWrap,
      h('h3', { class: 'w2-subhead' }, 'Position FEN'),
      fenPreview,
      toolsRow,
      errorBox,
    ),
  );

  let dialog = null;
  const footer = [
    h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => dialog?.close() }, 'Cancel'),
    h('button', {
      type: 'button',
      class: 'btn btn--primary',
      onclick: () => {
        const fen = editorFen(editor);
        const check = validateFen(fen);
        if (!check.valid) {
          errorBox.hidden = false;
          errorBox.textContent = check.error;
          announce(check.error, { assertive: true });
          return;
        }
        dialog?.close();
        onApply?.(fen);
      },
    }, icon('check', { size: 16 }), 'Apply position'),
  ];

  render();
  dialog = openDialog({
    title,
    description,
    body,
    footer,
    className: 'editor-dialog',
    initialFocus: '.w2-palette-btn[data-piece="wQ"]',
  });
  return dialog;
}

export { PALETTE as EDITOR_PALETTE };
