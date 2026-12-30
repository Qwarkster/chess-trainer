import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockEngine, materialEval } from '../app/engine-mock.js';
import { DEMO_FEN, DEMO_HINT } from '../app/game-model.js';
import { Chess } from '../vendor/chess.js/chess.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const PROMO = '8/1P4k1/8/8/8/8/6K1/8 w - - 0 1';

test('mock health reports ready and non-ready states', async () => {
  const engine = createMockEngine({ latencyMs: 0 });
  let health = await engine.health();
  assert.equal(health.engine.ok, true);
  assert.equal(health.engine.state, 'ready');
  assert.equal(health.engine.mock, true);
  assert.equal(health.engine.name, 'Stockfish 19');
  engine.setState('starting');
  health = await engine.health();
  assert.equal(health.engine.ok, false);
  assert.equal(health.engine.state, 'starting');
  engine.setState('error');
  health = await engine.health();
  assert.equal(health.engine.ok, false);
  assert.equal(health.engine.state, 'error');
});

test('mock play returns legal moves and fails cleanly when not ready', async () => {
  const engine = createMockEngine({ latencyMs: 0 });
  const response = await engine.play({ fen: START, moves: [], level: { mode: 'skill', value: 8 } });
  assert.equal(response.move.uci.length >= 4, true);
  assert.equal(typeof response.move.san, 'string');
  assert.equal(response.score.type, 'cp');
  assert.equal(typeof response.score.value, 'number');
  assert.ok(response.depth >= 1 && response.depth <= 12);
  assert.ok(response.elapsed_ms >= 1);
  const chess = new Chess();
  const applied = chess.move({
    from: response.move.uci.slice(0, 2),
    to: response.move.uci.slice(2, 4),
    promotion: response.move.uci[4],
  });
  assert.ok(applied && applied.san);
  assert.equal(applied.san, response.move.san);

  // Replaying moves from the start position reaches the same legal position.
  const afterE4 = await engine.play({
    fen: START,
    moves: ['e2e4'],
    level: { mode: 'elo', value: 2200 },
    time_control: { wtime_ms: 600000, btime_ms: 600000, winc_ms: 0, binc_ms: 0 },
  });
  const replay = new Chess();
  replay.move('e4');
  const applied2 = replay.move({
    from: afterE4.move.uci.slice(0, 2),
    to: afterE4.move.uci.slice(2, 4),
    promotion: afterE4.move.uci[4],
  });
  assert.ok(applied2, 'engine move after e4 must be legal');

  engine.setState('starting');
  await assert.rejects(() => engine.play({ fen: START, moves: [], level: { mode: 'skill', value: 8 } }), (err) => err.code === 'engine_starting');
  engine.setState('error');
  await assert.rejects(() => engine.play({ fen: START, moves: [], level: { mode: 'skill', value: 8 } }), (err) => err.code === 'engine_error');
});

test('mock play is deterministic for the same position and level', async () => {
  const a = createMockEngine({ latencyMs: 0 });
  const b = createMockEngine({ latencyMs: 0 });
  const payload = { fen: DEMO_FEN, moves: [], level: { mode: 'elo', value: 2000 } };
  const ra = await a.play(payload);
  const rb = await b.play(payload);
  assert.equal(ra.move.uci, rb.move.uci);
  assert.equal(ra.move.san, rb.move.san);
});

test('mock play can promote a pawn on the seventh rank', async () => {
  const engine = createMockEngine({ latencyMs: 0 });
  const response = await engine.play({ fen: PROMO, moves: [], level: { mode: 'elo', value: 2800 } });
  assert.ok(response.move.uci.startsWith('b7b8'));
  assert.ok(['q', 'r', 'b', 'n'].includes(response.move.uci[4]));
  const chess = new Chess(PROMO);
  const applied = chess.move({
    from: response.move.uci.slice(0, 2),
    to: response.move.uci.slice(2, 4),
    promotion: response.move.uci[4],
  });
  assert.ok(applied);
});

test('mock hint returns the mockup advice for the demo position and legal advice elsewhere', async () => {
  const engine = createMockEngine({ latencyMs: 0 });
  const demoHint = await engine.hint({ fen: DEMO_FEN, moves: [] });
  assert.equal(demoHint.san, DEMO_HINT.san);
  assert.equal(demoHint.uci, DEMO_HINT.uci);
  assert.equal(demoHint.text, DEMO_HINT.text);

  const startHint = await engine.hint({ fen: START, moves: [] });
  assert.ok(startHint.san && startHint.uci && startHint.text);
  const chess = new Chess();
  const applied = chess.move({
    from: startHint.uci.slice(0, 2),
    to: startHint.uci.slice(2, 4),
  });
  assert.ok(applied, 'hint must be a legal move');
  assert.equal(applied.san, startHint.san);
});

test('material evaluation is balanced at the start and counts pieces', () => {
  assert.equal(materialEval(new Chess()), 0);
  assert.equal(materialEval(new Chess('4k3/8/8/8/8/8/8/4KQ2 w - - 0 1')), 900);
  assert.equal(materialEval(new Chess('4kq2/8/8/8/8/8/8/4K3 w - - 0 1')), -900);
});
