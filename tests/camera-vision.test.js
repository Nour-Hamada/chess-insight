import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseHTML } from 'linkedom';
import {
  applyHomography,
  computeHomography,
  denoiseMoire,
  flattenIllumination,
  isValidQuad,
  normalizeQuadOrder,
  warpQuadGray,
} from '../src/camera-vision.js';

test('normalizeQuadOrder orders arbitrary 4 corners into [TL, TR, BR, BL]', () => {
  const scrambled = [
    { x: 0.85, y: 0.9 },
    { x: 0.1, y: 0.15 },
    { x: 0.15, y: 0.85 },
    { x: 0.9, y: 0.12 },
  ];
  const ordered = normalizeQuadOrder(scrambled);
  assert.deepEqual(ordered, [
    { x: 0.1, y: 0.15 },
    { x: 0.9, y: 0.12 },
    { x: 0.85, y: 0.9 },
    { x: 0.15, y: 0.85 },
  ]);
  assert.equal(isValidQuad(ordered, 0.05), true);
  assert.equal(isValidQuad([
    { x: 0.1, y: 0.1 },
    { x: 0.9, y: 0.1 },
    { x: 0.2, y: 0.2 }, // Concave
    { x: 0.1, y: 0.9 },
  ], 0.01), false);
});

test('computeHomography maps trapezoid camera quad exactly onto unit square', () => {
  const unit = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];
  const trapezoid = [
    { x: 180, y: 120 },
    { x: 620, y: 130 },
    { x: 740, y: 680 },
    { x: 70, y: 660 },
  ];
  const H = computeHomography(unit, trapezoid);
  assert.ok(H, 'homography should be solvable');
  for (let i = 0; i < 4; i++) {
    const mapped = applyHomography(H, unit[i].x, unit[i].y);
    assert.ok(Math.abs(mapped.x - trapezoid[i].x) < 1e-4);
    assert.ok(Math.abs(mapped.y - trapezoid[i].y) < 1e-4);
  }
});

test('warpQuadGray rectifies a tilted perspective checkerboard cleanly', () => {
  const w = 240, h = 240;
  const quad = [
    { x: 55, y: 30 },
    { x: 185, y: 35 },
    { x: 220, y: 210 },
    { x: 20, y: 205 },
  ];
  const unit = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];
  // Paint synthetic perspective checkerboard into image using inverse homography (quad -> unit)
  const Hinv = computeHomography(quad, unit);
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = applyHomography(Hinv, x, y);
      if (p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) {
        const sqX = Math.min(7, Math.floor(p.x * 8));
        const sqY = Math.min(7, Math.floor(p.y * 8));
        data[y * w + x] = (sqX + sqY) % 2 === 0 ? 225 : 45;
      } else {
        data[y * w + x] = 128;
      }
    }
  }

  const warped = warpQuadGray({ data, width: w, height: h }, quad, 128);
  assert.ok(warped);
  assert.equal(warped.width, 128);
  // Sample centers of (0,0) light and (0,1) dark squares in unwarped output
  const lightCenter = warped.data[8 * 128 + 8];
  const darkCenter = warped.data[8 * 128 + 24];
  assert.ok(lightCenter > 195, `expected light square > 195, got ${lightCenter}`);
  assert.ok(darkCenter < 75, `expected dark square < 75, got ${darkCenter}`);
});

test('flattenIllumination removes uneven lighting glare while preserving checkerboard contrast', () => {
  const w = 128, h = 128;
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Strong shadow on left (0.35x) to bright glare on right (1.0x)
      const lightField = 0.35 + 0.65 * (x / (w - 1));
      const base = ((Math.floor(x / 16) + Math.floor(y / 16)) % 2 === 0) ? 210 : 80;
      data[y * w + x] = base * lightField;
    }
  }
  const flat = flattenIllumination({ data, width: w, height: h }, 18);
  const leftLight = flat.data[8 * w + 8];
  const rightLight = flat.data[8 * w + (w - 24)];
  const leftDark = flat.data[8 * w + 24];
  assert.ok(leftLight > leftDark + 50, 'local contrast preserved on dim side');
  assert.ok(Math.abs(leftLight - rightLight) < 55, `glare flattened: left=${leftLight}, right=${rightLight}`);
});

test('denoiseMoire damps high-frequency pixel grid striping', () => {
  const w = 64, h = 64;
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      data[y * w + x] = 128 + ((x + y) % 2 === 0 ? 40 : -40);
    }
  }
  const smoothed = denoiseMoire({ data, width: w, height: h });
  const center = smoothed.data[32 * w + 32];
  assert.ok(Math.abs(center - 128) < 1e-3, `checkerboard moire should average to 128, got ${center}`);
});

test('index.html exposes editor flip button, camera viewfinder, and 4-corner quad controls', async () => {
  const { window, document } = parseHTML(fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8'));
  Object.assign(globalThis, { window, document });

  assert.ok(document.getElementById('editor-flip-btn'), 'editor flip button exists inside #editor-bar');
  assert.ok(document.getElementById('editor-camera-btn'), 'editor camera button exists inside #editor-bar');
  assert.ok(document.getElementById('camera-live-area'), 'live camera viewfinder exists');
  assert.ok(document.getElementById('btn-camera-snap'), 'camera shutter button exists');
  assert.ok(document.getElementById('screenshot-quad-layer'), '4-corner perspective layer exists');
  assert.equal(document.querySelectorAll('#screenshot-quad-layer .quad-handle').length, 4);

  const { initScreenshotFeature } = await import('../src/screenshot.js?cam=' + Math.random());
  const api = initScreenshotFeature({ onApplyFen: () => {}, onStatus: () => {} });
  assert.equal(typeof api.openCamera, 'function');

  // Toggling 4-corner quad mode reveals the handles and apply button
  const toggleBtn = document.getElementById('btn-toggle-quad');
  const applyBtn = document.getElementById('btn-apply-quad');
  const quadLayer = document.getElementById('screenshot-quad-layer');
  assert.equal(quadLayer.hidden, true);
  assert.equal(applyBtn.hidden, true);
  toggleBtn.click();
  assert.equal(quadLayer.hidden, false);
  assert.equal(applyBtn.hidden, false);
  assert.equal(toggleBtn.getAttribute('aria-pressed'), 'true');
});
