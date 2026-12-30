import test from 'node:test';
import assert from 'node:assert/strict';
import {
  START_FEN,
  CLASS_ORDER,
  classificationInfo,
  moveAccuracy,
  classFromCpLoss,
  classifyMoveSummary,
  parseFen,
  validateFen,
  buildFen,
  editorStart,
  editorFen,
  editorSetPiece,
  turnLabel,
  findMateInOne,
  puzzleSolutionUci,
  puzzleUserUci,
  puzzlePositionFen,
  themeLabel,
  filterPuzzleThemes,
  formatRatingDelta,
  SRS_GRADES,
  formatInterval,
  formatWdl,
  sortExplorerMoves,
  formatMoveLine,
  sanListFromUci,
  sourceLabel,
  resultMeta,
  relativeTime,
  formatBytes,
  filterGames,
  planMeta,
  sparklinePoints,
  heatmapText,
  ringGeometry,
} from '../app/wave2-model.js';
import { Chess } from '../vendor/chess.js/chess.js';

test('FEN validation rejects malformed ranks, pieces and kings', () => {
  assert.equal(validateFen(START_FEN).valid, true);
  assert.equal(validateFen('8/8/8/8/8/8/8 w - - 0 1').valid, false);
  assert.equal(validateFen('8/8/8/8/8/8/8/8/8 w - - 0 1').valid, false);
  assert.equal(validateFen('9/8/8/8/8/8/8/8 w - - 0 1').valid, false);
  assert.equal(validateFen('8/8/8/8/8/8/4K3/4K2k w - - 0 1').valid, false);
  assert.equal(validateFen('8/8/8/8/8/8/4K3/4k3 w - - 0 1').valid, true);
  assert.equal(validateFen('not a fen').valid, false);
  const parsed = parseFen(START_FEN);
  assert.equal(parsed.turn, 'w');
  assert.equal(parsed.castling, 'KQkq');
});

test('board editor builds FEN and round-trips placements', () => {
  let editor = editorStart();
  assert.equal(editorFen(editor), START_FEN);
  editor = editorSetPiece(editor, 'e2', null);
  editor = editorSetPiece(editor, 'e4', 'wP');
  const fen = editorFen(editor);
  assert.ok(fen.startsWith('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 1'));
  assert.equal(validateFen(fen).valid, true);
  const emptyFen = buildFen({ pieces: { e1: 'wK', e8: 'bK' }, turn: 'b', castling: '', ep: '-' });
  assert.equal(emptyFen, '4k3/8/8/8/8/8/8/4K3 b - - 0 1');
  assert.equal(turnLabel('b'), 'Black to move');
});

test('mate-in-one finder and puzzle semantics', () => {
  assert.equal(findMateInOne('8/8/8/8/8/6K1/4Q3/7k w - - 0 1').san, 'Qg2#');
  assert.equal(findMateInOne(START_FEN), null);
  const puzzle = {
    fen: '3k4/ppp2p1r/4p2P/5n2/3Pp1N1/2P2K2/P1P3P1/7R w - - 0 30',
    moves: ['f3e4', 'f5g3', 'e4f4', 'g3h1'],
  };
  assert.deepEqual(puzzleSolutionUci(puzzle), ['f5g3', 'e4f4', 'g3h1']);
  assert.deepEqual(puzzleUserUci(puzzle), ['f5g3', 'g3h1']);
  const pos = puzzlePositionFen(puzzle);
  const chess = new Chess(pos);
  assert.equal(chess.turn(), 'b');
  const reply = chess.move({ from: 'f5', to: 'g3' });
  assert.equal(reply.san, 'Ng3+');
  assert.equal(puzzlePositionFen({ position_fen: pos, moves: [] }), pos);
});

test('classification metadata, bands and accuracy curve', () => {
  assert.equal(CLASS_ORDER.length, 7);
  assert.equal(classificationInfo('best').label, 'Best');
  assert.equal(classificationInfo('blunder').glyph, '??');
  assert.equal(classFromCpLoss(10), 'excellent');
  assert.equal(classFromCpLoss(40), 'good');
  assert.equal(classFromCpLoss(80), 'inaccuracy');
  assert.equal(classFromCpLoss(200), 'mistake');
  assert.equal(classFromCpLoss(400), 'blunder');
  assert.equal(classifyMoveSummary({ playedUci: 'e2e4', bestUci: 'e2e4', cpLoss: 99 }), 'best');
  assert.equal(classifyMoveSummary({ playedUci: 'e2e4', bestUci: 'd2d4', isBook: true }), 'book');
  assert.ok(moveAccuracy(0) > 99 && moveAccuracy(0) <= 100);
  assert.ok(moveAccuracy(50) < moveAccuracy(10));
  assert.equal(moveAccuracy(1000), 0);
});

test('openings, SRS and explorer formatting', () => {
  assert.equal(themeLabel('fork'), 'Fork');
  assert.equal(themeLabel('backRankMate'), 'Back rank');
  assert.equal(themeLabel('someNewTheme'), 'Some new theme');
  assert.deepEqual(filterPuzzleThemes(['short', 'fork', 'endgame', 'long', 'fork']), ['fork', 'endgame']);
  assert.equal(formatRatingDelta(12), '+12 rating');
  assert.equal(formatRatingDelta(-8), '-8 rating');
  assert.equal(formatRatingDelta(0), 'Rating unchanged');
  assert.deepEqual(SRS_GRADES.map((g) => g.text), ['1 min', '6 min', '3 days', '7 days']);
  assert.equal(formatInterval(1), '1 min');
  assert.equal(formatInterval(60), '1 hour');
  assert.equal(formatInterval(4320), '3 days');
  assert.equal(formatInterval(10080), '7 days');
  const wdl = formatWdl(30, 20, 50);
  assert.equal(wdl.whitePct + wdl.drawsPct + wdl.blackPct, 100);
  assert.match(wdl.text, /White \d+% · Draws \d+% · Black \d+%/);
  const sorted = sortExplorerMoves([{ san: 'a', white: 1, draws: 0, black: 0 }, { san: 'b', white: 10, draws: 0, black: 0 }]);
  assert.equal(sorted[0].san, 'b');
  assert.equal(formatMoveLine(['e4', 'e5', 'Nf3']), '1. e4 e5 2. Nf3');
});

test('SAN replay from UCI keeps FENs aligned with moves', () => {
  const { san, fens } = sanListFromUci(START_FEN, ['e2e4', 'e7e5', 'g1f3']);
  assert.deepEqual(san, ['e4', 'e5', 'Nf3']);
  assert.equal(fens.length, 4);
  assert.ok(fens[3].startsWith('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2'));
});

test('library filters, dates and size formatting', () => {
  const games = [
    { id: '1', white: 'Alice', black: 'Bob', source: 'lichess', opening_name: 'Sicilian Defense', result: '1-0', created_at: '2026-12-29T00:00:00Z' },
    { id: '2', white: 'Carol', black: 'Dan', source: 'upload', opening_name: 'Italian Game', result: '0-1', created_at: '2026-12-20T00:00:00Z' },
    { id: '3', white: 'Eve', black: 'Frank', source: 'chesscom', opening_name: 'Caro-Kann Defense', result: '1/2-1/2', created_at: '2026-12-25T00:00:00Z' },
  ];
  assert.equal(filterGames(games, { query: 'italian' }).length, 1);
  assert.equal(filterGames(games, { source: 'lichess' }).length, 1);
  assert.equal(filterGames(games, { source: 'pgn' }).length, 1);
  assert.equal(filterGames(games, { sort: 'recent' })[0].id, '1');
  assert.equal(filterGames(games, { sort: 'oldest' })[0].id, '2');
  assert.equal(sourceLabel('lichess'), 'Lichess');
  assert.equal(sourceLabel('upload'), 'PGN');
  assert.equal(resultMeta('1-0').outcome, 'white');
  assert.equal(resultMeta('1/2-1/2').outcome, 'draw');
  assert.equal(relativeTime('2026-12-29T23:00:00Z', Date.parse('2026-12-30T01:00:00Z')), '2 h ago');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(planMeta('daily-puzzle').href, '/puzzles');
  assert.equal(planMeta('opening-drill').icon, 'openings');
});

test('progress helpers produce safe graphs and ring geometry', () => {
  const pts = sparklinePoints([{ rating: 1200 }, { rating: 1250 }, { rating: 1240 }]);
  assert.equal(pts.split(' ').length, 3);
  assert.equal(sparklinePoints([{ rating: 1200 }]), '');
  assert.match(heatmapText({ weeks: 12, days: [{ count: 1 }, { count: 0 }], total_activity: 1 }), /1 active day/);
  const ring = ringGeometry(0.5, 20);
  assert.equal(ring.percent, 50);
  assert.ok(ring.offset > 0 && ring.offset < ring.circumference);
  assert.equal(ringGeometry(5).percent, 100);
});
