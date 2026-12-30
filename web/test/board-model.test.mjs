import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FILES, RANKS, boardSquares, squareToCoords, coordsToSquare, isLightSquare,
  fenToPieces, pieceInfo, pieceLabel, squareLabel, moveFocus, legalTargetsFromMoves,
  targetsForSquare, squareCenter, evalToWinProb, formatEval, evalSummary, shapeCueList, rgba,
} from '../app/board-model.js';
import { DEMO_FEN, DEMO_SELECTED } from '../app/game-model.js';
import { Chess } from '../vendor/chess.js/chess.js';

test('board order and coordinates', () => {
  assert.deepEqual(FILES, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  assert.deepEqual(RANKS, ['1', '2', '3', '4', '5', '6', '7', '8']);
  const white = boardSquares('white');
  assert.equal(white.length, 64);
  assert.equal(new Set(white).size, 64);
  assert.equal(white[0], 'a8');
  assert.equal(white[7], 'h8');
  assert.equal(white[56], 'a1');
  assert.equal(white[63], 'h1');
  const black = boardSquares('black');
  assert.equal(black[0], 'h1');
  assert.equal(black[63], 'a8');
  assert.deepEqual(squareToCoords('a1'), { file: 0, rank: 0 });
  assert.deepEqual(squareToCoords('e4'), { file: 4, rank: 3 });
  assert.deepEqual(squareToCoords('h8'), { file: 7, rank: 7 });
  assert.equal(coordsToSquare(4, 3), 'e4');
  assert.equal(coordsToSquare(-1, 0), null);
  assert.equal(isLightSquare('a1'), false);
  assert.equal(isLightSquare('h1'), true);
  assert.equal(isLightSquare('a8'), true);
  assert.equal(isLightSquare('e4'), true);
});

test('roving focus follows visual directions for both orientations', () => {
  assert.equal(moveFocus('e4', 'ArrowUp', 'white'), 'e5');
  assert.equal(moveFocus('e4', 'ArrowDown', 'white'), 'e3');
  assert.equal(moveFocus('e4', 'ArrowLeft', 'white'), 'd4');
  assert.equal(moveFocus('e4', 'ArrowRight', 'white'), 'f4');
  assert.equal(moveFocus('a1', 'ArrowLeft', 'white'), 'a1');
  assert.equal(moveFocus('a1', 'ArrowDown', 'white'), 'a1');
  assert.equal(moveFocus('h8', 'ArrowRight', 'white'), 'h8');
  assert.equal(moveFocus('e4', 'ArrowUp', 'black'), 'e3');
  assert.equal(moveFocus('e4', 'ArrowDown', 'black'), 'e5');
  assert.equal(moveFocus('e4', 'ArrowLeft', 'black'), 'f4');
  assert.equal(moveFocus('e4', 'ArrowRight', 'black'), 'd4');
  assert.equal(moveFocus('a1', 'ArrowRight', 'black'), 'a1');
  assert.equal(moveFocus('e4', 'KeyQ', 'white'), 'e4');
});

test('piece names and accessible square labels', () => {
  assert.deepEqual(pieceInfo('wK'), {
    code: 'wK', color: 'w', type: 'k', colorName: 'white', name: 'king', label: 'white king', file: 'wK',
  });
  assert.equal(pieceLabel('bQ'), 'black queen');
  assert.equal(pieceLabel(null), 'empty');
  assert.equal(squareLabel('e4', { piece: 'wN', selected: true }), 'e4, white knight, selected');
  assert.equal(squareLabel('e4', {}), 'e4, empty');
  assert.equal(squareLabel('e4', { piece: 'bK', check: true }), 'e4, black king, in check');
  assert.equal(squareLabel('e4', { legal: true }), 'e4, empty, legal move');
  assert.equal(squareLabel('e4', { piece: 'bP', legal: true, capture: true }), 'e4, black pawn, capture');
});

test('FEN parsing places pieces and matches the demo position', () => {
  const start = fenToPieces('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  assert.equal(Object.keys(start).length, 32);
  assert.equal(start.e1, 'wK');
  assert.equal(start.d8, 'bQ');
  assert.equal(start.a1, 'wR');
  assert.equal(start.h7, 'bP');
  const demo = fenToPieces(DEMO_FEN);
  assert.equal(demo.c1, 'wB');
  assert.equal(demo.e4, 'wR');
  assert.equal(demo.f6, 'bB');
  assert.equal(demo.d6, 'bP');
  assert.equal(demo.d5, 'wP');
  assert.equal(demo.e7, 'bN');
});

test('legal move targets collapse promotion moves into one target', () => {
  const chess = new Chess(DEMO_FEN);
  const targets = legalTargetsFromMoves(chess.moves({ square: DEMO_SELECTED, verbose: true }));
  const list = targetsForSquare(targets, DEMO_SELECTED);
  assert.deepEqual(list.map((t) => t.to).sort(), ['d2', 'e3', 'f4', 'g5', 'h6']);
  assert.ok(list.every((t) => t.promotion === false));

  const promo = new Chess('8/1P4k1/8/8/8/8/6K1/8 w - - 0 1');
  const promoMoves = promo.moves({ square: 'b7', verbose: true });
  assert.equal(promoMoves.length, 4);
  const promoMap = legalTargetsFromMoves(promoMoves);
  const promoList = targetsForSquare(promoMap, 'b7');
  assert.equal(promoList.length, 1);
  assert.equal(promoList[0].to, 'b8');
  assert.equal(promoList[0].promotion, true);
  assert.deepEqual(promoList[0].promotions.slice().sort(), ['b', 'n', 'q', 'r']);
});

test('evaluation formatting and win probability', () => {
  assert.equal(evalToWinProb({ cp: 0 }), 0.5);
  assert.ok(evalToWinProb({ cp: 200 }) > 0.7);
  assert.ok(evalToWinProb({ cp: -200 }) < 0.3);
  assert.equal(evalToWinProb({ mate: 3 }), 0.99);
  assert.equal(evalToWinProb({ mate: -2 }), 0.01);
  assert.equal(formatEval({ cp: 60 }), '+0.6');
  assert.equal(formatEval({ cp: 0 }), '0.0');
  assert.equal(formatEval({ cp: -120 }), '-1.2');
  assert.equal(formatEval({ mate: 3 }), 'M3');
  assert.equal(formatEval({ mate: -2 }), '-M2');
  assert.equal(evalSummary({ cp: 10 }), 'roughly equal');
  assert.equal(evalSummary({ cp: 150 }), 'White is better');
  assert.equal(evalSummary({ cp: -150 }), 'Black is better');
  assert.equal(evalSummary({ mate: 2 }), 'White mates in 2');
});

test('arrow geometry and theme helpers', () => {
  assert.deepEqual(squareCenter('e4', 'white'), { x: 4.5, y: 4.5 });
  assert.deepEqual(squareCenter('e4', 'black'), { x: 3.5, y: 3.5 });
  assert.deepEqual(squareCenter('a8', 'white'), { x: 0.5, y: 0.5 });
  assert.deepEqual(squareCenter('h1', 'white'), { x: 7.5, y: 7.5 });
  assert.deepEqual(shapeCueList({ shapeCues: false }).length, 3);
  assert.ok(shapeCueList({ shapeCues: true }).includes('selection corner brackets'));
  assert.ok(shapeCueList({ shapeCues: true }).includes('capture hollow ring'));
  assert.equal(rgba('#FFD400', 0.5), 'rgba(255, 212, 0, 0.5)');
  assert.equal(rgba('#000000', 0.25), 'rgba(0, 0, 0, 0.25)');
});
