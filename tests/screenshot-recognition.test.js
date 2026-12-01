import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePlacement, cleanPlacement, resolveBoardOrientation, decodeProbsConstrained } from '../src/screenshot-recognition.js';

const valid = '4k3/8/8/8/8/8/8/4K3';
test('accepts a valid minimal chess placement', () => {
  assert.equal(validatePlacement(valid).ok, true);
});
test('rejects missing or duplicated kings; never invents them', () => {
  assert.equal(validatePlacement('8/8/8/8/8/8/8/4K3').ok, false);
  assert.equal(validatePlacement('4k3/8/8/8/8/8/8/4KK2').ok, false);
});
test('rejects malformed grids and invalid piece symbols', () => {
  for (const fen of [
    '4k3/8/8/8/8/8/8/4K2',
    '4k3/8/8/8/8/8/8/3XK3',
    '4k3/8/8/8/8/8/4K3',
  ]) assert.equal(validatePlacement(fen).ok, false, fen);
});
test('rejects impossible pawn ranks and oversized armies', () => {
  assert.equal(validatePlacement('P3k3/8/8/8/8/8/8/4K3').ok, false);
  assert.equal(validatePlacement('4k3/PPPPPPPP/PPPPPPPP/8/8/8/8/4K3').ok, false);
});
test('rejects mutually adjacent kings', () => {
  assert.equal(validatePlacement('8/8/8/8/8/4k3/4K3/8').ok, false);
});

test('accepts the actual position from the regression screenshot', () => {
  const placement = 'rnb1k1nr/3pb1pp/p1p5/1p2p3/4P3/2N1B3/PPP1QPPP/2KR1B1R';
  assert.equal(validatePlacement(placement).ok, true);
});
test('rejects bishop explosion from the former overlay-detection heuristic', () => {
  assert.equal(validatePlacement('rbbqkbnr/pppppppp/b1b1b1b1/8/8/8/PPPPPPPP/RNBQKBNR').ok, false);
});
test('permits a real promoted piece only if a pawn has disappeared', () => {
  assert.equal(validatePlacement('4k3/8/8/8/8/8/PPPPPPP1/RNBQKBBR').ok, true);
  assert.equal(validatePlacement('4k3/8/8/8/8/8/PPPPPPPP/RNBQKBBR').ok, false);
});

test('cleanPlacement removes impossible pawns on back ranks caused by video UI overlays', () => {
  const withOverlay = '1P6/3Q1ppk/4p2p/2p1P3/1R2N3/6P1/q3rP1P/5K2';
  const cleaned = cleanPlacement(withOverlay);
  assert.equal(cleaned, '8/3Q1ppk/4p2p/2p1P3/1R2N3/6P1/q3rP1P/5K2');
  assert.equal(validatePlacement(cleaned).ok, true);
});

test('resolveBoardOrientation detects Black at bottom and rotates 180 degrees so bottom side attacks upward', () => {
  // Raw image read with Black at bottom (rows 6-7) and White at top (rows 0-1)
  const blackBottom = 'RNBKQBNR/PPPPPPPP/8/8/8/8/pppppppp/rnbkqbnr';
  const resolved = resolveBoardOrientation(blackBottom);
  assert.equal(resolved.orientation, 'black');
  assert.equal(resolved.placement, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR');

  // Pawnless endgame with Black pieces visually at bottom and White at top
  const pawnlessBlackBottom = '4K3/8/8/8/8/8/3r4/4k3';
  const resolvedPawnless = resolveBoardOrientation(pawnlessBlackBottom);
  assert.equal(resolvedPawnless.orientation, 'black');
  assert.equal(resolvedPawnless.placement, '3k4/4r3/8/8/8/8/8/3K4');
});

test('decodeProbsConstrained prevents back-rank pawns and rescues missing or duplicate kings', () => {
  // 64 tiles x 13 classes ('1KQRBNPkqrbnp')
  const probs = new Float32Array(64 * 13);
  for (let t = 0; t < 64; t++) probs[t * 13 + 0] = 0.95; // empty
  // Tile 4 (e1, rank 0): strong White King (idx 1)
  probs[4 * 13 + 0] = 0.01; probs[4 * 13 + 1] = 0.90;
  // Tile 3 (d1, rank 0): accidental duplicate White King (0.48), runner-up Queen (0.46)
  probs[3 * 13 + 0] = 0.01; probs[3 * 13 + 1] = 0.48; probs[3 * 13 + 2] = 0.46;
  // Tile 60 (e8, rank 7): missed Black King — top is Black Queen (0.50), runner-up Black King (0.35)
  probs[60 * 13 + 0] = 0.01; probs[60 * 13 + 8] = 0.50; probs[60 * 13 + 7] = 0.35;
  // Tile 56 (a8, rank 7): impossible edge pawn (0.60), runner-up empty (0.35)
  probs[56 * 13 + 0] = 0.35; probs[56 * 13 + 6] = 0.60;

  const decoded = decodeProbsConstrained(probs);
  assert.equal(validatePlacement(decoded.placement).ok, true);
  assert.equal(decoded.placement, '4k3/8/8/8/8/8/8/3QK3');
});
