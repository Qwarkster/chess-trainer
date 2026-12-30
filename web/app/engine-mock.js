/**
 * Network-layer mock of the brief §7.1 engine endpoints for Wave 1B.
 * Uses vendored chess.js for legal moves and never talks to the network.
 * Swapped out by api.js when a real /api/engine/play endpoint is present.
 */
import { Chess } from '../vendor/chess.js/chess.js';

const PIECE_VALUE = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

function hashString(text) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function strengthFraction(level = {}) {
  if (level.mode === 'elo') {
    const elo = Math.max(1320, Math.min(3190, Number(level.value) || 1600));
    return Math.max(0.1, Math.min(1, (elo - 1000) / 2000));
  }
  const skill = Math.max(0, Math.min(20, Number(level.value) || 0));
  return Math.max(0.05, Math.min(1, skill / 20));
}

/** Material balance from White's perspective, in centipawns. */
export function materialEval(chess) {
  const board = chess.board();
  let score = 0;
  for (const row of board) {
    for (const square of row) {
      if (!square) continue;
      const value = PIECE_VALUE[square.type] || 0;
      score += square.color === 'w' ? value : -value;
    }
  }
  return score;
}

function scoreMove(chess, move) {
  let score = 0;
  if (move.capture) {
    const victim = chess.get(move.to);
    score += 90 + (victim ? (PIECE_VALUE[victim.type] || 100) / 10 : 0);
  }
  if (move.promotion) score += move.promotion === 'q' ? 800 : 300;
  if (move.san && move.san.includes('+')) score += 45;
  if (move.san && move.san.includes('#')) score += 1000;
  if (move.flags && String(move.flags).includes('k')) score += 70;
  const center = ['d4', 'e4', 'd5', 'e5', 'c4', 'f4', 'c5', 'f5'].includes(move.to);
  if (center) score += 12;
  if (move.piece === 'n' || move.piece === 'b') score += 8;
  return score;
}

function chooseMove(chess, level, seedText) {
  const legal = chess.moves({ verbose: true });
  if (!legal.length) return null;
  const strength = strengthFraction(level);
  const rand = mulberry32(hashString(`${seedText}|${level?.mode}|${level?.value}|${legal.length}`));
  const scored = legal
    .map((move) => ({ move, score: scoreMove(chess, move) + rand() * 40 * (1 - strength) }))
    .sort((a, b) => b.score - a.score);
  // Low tiers pick further down the list; high tiers nearly always take the best.
  const maxIndex = Math.min(scored.length - 1, Math.round((1 - strength) * (scored.length - 1)));
  const idx = Math.floor(rand() * (maxIndex + 1));
  return scored[idx].move;
}

function parseBoard(fen, moves = []) {
  const chess = new Chess();
  if (fen) {
    try {
      chess.load(fen);
    } catch {
      // fall back to a fresh game if the FEN is malformed; API layer validates first
    }
  }
  if (Array.isArray(moves)) {
    for (const uci of moves) {
      if (typeof uci !== 'string' || uci.length < 4) continue;
      try {
        chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      } catch {
        // ignore replay mismatches; caller passes fen + consistent moves
      }
    }
  }
  return chess;
}

export class MockEngine {
  constructor(options = {}) {
    this.latencyMs = Number.isFinite(options.latencyMs) ? Math.max(0, options.latencyMs) : 420;
    this.state = options.state || 'ready';
    this.detail = options.detail || 'local mock engine';
    this.calls = [];
  }

  setState(state, detail = '') {
    this.state = state;
    if (detail) this.detail = detail;
  }

  async health() {
    const ok = this.state === 'ready';
    return {
      status: 'ok',
      version: '0.1.0',
      db: 'ready',
      engine: {
        ok,
        state: this.state,
        name: 'Stockfish 19',
        mock: true,
        threads: 1,
        hash_mb: 128,
        detail: this.detail,
      },
    };
  }

  async play(payload = {}) {
    const { fen, moves = [], level = { mode: 'skill', value: 8 }, time_control = null } = payload;
    this.calls.push({ type: 'play', level, time_control });
    if (this.state !== 'ready') {
      const err = new Error(this.state === 'starting' ? 'Engine is still starting' : 'Engine is unavailable');
      err.code = this.state === 'starting' ? 'engine_starting' : 'engine_error';
      throw err;
    }
    if (this.latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
    const chess = parseBoard(fen, moves);
    const started = Date.now();
    const move = chooseMove(chess, level, `${fen}|${moves.length}`);
    if (!move) {
      const err = new Error('No legal moves available');
      err.code = 'no_legal_moves';
      throw err;
    }
    // A stronger player sees a slightly more accurate static evaluation.
    const strength = strengthFraction(level);
    const jitter = Math.round((1 - strength) * 60 - 30);
    const cpForMover = materialEval(chess) * (chess.turn() === 'w' ? 1 : -1) + jitter;
    return {
      move: {
        uci: `${move.from}${move.to}${move.promotion || ''}`,
        san: move.san,
      },
      score: { type: 'cp', value: cpForMover },
      depth: 1 + Math.round(strength * 11),
      nodes: 1200 + Math.round(strength * 40000),
      elapsed_ms: Math.max(1, Date.now() - started),
      mock: true,
    };
  }

  async hint(payload = {}) {
    const { fen, moves = [] } = payload;
    const chess = parseBoard(fen, moves);
    const move = chooseMove(chess, { mode: 'elo', value: 2600 }, `${fen}|hint`);
    if (!move) return { san: null, uci: null, text: 'No legal moves are available in this position.' };
    if (fen && fen.startsWith('r1bqk2r/ppp1nppp/3p1b2/3P4/2B1R3/5N2/PP3PPP/R1BQ2K1')) {
      return {
        san: 'Bg5',
        uci: 'c1g5',
        text: '12. Bg5 puts the question to f6 and eyes d8 — the bishop is pinned to nothing, so it is safe.',
      };
    }
    const pieceName = { p: 'Pawn', n: 'Knight', b: 'Bishop', r: 'Rook', q: 'Queen', k: 'King' }[move.piece] || 'Piece';
    return {
      san: move.san,
      uci: `${move.from}${move.to}${move.promotion || ''}`,
      text: `Try ${move.san} — it improves your ${pieceName.toLowerCase()} and keeps the initiative.`,
    };
  }
}

export function createMockEngine(options = {}) {
  return new MockEngine(options);
}
