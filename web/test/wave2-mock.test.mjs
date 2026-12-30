import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockBackend } from '../app/wave2-mock.js';

const NOW = Date.parse('2026-12-30T05:00:00Z');
const make = (opts = {}) => createMockBackend({ now: NOW, ...opts });

test('mock games: list, detail, annotations, variations, export and delete', async () => {
  const backend = make();
  const list = backend.listGames({ limit: 10 });
  assert.ok(list.total >= 4);
  const game = backend.getGame('demo-italian');
  assert.equal(game.moves.length, 22);
  assert.ok(game.annotations.length >= 2);
  assert.equal(game.moves[13].classification, 'blunder');

  const saved = backend.putAnnotation('demo-italian', 5, { comment: 'A useful note' });
  assert.equal(saved.comment, 'A useful note');
  const listAnn = backend.getAnnotations('demo-italian');
  assert.ok(listAnn.annotations.some((a) => a.ply === 5 && a.comment === 'A useful note'));

  const added = backend.variations('demo-italian', { action: 'add', ply: 22, moves: ['Rb8'] });
  assert.equal(added.action, 'add');
  assert.ok(added.annotation.variations.length >= 1);
  const exported = backend.exportPgn('demo-italian');
  assert.match(exported, /\[Event "Tempo study game"\]/);
  assert.match(exported, /A useful note/);
  assert.match(exported, /\(.*Rb8/);

  const deleted = backend.deleteAnnotation('demo-italian', 5);
  assert.equal(deleted.deleted, true);
  assert.ok(backend.deleteGame('demo-chesscom').deleted);
  assert.equal(backend.listGames().total, 3);
});

test('mock analysis produces classifications, accuracy and engine lines', () => {
  const backend = make();
  const report = backend.analysisMoves({ game_id: 'demo-italian' });
  assert.equal(report.report.moves_total, 22);
  assert.equal(report.report.counts.blunder, 1);
  assert.equal(report.report.counts.book, 6);
  assert.ok(report.report.accuracy.overall > 0 && report.report.accuracy.overall <= 100);
  const fen = 'r1bqk2r/ppp1nppp/3p1b2/3P4/2B1R3/5N2/PP3PPP/R1BQ2K1 w kq - 0 12';
  const lines = backend.analysisLines(fen, 120, null);
  assert.equal(lines.length, 3);
  assert.ok(lines[0].pv.split(' ').length >= 2);
  assert.equal(lines[0].depth > 0, true);
  const wdl = lines[0].wdl;
  assert.equal(wdl.win + wdl.draws + wdl.loss, 100);
  const jobs = backend.analysisJobs({ limit: 5 });
  assert.equal(jobs.jobs[0].status, 'completed');
});

test('mock puzzles follow Lichess semantics with hints, attempts and endgames', async () => {
  const backend = make();
  const puzzle = backend.puzzlesNext({ themes: 'fork' });
  assert.equal(puzzle.id, '00Rcs');
  assert.ok(puzzle.position_fen.includes(' b '));
  const wrong = backend.puzzleMove(puzzle.id, { uci: 'a2a3', moves_played: [] });
  assert.equal(wrong.correct, false);
  assert.equal(wrong.failed, true);
  const first = backend.puzzleMove(puzzle.id, { uci: 'f5g3', moves_played: [] });
  assert.equal(first.correct, true);
  assert.equal(first.finished, false);
  assert.equal(first.opponent_reply, 'e4f4');
  const second = backend.puzzleMove(puzzle.id, { uci: 'g3h1', moves_played: ['f5g3'] });
  assert.equal(second.finished, true);
  assert.equal(second.solved, true);
  const hint = backend.puzzleHint(puzzle.id, { level: 1, moves_played: [] });
  assert.match(hint.text, /fork/i);
  const hint3 = backend.puzzleHint(puzzle.id, { level: 3, moves_played: [] });
  assert.match(hint3.text, /Ng3/);
  const attempt = backend.puzzleAttempt(puzzle.id, { solved: true, hints_used: 0 });
  assert.equal(attempt.delta, 12);
  assert.equal(attempt.rating_after, attempt.rating_before + 12);

  const end = backend.puzzlesNext({ mode: 'endgames' });
  assert.equal(end.id, 'endgame-kqk');
  const tb = backend.tablebase(end.position_fen);
  assert.equal(tb.available, true);
  assert.equal(tb.moves[0].san, 'Qg2#');
  const mateAttempt = backend.puzzleMove(end.id, { uci: 'e2g2', moves_played: [] });
  assert.equal(mateAttempt.solved, true);
  assert.throws(() => backend.tablebase('bad fen'), /FEN|rank/i);
});

test('mock openings lookup, explorer offline/online and SRS repertoire', async () => {
  const backend = make();
  const local = backend.openingsLookup({ play: 'e4 e5 Nf3 Nc6 Bc4' });
  assert.equal(local.matched, true);
  assert.equal(local.eco, 'C53');
  const online = backend.explorer({ source: 'lichess', play: 'e4 e5 Nf3 Nc6 Bc4' });
  assert.equal(online.available, true);
  assert.equal(online.wdl.whitePct + online.wdl.drawsPct + online.wdl.blackPct, 100);
  assert.ok(online.moves.length >= 3);
  const offlineBackend = make({ offline: true });
  const offline = offlineBackend.explorer({ source: 'masters', play: 'e4 e5' });
  assert.equal(offline.available, false);
  assert.equal(offline.stale, true);
  assert.equal(offlineBackend.openingsLookup({ play: 'e4 e5' }).matched, true);

  const list = backend.listRepertoire();
  assert.ok(list.total >= 3);
  assert.ok(list.drill.due_count > 0);
  const due = backend.repertoireDue({ limit: 5 });
  assert.ok(due.count > 0);
  const card = due.cards[0];
  const review = backend.reviewCard(card.id, { grade: 'good' });
  assert.equal(review.interval_min, 4320);
  assert.equal(review.interval_text, '3 days');
  assert.equal(review.lapse, false);
  const again = backend.reviewCard(due.cards[1].id, { grade: 'again' });
  assert.equal(again.interval_text, '1 min');
  assert.equal(again.lapse, true);
  const created = backend.createRepertoire({ color: 'white', name: 'Test line', moves_san: ['d4', 'd5', 'c4'] });
  assert.equal(created.card_count, 3);
  const detail = backend.getRepertoire(created.id);
  assert.equal(detail.cards.length, 3);
  assert.equal(backend.deleteRepertoire(created.id).deleted, true);
  assert.ok(backend.repertoireStats().total_cards > 0);
});

test('mock progress, settings, toolbox and imports', async () => {
  const backend = make();
  const progress = backend.getProgress();
  assert.equal(progress.empty, false);
  assert.ok(progress.plan.length >= 3);
  assert.equal(progress.heatmap.days.length, 84);
  assert.equal(progress.heatmap.weeks, 12);
  assert.ok(progress.recent_games.length > 0);

  const settings = backend.putSettings({ boardTheme: 'tidal', largeText: true });
  assert.equal(settings.settings.boardTheme, 'tidal');
  assert.equal(settings.settings.largeText, true);

  const info = backend.toolboxInfo();
  assert.equal(info.data.schema_version, 2);
  const fen = backend.toolboxFen({ fen: '8/8/8/8/8/6K1/4Q3/7k w - - 0 1' });
  assert.equal(fen.valid, true);
  assert.ok(fen.legal_moves.length > 0);
  assert.throws(() => backend.toolboxFen({ fen: '8/8/8/8/8/8/8 w - - 0 1' }), (err) => err.code === 'invalid_fen');

  const pgn = '[Event "Test"]\n[White "A"]\n[Black "B"]\n[Result "1-0"]\n\n1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0';
  const pgnResult = backend.toolboxPgn({ pgn, action: 'validate' });
  assert.equal(pgnResult.valid, true);
  assert.equal(pgnResult.count, 1);
  const split = backend.toolboxPgn({ pgn: `${pgn}\n\n${pgn}`, action: 'split' });
  assert.equal(split.count, 2);
  const converted = backend.toolboxPgn({ pgn, action: 'convert' });
  assert.equal(converted.games[0].moves.length, 7);

  const imported = backend.importPgn({ pgn, source: 'upload' });
  assert.equal(imported.imported.length, 1);
  assert.equal(imported.imported[0].duplicate, false);
  const duplicate = backend.importPgn({ pgn, source: 'upload' });
  assert.equal(duplicate.imported[0].duplicate, true);
  const broken = backend.importPgn({ pgn: '[Event "Broken"]\n\n1. e4 e5 2. Ke9 *', source: 'upload' });
  assert.equal(broken.imported.length, 0);
  assert.ok(broken.errors.length >= 1);

  const lichess = await backend.importLichess({ username: 'StudyProfile', max: 2 });
  assert.equal(lichess.status, 'completed');
  assert.ok(lichess.imported.length >= 1);
  const exported = backend.exportProgress('csv').body;
  assert.match(exported, /^date,activity_count/);
});

test('mock empty backend drives dashboard and library empty states', () => {
  const backend = make({ empty: true });
  assert.equal(backend.listGames().total, 0);
  assert.equal(backend.getProgress().empty, true);
  assert.equal(backend.listRepertoire().total, 0);
});
