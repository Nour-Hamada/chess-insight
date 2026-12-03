import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';
import { pvToLineSteps, explainPlayedMove, explainCurrentPosition } from '../src/coach.js';

test('pvToLineSteps converts UCI PV into playable SAN steps with valid FENs', () => {
  const startFen = new Chess().fen();
  const line = pvToLineSteps(startFen, ['e2e4', 'e7e5', 'g1f3', 'b8c6'], 6);
  assert.equal(line.steps.length, 4);
  assert.equal(line.steps[0].san, 'e4');
  assert.equal(line.steps[2].san, 'Nf3');
  assert.equal(line.text, '1. e4 e5 2. Nf3 Nc6');
  assert.equal(new Chess(line.steps[3].fenAfter).turn(), 'w');
});

test('explainPlayedMove explains a blunder allowing forced checkmate and provides proof & best lines', () => {
  // Scholar's mate setup: 3... Nf6?? allows 4. Qxf7#
  const board = new Chess();
  for (const san of ['e4', 'e5', 'Bc4', 'Nc6', 'Qh5']) board.move(san);
  const move = board.move('Nf6');

  const explanation = explainPlayedMove({
    move,
    category: 'blunder',
    accuracy: 0,
    bestEval: { cpWhite: -20, best: 'g7g6', bestSan: 'g6', pv: ['g7g6', 'h5f3', 'g8f6'] },
    afterEval: { cpWhite: 9950, best: 'h5f7', bestSan: 'Qxf7#', pv: ['h5f7'] },
  });

  assert.equal(explanation.isWeak, true);
  assert.equal(explanation.returnTarget, 'before');
  assert.match(explanation.reason, /كش مات إجباري/);
  assert.match(explanation.reason, /Qxf7#/);
  assert.match(explanation.reason, /g6/);
  assert.equal(explanation.refutationLine.steps[0].san, 'Qxf7#');
  assert.equal(explanation.bestLine.steps[0].san, 'g6');
});

test('explainPlayedMove explains a hanging piece mistake (e.g. hanging rook) accurately', () => {
  // Black moves Rd1 hanging the rook on d1 where White plays Rxd1
  const fenBefore = '3r2k1/5ppp/8/8/8/8/5PPP/3R2K1 b - - 0 1';
  const board = new Chess(fenBefore);
  const move = board.move({ from: 'd8', to: 'd2' }); // hanging rook on d2 to Rxd2

  const explanation = explainPlayedMove({
    move,
    category: 'blunder',
    accuracy: 5,
    bestEval: { cpWhite: 0, best: 'd8d1', bestSan: 'Rxd1+', pv: ['d8d1', 'g1f1'] },
    afterEval: { cpWhite: 550, best: 'd1d2', bestSan: 'Rxd2', pv: ['d1d2', 'g8f8'] },
  });

  assert.equal(explanation.isWeak, true);
  assert.match(explanation.reason, /الرخ/);
  assert.match(explanation.reason, /d2/);
  assert.match(explanation.reason, /Rxd2/);
  assert.equal(explanation.refutationLine.steps[0].san, 'Rxd2');
  assert.equal(explanation.bestLine.steps[0].san, 'Rxd1#');
});

test('explainCurrentPosition produces clickable continuation line for initial uploaded positions', () => {
  const fen = 'r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4';
  const pos = explainCurrentPosition({
    fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5Q2/PPPP1PPP/RNB1K1NR w KQkq - 3 3',
    evaluation: { cpWhite: 40, best: 'g1e2', bestSan: 'Ne2', pv: ['g1e2', 'g8f6', 'd2d3'] },
  });
  assert.ok(pos);
  assert.equal(pos.isWeak, false);
  assert.equal(pos.refutationLine.steps.length, 3);
  assert.equal(pos.refutationLine.steps[0].san, 'Ne2');
  assert.equal(pos.returnTarget, 'current');
  // Terminal checkmate position returns null cleanly (no continuation)
  assert.equal(explainCurrentPosition({ fen, evaluation: { cpWhite: 10000, best: '(none)', pv: [] } }), null);
});
