/**
 * Pure Play-screen model: strength tiers, time controls, clocks, result text.
 * Rules live in chess.js; these helpers are DOM-free and unit tested in Node.
 */

export const STRENGTH_PRESETS = [
  { elo: 800, mode: 'skill', value: 2 },
  { elo: 1200, mode: 'skill', value: 4 },
  { elo: 1600, mode: 'elo', value: 1600 },
  { elo: 2000, mode: 'elo', value: 2000 },
  { elo: 2400, mode: 'elo', value: 2400 },
  { elo: 2800, mode: 'elo', value: 2800 },
];

export const DEFAULT_LEVEL = { mode: 'skill', value: 8 };

const SKILL_BANDS = [
  { max: 1, band: 'Beginner', elo: 800 },
  { max: 4, band: 'Casual', elo: 1100 },
  { max: 8, band: 'Club', elo: 1800 },
  { max: 12, band: 'Strong', elo: 2200 },
  { max: 16, band: 'Master', elo: 2600 },
  { max: 20, band: 'Max', elo: 3000 },
];

const SKILL_ELO = [
  800, 900, 1000, 1080, 1160, 1320, 1480, 1640, 1800, 1950, 2050, 2150,
  2250, 2350, 2450, 2550, 2650, 2750, 2850, 2950, 3050,
];

export function clampLevel(level = {}) {
  const mode = level.mode === 'elo' ? 'elo' : 'skill';
  const raw = Math.round(Number(level.value));
  if (mode === 'elo') {
    return { mode, value: Math.max(1320, Math.min(3190, Number.isFinite(raw) ? raw : 1800)) };
  }
  return { mode, value: Math.max(0, Math.min(20, Number.isFinite(raw) ? raw : 8)) };
}

export function skillInfo(skill) {
  const value = clampLevel({ mode: 'skill', value: skill }).value;
  const band = SKILL_BANDS.find((b) => value <= b.max) || SKILL_BANDS[SKILL_BANDS.length - 1];
  return { value, band: band.band, approxElo: SKILL_ELO[value] };
}

export function levelSummary(level = DEFAULT_LEVEL) {
  const l = clampLevel(level);
  if (l.mode === 'elo') {
    return {
      mode: 'elo',
      value: l.value,
      title: `Elo ${l.value}`,
      approx: 'approx. engine scale',
      meta: `Elo target ${l.value} · engine-scale, not FIDE`,
      apiLevel: { mode: 'elo', value: l.value },
    };
  }
  const info = skillInfo(l.value);
  return {
    mode: 'skill',
    value: l.value,
    title: `Skill ${l.value} · ${info.band}`,
    approx: `approx. ${info.approxElo} Elo`,
    meta: `${info.band} · Skill ${l.value} · approx. ${info.approxElo} Elo`,
    apiLevel: { mode: 'skill', value: l.value },
  };
}

export function presetIsActive(preset, level = DEFAULT_LEVEL) {
  const l = clampLevel(level);
  return preset.mode === l.mode && preset.value === l.value;
}

export const TIME_PRESETS = [
  { id: '3+0', label: '3+0', baseMin: 3, incSec: 0, category: 'bullet' },
  { id: '5+3', label: '5+3', baseMin: 5, incSec: 3, category: 'blitz' },
  { id: '10+0', label: '10+0', baseMin: 10, incSec: 0, category: 'blitz' },
  { id: '15+10', label: '15+10', baseMin: 15, incSec: 10, category: 'rapid' },
  { id: '30+20', label: '30+20', baseMin: 30, incSec: 20, category: 'classical' },
];

export const DEFAULT_TIME_CONTROL = TIME_PRESETS[2];

export function categoryForTime(baseMin, incSec = 0) {
  const base = Number(baseMin) || 0;
  void incSec;
  if (base <= 2) return 'bullet';
  if (base <= 10) return 'blitz';
  if (base <= 29) return 'rapid';
  return 'classical';
}

export function customTimeControl(baseMin, incSec = 0) {
  const rawBase = Number(baseMin);
  const rawInc = Number(incSec);
  const base = Math.max(1, Math.min(90, Math.round(Number.isFinite(rawBase) ? rawBase : 10)));
  const inc = Math.max(0, Math.min(60, Math.round(Number.isFinite(rawInc) ? rawInc : 0)));
  return {
    id: `custom-${base}+${inc}`,
    label: `${base}+${inc}`,
    baseMin: base,
    incSec: inc,
    category: categoryForTime(base, inc),
    custom: true,
  };
}

export function timeControlById(id) {
  return TIME_PRESETS.find((t) => t.id === id) || DEFAULT_TIME_CONTROL;
}

export function timeControlNote(tc = DEFAULT_TIME_CONTROL) {
  const inc = Number(tc?.incSec) || 0;
  return `You play White · engine thinks on its own clock · ${inc ? `increment ${inc}s` : 'no increment'}`;
}

export function createClocks(tc = DEFAULT_TIME_CONTROL) {
  const ms = (Number(tc?.baseMin) || 10) * 60000;
  const inc = (Number(tc?.incSec) || 0) * 1000;
  return { w: ms, b: ms, winc: inc, binc: inc };
}

export function timeControlApi(tc = DEFAULT_TIME_CONTROL, clocks = null) {
  const base = clocks || createClocks(tc);
  return {
    wtime_ms: Math.max(0, Math.round(base.w)),
    btime_ms: Math.max(0, Math.round(base.b)),
    winc_ms: Math.max(0, Math.round(base.winc ?? 0)),
    binc_ms: Math.max(0, Math.round(base.binc ?? 0)),
  };
}

export function formatClock(ms) {
  const clamped = Math.max(0, Math.round(Number(ms) || 0));
  const totalSec = Math.floor(clamped / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  return `${pad(minutes)}:${pad(seconds)}`;
}

export function clockState(ms) {
  const value = Math.max(0, Number(ms) || 0);
  const text = formatClock(value);
  if (value <= 10000) return { text, level: 'danger', label: 'under 10 seconds' };
  if (value <= 60000) return { text, level: 'warn', label: 'under 1 minute' };
  return { text, level: 'normal', label: '' };
}

export function tickClock(clocks, color, elapsedMs) {
  const losing = color === 'w' ? 'w' : 'b';
  const next = { ...clocks, [losing]: Math.max(0, clocks[losing] - Math.max(0, elapsedMs)) };
  return { clocks: next, flagged: next[losing] <= 0 };
}

export function addIncrement(clocks, color) {
  const inc = color === 'w' ? clocks.winc : clocks.binc;
  if (!inc) return clocks;
  return { ...clocks, [color]: clocks[color] + inc };
}

export const DEMO_SAN = [
  'e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd4', 'exd4', 'cxd4', 'Bb4+',
  'Nc3', 'Nxe4', 'O-O', 'Bxc3', 'd5', 'Bf6', 'Re1', 'Ne7', 'Rxe4', 'd6',
];
export const DEMO_FEN = 'r1bqk2r/ppp1nppp/3p1b2/3P4/2B1R3/5N2/PP3PPP/R1BQ2K1 w kq - 0 12';
export const DEMO_EVALS_CP = [30, 30, 40, 40, 20, 50, 10, 30, 40, 50, 60];
export const DEMO_LAST_MOVE = { from: 'd7', to: 'd6' };
export const DEMO_SELECTED = 'c1';
export const DEMO_HINT = {
  san: 'Bg5',
  uci: 'c1g5',
  text: '12. Bg5 puts the question to f6 and eyes d8 — the bishop is pinned to nothing, so it is safe.',
};
export const DEMO_CLOCKS = { w: 600000, b: 582000, winc: 0, binc: 0 };
export const DEMO_SUBTITLE = 'Italian Game: Giuoco Piano · move 12 · 10+0 Blitz · friendly, unrated';

/** Result metadata for a finished chess.js game, or null while in progress. */
export function resultForChess(chess) {
  if (!chess || !chess.isGameOver()) return null;
  if (chess.isCheckmate()) {
    const whiteWon = chess.turn() === 'b';
    return {
      outcome: whiteWon ? '1-0' : '0-1',
      reason: 'checkmate',
      title: whiteWon ? 'Checkmate — White wins' : 'Checkmate — Black wins',
      detail: 'The king has no legal escape. Review the moves or start a new game.',
    };
  }
  if (chess.isStalemate()) {
    return {
      outcome: '1/2-1/2',
      reason: 'stalemate',
      title: 'Draw — stalemate',
      detail: 'The side to move has no legal move and is not in check.',
    };
  }
  if (chess.isInsufficientMaterial()) {
    return {
      outcome: '1/2-1/2',
      reason: 'insufficient-material',
      title: 'Draw — insufficient material',
      detail: 'Neither side has enough material to deliver checkmate.',
    };
  }
  if (chess.isThreefoldRepetition()) {
    return {
      outcome: '1/2-1/2',
      reason: 'threefold-repetition',
      title: 'Draw — threefold repetition',
      detail: 'The same position appeared three times.',
    };
  }
  if (chess.isDrawByFiftyMoves()) {
    return {
      outcome: '1/2-1/2',
      reason: 'fifty-move',
      title: 'Draw — fifty-move rule',
      detail: 'Fifty moves passed without a pawn move or capture.',
    };
  }
  return {
    outcome: '1/2-1/2',
    reason: 'draw',
    title: 'Draw',
    detail: 'The game ended in a draw.',
  };
}

export function resignResult(userColor = 'w') {
  const userWon = userColor === 'b';
  return {
    outcome: userWon ? '1-0' : '0-1',
    reason: 'resign',
    title: 'You resigned',
    detail: userWon ? 'White wins by resignation.' : 'Black wins by resignation.',
  };
}

export function flagResult(flaggedColor) {
  const whiteWon = flaggedColor === 'b';
  return {
    outcome: whiteWon ? '1-0' : '0-1',
    reason: 'flag',
    title: whiteWon ? 'White wins on time' : 'Black wins on time',
    detail: 'The clock ran out for the side to move.',
  };
}

export function resultForDisplay(result, userColor = 'w') {
  if (!result) return null;
  const userOutcome = result.outcome === '1/2-1/2' ? 'draw' : result.outcome === (userColor === 'w' ? '1-0' : '0-1') ? 'win' : 'loss';
  return { ...result, userOutcome };
}
