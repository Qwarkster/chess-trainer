/**
 * Pure Wave 2 helpers for Tempo (no DOM, no network).
 *
 * Covers FEN validation/build, board-editor state, puzzle semantics, move
 * classification/accuracy, opening W/D/L + SRS formatting, library filtering
 * and progress formatting. Screens and the mock backend share these helpers so
 * behaviour stays identical between the browser and Node tests.
 */
import { Chess } from '../vendor/chess.js/chess.js';
import { FILES, RANKS, fenToPieces } from './board-model.js';

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export const CLASS_ORDER = ['best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'blunder'];
export const CLASS_FALLBACK = {
  best: { label: 'Best', glyph: '★' },
  excellent: { label: 'Excellent', glyph: '!' },
  good: { label: 'Good', glyph: '✓' },
  book: { label: 'Book', glyph: '¶' },
  inaccuracy: { label: 'Inaccuracy', glyph: '?!' },
  mistake: { label: 'Mistake', glyph: '?' },
  blunder: { label: 'Blunder', glyph: '??' },
};

export function classificationInfo(key, table = null) {
  const fromTable = table?.classes?.[key];
  const fallback = CLASS_FALLBACK[key] || { label: key || 'Unclassified', glyph: '·' };
  return {
    key,
    label: fromTable?.label || fallback.label,
    glyph: fromTable?.glyph || fallback.glyph,
    color: fromTable?.color || null,
  };
}

/** Accuracy curve from the Wave 2 contract (0..100). */
export function moveAccuracy(winPercentDrop) {
  const drop = Math.max(0, Number(winPercentDrop) || 0);
  const value = 103.1668 * Math.exp(-0.04354 * drop) - 3.1669;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

/** cp-loss band classifier used for local summaries (matches the API bands). */
export function classFromCpLoss(cpLoss) {
  const loss = Math.max(0, Number(cpLoss) || 0);
  if (loss <= 20) return 'excellent';
  if (loss <= 50) return 'good';
  if (loss <= 100) return 'inaccuracy';
  if (loss <= 250) return 'mistake';
  return 'blunder';
}

export function classifyMoveSummary({ playedUci, bestUci = null, cpLoss = 0, isBook = false }) {
  if (bestUci && playedUci && playedUci.toLowerCase() === bestUci.toLowerCase()) return 'best';
  if (isBook) return 'book';
  return classFromCpLoss(cpLoss);
}

/* ------------------------------------------------------------------ FEN */

export function parseFen(fen) {
  if (typeof fen !== 'string') return null;
  const parts = fen.trim().split(/\s+/);
  if (parts.length < 4) return null;
  const [placement, turn, castling, ep, halfmove = '0', fullmove = '1'] = parts;
  if (!/^[rnbqkpRNBQKP1-8/]+$/.test(placement)) return null;
  if (turn !== 'w' && turn !== 'b') return null;
  if (!/^(-|K?Q?k?q?)$/.test(castling)) return null;
  if (!/^(-|[a-h][36])$/.test(ep)) return null;
  if (!/^\d+$/.test(halfmove) || !/^\d+$/.test(fullmove)) return null;
  return { placement, turn, castling, ep, halfmove, fullmove };
}

export function validateFen(fen) {
  const parsed = parseFen(fen);
  if (!parsed) {
    return { valid: false, error: 'Enter a full FEN with piece placement, side to move, castling and en passant.' };
  }
  const ranks = parsed.placement.split('/');
  if (ranks.length !== 8) {
    return { valid: false, error: `A FEN needs 8 ranks; found ${ranks.length}.` };
  }
  const pieces = [];
  for (let r = 0; r < ranks.length; r += 1) {
    let count = 0;
    for (const ch of ranks[r]) {
      if (ch >= '1' && ch <= '8') count += Number(ch);
      else if (/[rnbqkpRNBQKP]/.test(ch)) {
        count += 1;
        pieces.push(ch);
      } else {
        return { valid: false, error: `Unexpected character “${ch}” in rank ${8 - r}.` };
      }
    }
    if (count !== 8) {
      return { valid: false, error: `Rank ${8 - r} has ${count} squares; each rank must have exactly 8.` };
    }
  }
  const kings = pieces.filter((p) => p === 'K').length;
  const blackKings = pieces.filter((p) => p === 'k').length;
  if (kings !== 1 || blackKings !== 1) {
    return { valid: false, error: 'A valid position needs exactly one white king and one black king.' };
  }
  try {
    const chess = new Chess(fen.trim());
    if (chess.turn() !== parsed.turn) throw new Error('side to move rejected');
  } catch {
    return { valid: false, error: 'That position is not legal — check kings, side to move and castling rights.' };
  }
  return { valid: true, error: null, fen: fen.trim() };
}

export function validateFenSyntax(fen) {
  const parsed = parseFen(fen);
  if (!parsed) return { valid: false, error: 'Enter a full FEN with piece placement, side to move, castling and en passant.' };
  const ranks = parsed.placement.split('/');
  if (ranks.length !== 8) return { valid: false, error: `A FEN needs 8 ranks; found ${ranks.length}.` };
  for (let r = 0; r < ranks.length; r += 1) {
    let count = 0;
    for (const ch of ranks[r]) {
      if (ch >= '1' && ch <= '8') count += Number(ch);
      else if (/[rnbqkpRNBQKP]/.test(ch)) count += 1;
      else return { valid: false, error: `Unexpected character “${ch}” in rank ${8 - r}.` };
    }
    if (count !== 8) return { valid: false, error: `Rank ${8 - r} has ${count} squares; each rank must have exactly 8.` };
  }
  return { valid: true, error: null };
}

export function piecesToPlacement(pieces) {
  const rows = [];
  for (let rank = 7; rank >= 0; rank -= 1) {
    let row = '';
    let empty = 0;
    for (let file = 0; file < 8; file += 1) {
      const sq = FILES[file] + RANKS[rank];
      const code = pieces[sq];
      if (!code) {
        empty += 1;
        continue;
      }
      if (empty) {
        row += String(empty);
        empty = 0;
      }
      const type = code[1];
      row += code[0] === 'b' ? type.toLowerCase() : type.toUpperCase();
    }
    if (empty) row += String(empty);
    rows.push(row);
  }
  return rows.join('/');
}

export function buildFen({ pieces = {}, turn = 'w', castling = 'KQkq', ep = '-', halfmove = 0, fullmove = 1 } = {}) {
  const placement = piecesToPlacement(pieces);
  let rights = '';
  if (castling === '-' || !castling) rights = '-';
  else {
    for (const ch of 'KQkq') if (String(castling).includes(ch)) rights += ch;
    rights = rights || '-';
  }
  return `${placement} ${turn === 'b' ? 'b' : 'w'} ${rights} ${ep || '-'} ${Math.max(0, Number(halfmove) || 0)} ${Math.max(1, Number(fullmove) || 1)}`;
}

export function editorFromFen(fen) {
  const pieces = fenToPieces(fen || START_FEN);
  const parsed = parseFen(fen || START_FEN) || parseFen(START_FEN);
  return {
    pieces,
    turn: parsed?.turn || 'w',
    castling: parsed?.castling === '-' ? '' : parsed?.castling || 'KQkq',
    ep: parsed?.ep || '-',
    halfmove: Number(parsed?.halfmove) || 0,
    fullmove: Number(parsed?.fullmove) || 1,
  };
}

export function editorStart() {
  return editorFromFen(START_FEN);
}

export function editorFen(editor) {
  return buildFen({
    pieces: editor.pieces,
    turn: editor.turn,
    castling: editor.castling || '-',
    ep: editor.ep || '-',
    halfmove: editor.halfmove,
    fullmove: editor.fullmove,
  });
}

export function editorSetPiece(editor, square, code) {
  const next = { ...editor, pieces: { ...editor.pieces } };
  if (!code) delete next.pieces[square];
  else next.pieces[square] = code;
  return next;
}

export function turnLabel(turnOrFen) {
  const turn = turnOrFen === 'b' || parseFen(turnOrFen)?.turn === 'b' ? 'b' : 'w';
  return turn === 'b' ? 'Black to move' : 'White to move';
}

/* ------------------------------------------------------------------ chess helpers */

export function uciParts(uci) {
  if (typeof uci !== 'string' || uci.length < 4) return null;
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const promotion = uci.length > 4 ? uci[4] : undefined;
  if (!/^[a-h][1-8]$/.test(from) || !/^[a-h][1-8]$/.test(to)) return null;
  return { from, to, promotion };
}

export function moveToUci(move) {
  if (!move) return '';
  return `${move.from}${move.to}${move.promotion || ''}`;
}

export function applyUci(chess, uci) {
  const parts = uciParts(uci);
  if (!parts) return null;
  try {
    return chess.move(parts.promotion ? parts : { from: parts.from, to: parts.to });
  } catch {
    return null;
  }
}

/** Find a mate-in-one move (used for custom FEN practice). Returns {uci, san} or null. */
export function findMateInOne(fen) {
  let chess;
  try {
    chess = new Chess(fen);
  } catch {
    return null;
  }
  for (const move of chess.moves({ verbose: true })) {
    const probe = new Chess(fen);
    probe.move({ from: move.from, to: move.to, promotion: move.promotion });
    if (probe.isCheckmate()) return { uci: moveToUci(move), san: move.san };
  }
  return null;
}

/* ------------------------------------------------------------------ puzzles */

export function puzzleSolutionUci(puzzle) {
  const moves = Array.isArray(puzzle?.moves) ? puzzle.moves : [];
  return moves.slice(1);
}

export function puzzleUserUci(puzzle) {
  return puzzleSolutionUci(puzzle).filter((_, i) => i % 2 === 0);
}

export function puzzlePositionFen(puzzle) {
  if (puzzle?.position_fen) return puzzle.position_fen;
  const fen = puzzle?.fen || START_FEN;
  const moves = puzzle?.moves || [];
  if (!moves.length) return fen;
  const chess = new Chess(fen);
  applyUci(chess, moves[0]);
  return chess.fen();
}

export const PUZZLE_THEME_LABELS = {
  fork: 'Fork',
  pin: 'Pin',
  skewer: 'Skewer',
  mateIn1: 'Mate in 1',
  mateIn2: 'Mate in 2',
  mateIn3: 'Mate in 3',
  endgame: 'Endgame',
  backRankMate: 'Back rank',
  discoveredAttack: 'Discovery',
  sacrifice: 'Sacrifice',
  hangingPiece: 'Hanging piece',
  short: 'Short',
  long: 'Long',
  middlegame: 'Middlegame',
  opener: 'Opener',
  advantage: 'Advantage',
  crushing: 'Crushing',
  equality: 'Equality',
  defensiveMove: 'Defence',
  custom: 'Custom',
};

export function themeLabel(theme) {
  if (!theme) return '';
  if (PUZZLE_THEME_LABELS[theme]) return PUZZLE_THEME_LABELS[theme];
  const spaced = String(theme).replace(/([A-Z])/g, ' $1').toLowerCase().trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function filterPuzzleThemes(themes = []) {
  const hidden = new Set(['short', 'long', 'middlegame', 'opener', 'advantage', 'crushing', 'equality']);
  return [...new Set(themes.filter((t) => t && !hidden.has(t)))].slice(0, 4);
}

export function formatRatingDelta(delta) {
  const value = Math.round(Number(delta) || 0);
  if (value > 0) return `+${value} rating`;
  if (value < 0) return `${value} rating`;
  return 'Rating unchanged';
}

/* ------------------------------------------------------------------ openings */

export const SRS_GRADES = [
  { grade: 'again', label: 'Again', minutes: 1, text: '1 min' },
  { grade: 'hard', label: 'Hard', minutes: 6, text: '6 min' },
  { grade: 'good', label: 'Good', minutes: 4320, text: '3 days' },
  { grade: 'easy', label: 'Easy', minutes: 10080, text: '7 days' },
];

export function formatInterval(minutes) {
  const value = Math.max(0, Math.round(Number(minutes) || 0));
  if (value < 60) return `${value} min`;
  if (value < 1440) {
    const hours = Math.round(value / 60);
    return `${hours} hour${hours === 1 ? '' : 's'}`;
  }
  const days = Math.round(value / 1440);
  if (days < 14) return `${days} day${days === 1 ? '' : 's'}`;
  if (days < 60) return `${Math.round(days / 7)} weeks`;
  return `${Math.round(days / 30)} months`;
}

export function formatWdl(white = 0, draws = 0, black = 0) {
  const w = Math.max(0, Number(white) || 0);
  const d = Math.max(0, Number(draws) || 0);
  const b = Math.max(0, Number(black) || 0);
  const total = w + d + b;
  if (!total) {
    return { total: 0, whitePct: 0, drawsPct: 0, blackPct: 0, text: 'No games in this position yet' };
  }
  const raw = [
    { key: 'white', pct: (w / total) * 100 },
    { key: 'draws', pct: (d / total) * 100 },
    { key: 'black', pct: (b / total) * 100 },
  ];
  const rounded = raw.map((r) => ({ ...r, value: Math.round(r.pct) }));
  const diff = 100 - rounded.reduce((n, r) => n + r.value, 0);
  if (diff !== 0) {
    const largest = rounded.reduce((a, b2) => (b2.pct > a.pct ? b2 : a), rounded[0]);
    largest.value += diff;
  }
  const [wp, dp, bp] = rounded.map((r) => r.value);
  return {
    total,
    whitePct: wp,
    drawsPct: dp,
    blackPct: bp,
    text: `White ${wp}% · Draws ${dp}% · Black ${bp}%`,
  };
}

export function sortExplorerMoves(moves = []) {
  return [...moves].sort((a, b) => {
    const ta = (a.white || 0) + (a.draws || 0) + (a.black || 0);
    const tb = (b.white || 0) + (b.draws || 0) + (b.black || 0);
    return tb - ta;
  });
}

export function formatMoveLine(moves = []) {
  const san = Array.isArray(moves) ? moves.filter(Boolean) : [];
  const parts = [];
  for (let i = 0; i < san.length; i += 2) {
    const number = Math.floor(i / 2) + 1;
    parts.push(`${number}. ${san[i]}${san[i + 1] ? ` ${san[i + 1]}` : ''}`);
  }
  return parts.join(' ');
}

export function sanListFromUci(startFen, uciMoves = []) {
  const chess = new Chess(startFen || START_FEN);
  const san = [];
  const fens = [chess.fen()];
  for (const uci of uciMoves) {
    const move = applyUci(chess, uci);
    if (!move) break;
    san.push(move.san);
    fens.push(chess.fen());
  }
  return { san, fens };
}

/* ------------------------------------------------------------------ library */

export const SOURCE_LABELS = {
  play: 'Play',
  lichess: 'Lichess',
  chesscom: 'Chess.com',
  upload: 'PGN',
  pgn: 'PGN',
  fen: 'FEN',
};

export function sourceLabel(source) {
  return SOURCE_LABELS[source] || (source ? String(source) : 'Local');
}

export function resultMeta(result) {
  const value = String(result || '*');
  if (value === '1-0') return { label: '1–0', outcome: 'white', cls: 'result--white', text: 'White wins' };
  if (value === '0-1') return { label: '0–1', outcome: 'black', cls: 'result--black', text: 'Black wins' };
  if (value === '1/2-1/2') return { label: '½–½', outcome: 'draw', cls: 'result--draw', text: 'Draw' };
  return { label: '*', outcome: 'open', cls: 'result--open', text: 'Unfinished' };
}

export function relativeTime(iso, nowMs = Date.now()) {
  if (!iso) return 'Unknown';
  const ms = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso);
  const diffSec = Math.round((nowMs - ms) / 1000);
  if (diffSec < 60) return 'just now';
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 14) return `${days} day${days === 1 ? '' : 's'} ago`;
  const weeks = Math.round(days / 7);
  if (weeks < 8) return `${weeks} weeks ago`;
  return formatDateShort(iso);
}

export function formatDateShort(iso) {
  if (!iso) return '—';
  const parsed = new Date(/^\d{4}\.\d{2}\.\d{2}$/.test(iso) ? iso.replace(/\./g, '-') : iso);
  if (Number.isNaN(parsed.getTime())) return String(iso);
  return parsed.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

export function formatDateLong(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function filterGames(games = [], { query = '', source = 'all', sort = 'recent' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const list = (games || []).filter((game) => {
    if (source && source !== 'all') {
      if (source === 'pgn') {
        if (!['upload', 'pgn', 'fen'].includes(game.source)) return false;
      } else if (game.source !== source) return false;
    }
    if (!q) return true;
    const haystack = [
      game.white,
      game.black,
      game.opening_name,
      game.opening_eco,
      game.source,
      game.result,
      game.headers?.White,
      game.headers?.Black,
      game.headers?.Opening,
    ].filter(Boolean).join(' ').toLowerCase();
    return haystack.includes(q);
  });
  const sorted = [...list];
  if (sort === 'oldest') sorted.sort((a, b) => String(a.created_at || a.played_at || '').localeCompare(String(b.created_at || b.played_at || '')));
  else if (sort === 'opening') sorted.sort((a, b) => String(a.opening_name || '').localeCompare(String(b.opening_name || '')));
  else if (sort === 'result') sorted.sort((a, b) => String(a.result || '').localeCompare(String(b.result || '')));
  else sorted.sort((a, b) => String(b.created_at || b.played_at || '').localeCompare(String(a.created_at || a.played_at || '')));
  return sorted;
}

/* ------------------------------------------------------------------ progress */

export function planMeta(id) {
  const map = {
    'daily-puzzle': { title: 'Daily puzzle', meta: 'Tactics · keeps your streak alive', href: '/puzzles', icon: 'puzzle' },
    'opening-drill': { title: 'Opening drill', meta: 'Lines due from your spaced-repetition repertoire', href: '/openings', icon: 'openings' },
    'review-last-game': { title: 'Review last game', meta: 'Mistakes and turning points from your last analysis', href: '/analyze', icon: 'analyze' },
    'endgame-practice': { title: 'Endgame practice', meta: 'Tablebase drills for king and pawn endings', href: '/puzzles?mode=endgames', icon: 'target' },
  };
  return map[id] || { title: id, meta: '', href: '/', icon: 'target' };
}

export function sparklinePoints(values, width = 120, height = 32) {
  const nums = (values || []).map((v) => Number(v?.rating ?? v)).filter((v) => Number.isFinite(v));
  if (nums.length < 2) return '';
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min || 1;
  return nums.map((value, index) => {
    const x = (index / (nums.length - 1)) * (width - 4) + 2;
    const y = height - 4 - ((value - min) / span) * (height - 8);
    return `${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`;
  }).join(' ');
}

export function heatmapText(heatmap) {
  if (!heatmap) return 'No activity yet.';
  const days = heatmap.days || [];
  const active = days.filter((d) => (d.count || 0) > 0).length;
  return `${active} active day${active === 1 ? '' : 's'} in the last ${heatmap.weeks || 12} weeks · ${heatmap.total_activity || 0} sessions`;
}

export function ringGeometry(ratio, radius = 22) {
  const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
  const circumference = 2 * Math.PI * radius;
  return {
    circumference: Math.round(circumference * 100) / 100,
    offset: Math.round(circumference * (1 - clamped) * 100) / 100,
    percent: Math.round(clamped * 100),
  };
}
