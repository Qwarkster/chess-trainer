import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STRENGTH_PRESETS, DEFAULT_LEVEL, clampLevel, skillInfo, levelSummary, presetIsActive,
  TIME_PRESETS, DEFAULT_TIME_CONTROL, categoryForTime, customTimeControl, timeControlById,
  timeControlNote, createClocks, timeControlApi, formatClock, clockState, tickClock, addIncrement,
  DEMO_SAN, DEMO_FEN, DEMO_EVALS_CP, DEMO_CLOCKS, DEMO_HINT, DEMO_SELECTED, DEMO_SUBTITLE,
  resultForChess, resignResult, flagResult, resultForDisplay,
} from '../app/game-model.js';
import { Chess } from '../vendor/chess.js/chess.js';

test('strength presets cover 800 to 2800 with honest engine-scale labels', () => {
  assert.deepEqual(STRENGTH_PRESETS.map((p) => p.elo), [800, 1200, 1600, 2000, 2400, 2800]);
  for (const p of STRENGTH_PRESETS) {
    assert.ok(p.mode === 'skill' || p.mode === 'elo');
    if (p.mode === 'skill') assert.ok(p.value >= 0 && p.value <= 20);
    else assert.ok(p.value >= 1320 && p.value <= 3190);
  }
  assert.deepEqual(DEFAULT_LEVEL, { mode: 'skill', value: 8 });
  assert.deepEqual(clampLevel({ mode: 'skill', value: 99 }), { mode: 'skill', value: 20 });
  assert.deepEqual(clampLevel({ mode: 'skill', value: -4 }), { mode: 'skill', value: 0 });
  assert.deepEqual(clampLevel({ mode: 'elo', value: 100 }), { mode: 'elo', value: 1320 });
  assert.deepEqual(clampLevel({ mode: 'elo', value: 9000 }), { mode: 'elo', value: 3190 });
  const skill = levelSummary({ mode: 'skill', value: 8 });
  assert.equal(skill.title, 'Skill 8 · Club');
  assert.equal(skill.approx, 'approx. 1800 Elo');
  assert.ok(skill.meta.includes('Club') && skill.meta.includes('approx. 1800 Elo'));
  const elo = levelSummary({ mode: 'elo', value: 2000 });
  assert.equal(elo.title, 'Elo 2000');
  assert.ok(elo.meta.includes('not FIDE'));
  assert.equal(presetIsActive(STRENGTH_PRESETS[1], { mode: 'skill', value: 4 }), true);
  assert.equal(presetIsActive(STRENGTH_PRESETS[3], { mode: 'elo', value: 2000 }), true);
  assert.equal(presetIsActive(STRENGTH_PRESETS[3], { mode: 'elo', value: 1800 }), false);
  assert.equal(skillInfo(8).band, 'Club');
  assert.ok(skillInfo(0).band === 'Beginner' && skillInfo(20).band === 'Max');
});

test('time controls, categories and API payload', () => {
  assert.equal(DEFAULT_TIME_CONTROL.id, '10+0');
  assert.equal(DEFAULT_TIME_CONTROL.category, 'blitz');
  assert.deepEqual(TIME_PRESETS.map((p) => p.id), ['3+0', '5+3', '10+0', '15+10', '30+20']);
  assert.equal(categoryForTime(3, 0), 'blitz');
  assert.equal(categoryForTime(1, 0), 'bullet');
  assert.equal(categoryForTime(15, 10), 'rapid');
  assert.equal(categoryForTime(30, 20), 'classical');
  assert.equal(timeControlById('5+3').label, '5+3');
  assert.equal(timeControlById('nope').id, DEFAULT_TIME_CONTROL.id);
  const custom = customTimeControl(35, 15);
  assert.equal(custom.label, '35+15');
  assert.equal(custom.category, 'classical');
  const clamped = customTimeControl(0, 999);
  assert.equal(clamped.baseMin, 1);
  assert.equal(clamped.incSec, 60);
  assert.match(timeControlNote(DEFAULT_TIME_CONTROL), /no increment/);
  assert.match(timeControlNote(TIME_PRESETS[1]), /increment 3s/);
  const clocks = createClocks(TIME_PRESETS[1]);
  assert.deepEqual({ w: clocks.w, b: clocks.b, winc: clocks.winc, binc: clocks.binc }, { w: 300000, b: 300000, winc: 3000, binc: 3000 });
  const api = timeControlApi(DEFAULT_TIME_CONTROL, clocks);
  assert.deepEqual(api, { wtime_ms: 300000, btime_ms: 300000, winc_ms: 3000, binc_ms: 3000 });
});

test('clock formatting, warnings and ticks', () => {
  assert.equal(formatClock(600000), '10:00');
  assert.equal(formatClock(582000), '09:42');
  assert.equal(formatClock(3661000), '1:01:01');
  assert.equal(formatClock(0), '00:00');
  assert.equal(formatClock(-500), '00:00');
  assert.equal(clockState(60001).level, 'normal');
  assert.equal(clockState(60000).level, 'warn');
  assert.equal(clockState(10000).level, 'danger');
  assert.equal(clockState(9999).label, 'under 10 seconds');
  const ticked = tickClock({ w: 1000, b: 2000, winc: 0, binc: 0 }, 'w', 400);
  assert.equal(ticked.clocks.w, 600);
  assert.equal(ticked.flagged, false);
  const flagged = tickClock({ w: 100, b: 2000, winc: 0, binc: 0 }, 'w', 500);
  assert.equal(flagged.clocks.w, 0);
  assert.equal(flagged.flagged, true);
  const incremented = addIncrement({ w: 1000, b: 2000, winc: 500, binc: 0 }, 'w');
  assert.equal(incremented.w, 1500);
  assert.equal(incremented.b, 2000);
  assert.deepEqual(addIncrement(incremented, 'b'), incremented);
});

test('demo position replays to the mockup FEN and carries hint/evals', () => {
  const chess = new Chess();
  for (const san of DEMO_SAN) chess.move(san);
  assert.equal(DEMO_SAN.length, 22);
  assert.equal(chess.fen(), DEMO_FEN);
  assert.equal(DEMO_EVALS_CP.length, 11);
  assert.equal(DEMO_SELECTED, 'c1');
  assert.equal(DEMO_HINT.san, 'Bg5');
  assert.equal(DEMO_HINT.uci, 'c1g5');
  assert.match(DEMO_HINT.text, /12\. Bg5/);
  assert.deepEqual(DEMO_CLOCKS, { w: 600000, b: 582000, winc: 0, binc: 0 });
  assert.match(DEMO_SUBTITLE, /Italian Game.*move 12.*10\+0 Blitz/);
});

test('result detection covers checkmate, stalemate, insufficient material and resign/flag', () => {
  assert.equal(resultForChess(new Chess()), null);
  const mate = new Chess('7k/6Q1/6K1/8/8/8/8/8 b - - 0 1');
  assert.equal(mate.isCheckmate(), true);
  const mateResult = resultForChess(mate);
  assert.equal(mateResult.outcome, '1-0');
  assert.equal(mateResult.reason, 'checkmate');
  assert.match(mateResult.title, /White wins/);

  const mateBlack = new Chess('7k/8/6K1/8/8/8/6q1/8 w - - 0 1');
  // Build a real black checkmate from the standard position: 1. f3 e5 2. g4 Qh4#
  const quick = new Chess();
  for (const san of ['f3', 'e5', 'g4', 'Qh4#']) quick.move(san);
  assert.equal(quick.isCheckmate(), true);
  const blackResult = resultForChess(quick);
  assert.equal(blackResult.outcome, '0-1');
  assert.match(blackResult.title, /Black wins/);
  void mateBlack;

  const stale = new Chess('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1');
  assert.equal(stale.isStalemate(), true);
  const staleResult = resultForChess(stale);
  assert.equal(staleResult.outcome, '1/2-1/2');
  assert.equal(staleResult.reason, 'stalemate');

  const bare = new Chess('8/8/4k3/8/8/4K3/8/8 w - - 0 1');
  const bareResult = resultForChess(bare);
  assert.equal(bareResult.outcome, '1/2-1/2');
  assert.equal(bareResult.reason, 'insufficient-material');

  assert.equal(resignResult('w').outcome, '0-1');
  assert.equal(resignResult('w').reason, 'resign');
  assert.equal(flagResult('b').outcome, '1-0');
  assert.equal(flagResult('b').reason, 'flag');
  assert.equal(resultForDisplay(mateResult, 'w').userOutcome, 'win');
  assert.equal(resultForDisplay(mateResult, 'b').userOutcome, 'loss');
  assert.equal(resultForDisplay(staleResult, 'w').userOutcome, 'draw');
});
