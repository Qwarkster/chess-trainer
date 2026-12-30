/**
 * Pure board helpers for Tempo's 2D board (no DOM, no engine).
 * Rules stay in chess.js; this module only maps squares, labels and visual cues.
 */

export const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
export const RANKS = ['1', '2', '3', '4', '5', '6', '7', '8'];
export const PIECE_NAMES = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
export const PIECE_FILES = { p: 'P', n: 'N', b: 'B', r: 'R', q: 'Q', k: 'K' };

export function squareToCoords(square) {
  if (typeof square !== 'string' || square.length !== 2) throw new Error(`Bad square: ${square}`);
  const file = FILES.indexOf(square[0]);
  const rank = RANKS.indexOf(square[1]);
  if (file < 0 || rank < 0) throw new Error(`Bad square: ${square}`);
  return { file, rank };
}

export function coordsToSquare(file, rank) {
  if (file < 0 || file > 7 || rank < 0 || rank > 7) return null;
  return FILES[file] + RANKS[rank];
}

export function squareIndex(square) {
  const { file, rank } = squareToCoords(square);
  return rank * 8 + file;
}

export function isLightSquare(square) {
  const { file, rank } = squareToCoords(square);
  return (file + rank) % 2 === 1;
}

/** Squares in visual order (top-left to bottom-right) for an orientation. */
export function boardSquares(orientation = 'white') {
  const ranks = orientation === 'black' ? RANKS.slice() : RANKS.slice().reverse();
  const files = orientation === 'black' ? FILES.slice().reverse() : FILES.slice();
  const out = [];
  for (const rank of ranks) for (const file of files) out.push(file + rank);
  return out;
}

export function pieceCodeFromChar(ch) {
  const type = ch.toLowerCase();
  if (!(type in PIECE_NAMES)) return null;
  const color = ch === ch.toUpperCase() ? 'w' : 'b';
  return color + PIECE_FILES[type];
}

/** Parse a FEN placement field (or full FEN) into { square: 'wK' }. */
export function fenToPieces(fen) {
  const placement = String(fen || '').trim().split(/\s+/)[0] || '';
  const pieces = {};
  let rank = 7;
  let file = 0;
  for (const ch of placement) {
    if (ch === '/') {
      rank -= 1;
      file = 0;
    } else if (ch >= '1' && ch <= '8') {
      file += Number(ch);
    } else {
      const code = pieceCodeFromChar(ch);
      if (code && rank >= 0 && file < 8) pieces[coordsToSquare(file, rank)] = code;
      file += 1;
    }
  }
  return pieces;
}

export function fenSideToMove(fen) {
  const parts = String(fen || '').trim().split(/\s+/);
  return parts[1] === 'b' ? 'b' : 'w';
}

export function pieceInfo(code) {
  if (!code || code.length !== 2) return null;
  const color = code[0] === 'b' ? 'b' : 'w';
  const fileChar = code[1].toUpperCase();
  const type = Object.keys(PIECE_FILES).find((k) => PIECE_FILES[k] === fileChar) || null;
  if (!type) return null;
  return {
    code,
    color,
    type,
    colorName: color === 'w' ? 'white' : 'black',
    name: PIECE_NAMES[type],
    label: `${color === 'w' ? 'white' : 'black'} ${PIECE_NAMES[type]}`,
    file: `${color}${fileChar}`,
  };
}

export function pieceLabel(code) {
  const info = pieceInfo(code);
  return info ? info.label : 'empty';
}

/** Accessible name for a square, e.g. "e4, white knight, selected". */
export function squareLabel(square, state = {}) {
  const parts = [square];
  parts.push(state.piece ? pieceLabel(state.piece) : 'empty');
  if (state.selected) parts.push('selected');
  if (state.check) parts.push('in check');
  if (state.legal && state.capture) parts.push('capture');
  else if (state.legal) parts.push('legal move');
  return parts.join(', ');
}

/**
 * Roving focus movement in visual directions. Returns the square focused after
 * the arrow key (clamped at the board edge).
 */
export function moveFocus(square, key, orientation = 'white') {
  const { file, rank } = squareToCoords(square);
  const flipped = orientation === 'black';
  let nextFile = file;
  let nextRank = rank;
  switch (key) {
    case 'ArrowUp':
      nextRank += flipped ? -1 : 1;
      break;
    case 'ArrowDown':
      nextRank += flipped ? 1 : -1;
      break;
    case 'ArrowLeft':
      nextFile += flipped ? 1 : -1;
      break;
    case 'ArrowRight':
      nextFile += flipped ? -1 : 1;
      break;
    default:
      return square;
  }
  return coordsToSquare(
    Math.max(0, Math.min(7, nextFile)),
    Math.max(0, Math.min(7, nextRank)),
  );
}

/**
 * Collapse chess.js verbose moves into targets keyed by origin square.
 * Promotion moves collapse into one target with `promotion: true`.
 */
export function legalTargetsFromMoves(moves = []) {
  const map = {};
  for (const move of moves) {
    if (!move || !move.from || !move.to) continue;
    const entries = (map[move.from] ||= []);
    let entry = entries.find((e) => e.to === move.to);
    if (!entry) {
      entry = {
        to: move.to,
        capture: Boolean(move.capture) || String(move.flags || '').includes('e'),
        promotion: false,
        promotions: [],
        san: move.san || '',
      };
      entries.push(entry);
    }
    if (move.promotion) {
      entry.promotion = true;
      if (!entry.promotions.includes(move.promotion)) entry.promotions.push(move.promotion);
      entry.capture = Boolean(move.capture);
    }
  }
  return map;
}

export function targetsForSquare(targets, square) {
  return (targets && targets[square]) || [];
}

/** Square centre in 0..8 viewBox coordinates for arrow drawing. */
export function squareCenter(square, orientation = 'white') {
  const { file, rank } = squareToCoords(square);
  if (orientation === 'black') {
    return { x: 7 - file + 0.5, y: rank + 0.5 };
  }
  return { x: file + 0.5, y: 7 - rank + 0.5 };
}

/** White win probability (0..1) from a white-perspective evaluation. */
export function evalToWinProb(evaluation = {}) {
  const { cp = 0, mate = null } = evaluation || {};
  if (mate != null) return mate > 0 ? 0.99 : 0.01;
  const clamped = Math.max(-1500, Math.min(1500, Number(cp) || 0));
  return 1 / (1 + Math.pow(10, -clamped / 400));
}

export function formatEval(evaluation = {}) {
  const { cp = 0, mate = null } = evaluation || {};
  if (mate != null) return mate > 0 ? `M${mate}` : `-M${Math.abs(mate)}`;
  const value = Number(cp) || 0;
  if (Math.abs(value) < 5) return '0.0';
  const pawns = Math.abs(value) / 100;
  return `${value > 0 ? '+' : '-'}${pawns.toFixed(1)}`;
}

export function evalSummary(evaluation = {}) {
  const { cp = 0, mate = null } = evaluation || {};
  if (mate != null) {
    return mate > 0 ? `White mates in ${mate}` : `Black mates in ${Math.abs(mate)}`;
  }
  if (Math.abs(cp) < 30) return 'roughly equal';
  return cp > 0 ? 'White is better' : 'Black is better';
}

/** Shape-cue names shown for a board theme (always paired with colour). */
export function shapeCueList(theme) {
  if (!theme || !theme.shapeCues) return ['selection ring', 'legal solid dot', 'capture hollow ring'];
  return [
    'selection corner brackets',
    'legal solid dot',
    'capture hollow ring',
    'check ring and triangle',
    'last-move dashed inner frame',
  ];
}

export function rgba(hex, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return `rgba(0,0,0,${alpha})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}
