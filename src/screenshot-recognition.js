import { recognizeGrayscaleBoard } from './grayscale-board-recognition.js';
import {
  denoiseMoire,
  detectBoardQuad,
  flattenIllumination,
  normalizeQuadOrder,
  warpQuadGray,
  warpQuadToCanvas,
} from './camera-vision.js';
// Hybrid screenshot & camera recognition (VISION 5.0):
// - Fast local ONNX neural model for 2D digital screenshots
// - Multimodal Gemini Vision cloud rescue for real 3D physical boards & angled camera photos
const CLOUD_VISION_ENDPOINT = 'https://www.nour-eddin.art/api/chess-vision';
const getStaticBase = () => new URL('.', document.baseURI).href;
const LABELS = '1KQRBNPkqrbnp';
const MAX_DETECT_DIM = 1600;
let runtimePromise;

export function cleanPlacement(placement) {
  if (typeof placement !== 'string') return placement;
  const rows = placement.trim().split('/');
  if (rows.length !== 8) return placement;

  // Pawns on the 1st rank (row index 7) or 8th rank (row index 0) are strictly impossible in chess.
  // In screenshots, badges (like inaccuracy marks, buttons, or board coordinates) frequently get classified as pawns on edge ranks.
  const cleanEdgeRow = (row) => {
    let cells = [];
    for (const ch of row) {
      if (/^[1-8]$/.test(ch)) {
        for (let i = 0; i < Number(ch); i++) cells.push(null);
      } else if (ch === 'P' || ch === 'p') {
        cells.push(null);
      } else {
        cells.push(ch);
      }
    }
    if (cells.length !== 8) return row;
    let out = '', empty = 0;
    for (const c of cells) {
      if (!c) empty++;
      else {
        if (empty > 0) { out += empty; empty = 0; }
        out += c;
      }
    }
    if (empty > 0) out += empty;
    return out || '8';
  };

  rows[0] = cleanEdgeRow(rows[0]);
  rows[7] = cleanEdgeRow(rows[7]);
  return rows.join('/');
}

export function validatePlacement(placement) {
  if (typeof placement !== 'string') return { ok: false, reason: 'الترميز غير معروف.' };
  const rows = placement.trim().split('/');
  if (rows.length !== 8) return { ok: false, reason: 'يجب أن تحتوي الرقعة على 8 صفوف.' };
  const counts = { K: 0, k: 0, P: 0, p: 0, white: 0, black: 0 };
  const kings = [];
  for (let r = 0; r < 8; r++) {
    let columns = 0;
    for (const token of rows[r]) {
      if (/^[1-8]$/.test(token)) { columns += Number(token); continue; }
      if (!/^[pnbrqkPNBRQK]$/.test(token)) return { ok: false, reason: 'حرف غير صالح في الرقعة.' };
      if (token === 'P' || token === 'p') {
        if (r === 0 || r === 7) return { ok: false, reason: 'يوجد بيدق على الصف الأول أو الثامن.' };
        counts[token]++;
      }
      counts[token === token.toUpperCase() ? 'white' : 'black']++;
      if (token === 'K' || token === 'k') { counts[token]++; kings.push([r, columns]); }
      columns++;
    }
    if (columns !== 8) return { ok: false, reason: 'بعض الصفوف ليست 8 مربعات.' };
  }
  if (counts.K !== 1 || counts.k !== 1) return { ok: false, reason: 'يجب اكتشاف ملك واحد لكل لون، دون إضافته افتراضياً.' };
  if (counts.P > 8 || counts.p > 8 || counts.white > 16 || counts.black > 16) {
    return { ok: false, reason: 'عدد القطع غير ممكن في مباراة شطرنج.' };
  }
  // Extra major/minor pieces require a pawn to have promoted.
  // A snapshot with five bishops and all eight pawns is impossible.
  for (const color of ['w', 'b']) {
    const make = type => color === 'w' ? type.toUpperCase() : type;
    const countsOf = piece => [...placement].filter(c => c === piece).length;
    const missingPawns = 8 - countsOf(make('p'));
    const extra = Math.max(0, countsOf(make('q')) - 1)
      + Math.max(0, countsOf(make('r')) - 2)
      + Math.max(0, countsOf(make('b')) - 2)
      + Math.max(0, countsOf(make('n')) - 2);
    if (extra > missingPawns) return { ok: false, reason: 'ترقيات قطع غير ممكنة مقارنة بعدد البيادق.' };
  }
  if (Math.abs(kings[0][0] - kings[1][0]) <= 1 && Math.abs(kings[0][1] - kings[1][1]) <= 1) {
    return { ok: false, reason: 'الملكان متجاوران.' };
  }
  return { ok: true, reason: '' };
}

export function flipPlacement180(placement) {
  return placement
    .split('/')
    .reverse()
    .map(row => row.split('').reverse().join(''))
    .join('/');
}

/**
 * Determine board perspective so the side visually at the bottom ALWAYS attacks upward.
 * Input `placement` is read as top-of-image = row 0 (rank 8), bottom-of-image = row 7 (rank 1).
 * If Black is visually at the bottom (and White at the top), rotates 180 degrees into
 * canonical FEN (White ranks 1-2, Black ranks 7-8) and returns `orientation: 'black'`.
 */
export function resolveBoardOrientation(placement) {
  if (typeof placement !== 'string') return { placement, orientation: 'white' };
  const rows = placement.trim().split('/');
  if (rows.length !== 8) return { placement, orientation: 'white' };

  const wPawns = [], bPawns = [];
  const wAll = [], bAll = [];
  let wKingRow = null, bKingRow = null;

  for (let r = 0; r < 8; r++) {
    for (const ch of rows[r]) {
      if (/^[1-8]$/.test(ch)) continue;
      const isWhite = ch === ch.toUpperCase();
      if (isWhite) wAll.push(r);
      else bAll.push(r);
      if (ch === 'P') wPawns.push(r);
      else if (ch === 'p') bPawns.push(r);
      else if (ch === 'K') wKingRow = r;
      else if (ch === 'k') bKingRow = r;
    }
  }

  const avg = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
  let blackAtBottom = false;

  const avgWP = avg(wPawns);
  const avgBP = avg(bPawns);
  if (avgWP !== null && avgBP !== null && Math.abs(avgBP - avgWP) > 0.25) {
    // Row 0 is top, Row 7 is bottom. Larger row index = closer to bottom of image.
    blackAtBottom = avgBP > avgWP;
  } else if (avgWP !== null && avgBP === null) {
    // Only White pawns: if they sit near the top (rows 1..2), White is at the top -> Black at bottom.
    const avgAllB = avg(bAll);
    if (avgAllB !== null && avgAllB > avgWP + 0.5) blackAtBottom = true;
    else if (avgWP <= 2.2) blackAtBottom = true;
  } else if (avgBP !== null && avgWP === null) {
    // Only Black pawns: if they sit near the bottom (rows 5..6), Black is at the bottom.
    const avgAllW = avg(wAll);
    if (avgAllW !== null && avgBP > avgAllW + 0.5) blackAtBottom = true;
    else if (avgBP >= 4.8) blackAtBottom = true;
  } else {
    // Pawnless position: use average row of all pieces, breaking ties with kings.
    const avgW = avg(wAll);
    const avgB = avg(bAll);
    if (avgW !== null && avgB !== null && Math.abs(avgB - avgW) > 0.5) {
      blackAtBottom = avgB > avgW;
    } else if (wKingRow !== null && bKingRow !== null && Math.abs(bKingRow - wKingRow) >= 2) {
      blackAtBottom = bKingRow > wKingRow;
    }
  }

  if (blackAtBottom) {
    return { placement: flipPlacement180(placement), orientation: 'black' };
  }
  return { placement, orientation: 'white' };
}

/**
 * Decode [64, 13] CNN probabilities into FEN placement using chess-constrained decoding:
 * - Forbids impossible pawns on rank 1 / rank 8 (picks best non-pawn class instead).
 * - Deduplicates extra kings (keeps strongest king, demotes duplicates to runner-up class).
 * - Rescues a missing king when a strong runner-up king probability exists (>= 0.14).
 */
export function decodeProbsConstrained(probs) {
  // Model tiles are ordered rank=0..7 (A1..H1 up to A8..H8), file=0..7.
  const pickedIdx = new Int8Array(64);
  const pickedProb = new Float32Array(64);
  const WHITE_KING = 1; // 'K'
  const BLACK_KING = 7; // 'k'
  const WHITE_PAWN = 6; // 'P'
  const BLACK_PAWN = 12; // 'p'

  const bestClass = (tile, forbidSet) => {
    let bestC = 0;
    let bestP = -1;
    for (let c = 0; c < 13; c++) {
      if (forbidSet && forbidSet.has(c)) continue;
      const p = probs[tile * 13 + c];
      if (p > bestP) { bestP = p; bestC = c; }
    }
    return { c: bestC, p: bestP };
  };

  for (let tile = 0; tile < 64; tile++) {
    const rank = Math.floor(tile / 8); // 0 = bottom rank (1), 7 = top rank (8)
    const forbid = (rank === 0 || rank === 7) ? new Set([WHITE_PAWN, BLACK_PAWN]) : null;
    const { c, p } = bestClass(tile, forbid);
    pickedIdx[tile] = c;
    pickedProb[tile] = p;
  }

  // Enforce at most 1 king per color and rescue a missing king if board has pieces of that color
  for (const [kingCls, colorStart, colorEnd] of [[WHITE_KING, 1, 6], [BLACK_KING, 7, 12]]) {
    const kingTiles = [];
    let colorPieces = 0;
    for (let tile = 0; tile < 64; tile++) {
      if (pickedIdx[tile] === kingCls) kingTiles.push(tile);
      if (pickedIdx[tile] >= colorStart && pickedIdx[tile] <= colorEnd) colorPieces++;
    }
    if (kingTiles.length > 1) {
      kingTiles.sort((a, b) => probs[b * 13 + kingCls] - probs[a * 13 + kingCls]);
      for (let i = 1; i < kingTiles.length; i++) {
        const tile = kingTiles[i];
        const rank = Math.floor(tile / 8);
        const forbid = new Set([kingCls]);
        if (rank === 0 || rank === 7) { forbid.add(WHITE_PAWN); forbid.add(BLACK_PAWN); }
        const alt = bestClass(tile, forbid);
        pickedIdx[tile] = alt.c;
        pickedProb[tile] = alt.p;
      }
    } else if (kingTiles.length === 0 && colorPieces >= 1) {
      let bestTile = -1;
      let bestKingP = 0.14;
      for (let tile = 0; tile < 64; tile++) {
        const kp = probs[tile * 13 + kingCls];
        if (kp > bestKingP && pickedIdx[tile] !== WHITE_KING && pickedIdx[tile] !== BLACK_KING) {
          bestKingP = kp;
          bestTile = tile;
        }
      }
      if (bestTile !== -1) {
        pickedIdx[bestTile] = kingCls;
        pickedProb[bestTile] = bestKingP;
      }
    }
  }

  const ranks = [];
  let sumConf = 0;
  let minConf = 1;
  for (let r = 7; r >= 0; r--) {
    let row = '';
    for (let f = 0; f < 8; f++) {
      const tile = r * 8 + f;
      row += LABELS[pickedIdx[tile]];
      sumConf += pickedProb[tile];
      if (pickedProb[tile] < minConf) minConf = pickedProb[tile];
    }
    ranks.push(row);
  }
  const placement = ranks.join('/').replace(/1{2,}/g, m => String(m.length));
  return {
    placement,
    meanConfidence: sumConf / 64,
    minConfidence: minConf,
  };
}

async function getRuntime() {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      let fenshot, ort;
      try {
        [fenshot, ort] = await Promise.all([
          import('@scoriiu/fenshot'),
          import('onnxruntime-web/wasm'),
        ]);
      } catch {
        throw new Error('تم تحديث التطبيق مؤخراً — يرجى تحديث الصفحة (Refresh) ثم المحاولة مجدداً.');
      }
      ort.env.wasm.wasmPaths = new URL('ort/', getStaticBase()).href;
      // Avoid SharedArrayBuffer worker errors on hosts without COOP/COEP (like GitHub Pages).
      if (typeof SharedArrayBuffer === 'undefined') {
        ort.env.wasm.numThreads = 1;
      }
      const modelUrl = new URL('models/chess-tiles-v2.onnx', getStaticBase()).href;
      const session = await ort.InferenceSession.create(modelUrl, {
        executionProviders: ['wasm'],
      });
      return { fenshot, ort, session };
    })().catch(error => {
      runtimePromise = null;
      throw error;
    });
  }
  return runtimePromise;
}

function bitmapToGray(img, rotationDeg = 0) {
  const srcW = 'naturalWidth' in img ? img.naturalWidth : img.width;
  const srcH = 'naturalHeight' in img ? img.naturalHeight : img.height;
  const scale = Math.min(1, MAX_DETECT_DIM / Math.max(srcW, srcH));
  const dw = Math.max(1, Math.round(srcW * scale));
  const dh = Math.max(1, Math.round(srcH * scale));
  const rotated90 = rotationDeg === 90 || rotationDeg === 270;
  const cw = rotated90 ? dh : dw;
  const ch = rotated90 ? dw : dh;

  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2d context unavailable');
  ctx.save();
  ctx.translate(cw / 2, ch / 2);
  if (rotationDeg) ctx.rotate((rotationDeg * Math.PI) / 180);
  ctx.drawImage(img, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();

  const rgba = ctx.getImageData(0, 0, cw, ch).data;
  const data = new Float32Array(cw * ch);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j++) {
    data[j] = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
  }
  return { data, width: cw, height: ch, scale };
}

function normalizeContrast(gray) {
  const { data, width, height } = gray;
  const hist = new Uint32Array(256);
  for (let i = 0; i < data.length; i++) {
    hist[Math.max(0, Math.min(255, Math.round(data[i])))]++;
  }
  const total = data.length;
  const lowCut = total * 0.02;
  const highCut = total * 0.98;
  let acc = 0, lo = 0, hi = 255;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= lowCut) { lo = i; break; }
  }
  acc = 0;
  for (let i = 255; i >= 0; i--) {
    acc += hist[i];
    if (acc >= total - highCut) { hi = i; break; }
  }
  const span = Math.max(1, hi - lo);
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) {
    out[i] = Math.max(0, Math.min(255, ((data[i] - lo) * 255) / span));
  }
  return { data: out, width, height, scale: gray.scale };
}

async function classifyBox(runtime, gray, corners) {
  const { fenshot, ort, session } = runtime;
  const tiles = fenshot.extractTiles(gray, corners);
  const out = await session.run({ tiles: new ort.Tensor('float32', tiles, [64, 1024]) });
  const probs = out['probs'].data;
  const raw = fenshot.probsToPlacement(probs);
  const constrained = decodeProbsConstrained(probs);

  // Prefer constrained decode if raw fails validation or has edge-rank pawns
  const rawClean = cleanPlacement(raw.placement);
  const rawValid = validatePlacement(rawClean).ok;
  const conValid = validatePlacement(constrained.placement).ok;
  const chosen = (!rawValid && conValid) ? constrained : {
    placement: rawClean,
    meanConfidence: raw.meanConfidence,
    minConfidence: raw.minConfidence,
  };
  const oriented = resolveBoardOrientation(chosen.placement);
  const finalPlacement = cleanPlacement(oriented.placement);
  const validation = validatePlacement(finalPlacement);

  return {
    placement: finalPlacement,
    orientation: oriented.orientation,
    corners,
    valid: validation.ok,
    reason: validation.reason,
    meanConfidence: chosen.meanConfidence,
    minConfidence: chosen.minConfidence,
    reliable: Boolean(validation.ok && chosen.meanConfidence >= 0.85 && chosen.minConfidence >= 0.55),
    plausible: validation.ok,
    method: 'onnx-vision',
  };
}

function candidateScore(c) {
  if (!c || !c.placement) return -1;
  const pieceCount = c.placement.replace(/[1-8/]/g, '').length;
  if (pieceCount === 0) return 0;
  return (c.valid ? 10 : 0)
    + (c.reliable ? 4 : 0)
    + c.meanConfidence * 3
    + c.minConfidence * 1.5
    + Math.min(pieceCount, 32) * 0.01;
}

async function runOnGray(runtime, gray, { cropped = false } = {}) {
  const { fenshot } = runtime;
  const candidates = [];

  // 1. If user explicitly cropped the board (or image is nearly square), test direct full-frame & tiny border insets
  const isNearSquare = Math.abs(gray.width - gray.height) <= Math.max(gray.width, gray.height) * 0.1;
  if (cropped || isNearSquare) {
    const insets = cropped ? [0, 0.018, 0.035] : [0, 0.025];
    for (const inset of insets) {
      const dx = gray.width * inset;
      const dy = gray.height * inset;
      const box = { x0: dx, y0: dy, x1: gray.width - dx, y1: gray.height - dy };
      const cand = await classifyBox(runtime, gray, box);
      candidates.push(cand);
      if (cand.reliable && cand.meanConfidence >= 0.94) return cand;
    }
    // Also try snapCorners refinement on the full frame
    const fullBox = { x0: 0, y0: 0, x1: gray.width, y1: gray.height };
    const snapped = fenshot.snapCorners(gray, fullBox);
    if (snapped.x1 - snapped.x0 > gray.width * 0.75 && snapped.y1 - snapped.y0 > gray.height * 0.75) {
      candidates.push(await classifyBox(runtime, gray, snapped));
    }
  }

  // 2. Run fenshot's Hough gradient + checkerboard detector (up to 3 passes)
  let working = gray;
  for (let pass = 0; pass < 3; pass++) {
    const corners = fenshot.findChessboardCorners(working);
    if (!corners) break;
    const rawCand = await classifyBox(runtime, gray, corners);
    candidates.push(rawCand);
    const snapped = fenshot.snapCorners(gray, corners);
    if (snapped.x0 !== corners.x0 || snapped.y0 !== corners.y0 || snapped.x1 !== corners.x1 || snapped.y1 !== corners.y1) {
      candidates.push(await classifyBox(runtime, gray, snapped));
    }
    const bestSoFar = candidates.reduce((a, b) => candidateScore(b) > candidateScore(a) ? b : a, null);
    if (bestSoFar?.reliable && bestSoFar.meanConfidence >= 0.92) return bestSoFar;

    // Mask out this box and search for another board region on the page
    const masked = Float32Array.from(working.data);
    const x0 = Math.max(0, Math.floor(corners.x0));
    const y0 = Math.max(0, Math.floor(corners.y0));
    const x1 = Math.min(working.width, Math.ceil(corners.x1));
    const y1 = Math.min(working.height, Math.ceil(corners.y1));
    for (let y = y0; y < y1; y++) masked.fill(128, y * working.width + x0, y * working.width + x1);
    working = { data: masked, width: working.width, height: working.height, scale: working.scale };
  }

  // 3. Fallback for rectangular screenshots where corner detection missed: try centered square crop
  if (!candidates.some(c => c.valid)) {
    const side = Math.min(gray.width, gray.height);
    const x0 = (gray.width - side) / 2;
    const y0 = (gray.height - side) / 2;
    candidates.push(await classifyBox(runtime, gray, { x0, y0, x1: x0 + side, y1: y0 + side }));
  }

  return candidates.reduce((a, b) => candidateScore(b) > candidateScore(a) ? b : a, null);
}

async function cropModelBoard(source, corners) {
  if (!corners || !('createImageBitmap' in window)) return null;
  const img = await createImageBitmap(source);
  try {
    const scale = Math.min(1, MAX_DETECT_DIM / Math.max(img.width, img.height));
    const x = Math.max(0, corners.x0 / scale);
    const y = Math.max(0, corners.y0 / scale);
    const width = Math.min(img.width - x, (corners.x1 - corners.x0) / scale);
    const height = Math.min(img.height - y, (corners.y1 - corners.y0) / scale);
    if (width < 140 || height < 140 || Math.abs(width - height) > Math.max(width, height) * 0.08) return null;
    const c = document.createElement('canvas');
    c.width = 752;
    c.height = 752;
    c.getContext('2d').drawImage(img, x, y, width, height, 0, 0, 752, 752);
    return await new Promise(resolve => c.toBlob(resolve, 'image/png'));
  } finally { img.close?.(); }
}

function normalizeCornersForImage(corners, gray) {
  if (!corners || !gray) return null;
  return {
    x0: Math.max(0, Math.min(1, corners.x0 / gray.width)),
    y0: Math.max(0, Math.min(1, corners.y0 / gray.height)),
    x1: Math.max(0, Math.min(1, corners.x1 / gray.width)),
    y1: Math.max(0, Math.min(1, corners.y1 / gray.height)),
  };
}

function boxToNormalizedQuad(box) {
  if (!box) return null;
  return [
    { x: box.x0, y: box.y0 },
    { x: box.x1, y: box.y0 },
    { x: box.x1, y: box.y1 },
    { x: box.x0, y: box.y1 },
  ];
}

function normalizeQuadForImage(quadPx, gray) {
  if (!quadPx || !gray) return null;
  return quadPx.map(p => ({
    x: Math.max(0, Math.min(1, p.x / gray.width)),
    y: Math.max(0, Math.min(1, p.y / gray.height)),
  }));
}

async function runOnWarpedBoard(runtime, warpedGray) {
  let best = await runOnGray(runtime, warpedGray, { cropped: true });
  if (!best?.reliable) {
    const flat = flattenIllumination(denoiseMoire(warpedGray));
    const flatCand = await runOnGray(runtime, flat, { cropped: true });
    if (candidateScore(flatCand) > candidateScore(best)) best = flatCand;
  }
  if (!best?.reliable) {
    const norm = normalizeContrast(warpedGray);
    const normCand = await runOnGray(runtime, norm, { cropped: true });
    if (candidateScore(normCand) > candidateScore(best)) best = normCand;
  }
  return best;
}

async function encodeImageForCloudVision(source, quad = null) {
  if (typeof document === 'undefined' || typeof fetch !== 'function') return null;
  let img = source;
  let shouldClose = false;
  if (source instanceof File || source instanceof Blob) {
    if (typeof createImageBitmap === 'function') {
      img = await createImageBitmap(source);
      shouldClose = true;
    } else {
      return null;
    }
  }
  try {
    let canvas;
    if (quad) {
      canvas = warpQuadToCanvas(img, quad, 896);
    }
    if (!canvas) {
      const srcW = 'naturalWidth' in img ? img.naturalWidth : img.width;
      const srcH = 'naturalHeight' in img ? img.naturalHeight : img.height;
      if (!srcW || !srcH) return null;
      const scale = Math.min(1, 1024 / Math.max(srcW, srcH));
      const dw = Math.max(1, Math.round(srcW * scale));
      const dh = Math.max(1, Math.round(srcH * scale));
      canvas = document.createElement('canvas');
      canvas.width = dw;
      canvas.height = dh;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, dw, dh);
    }
    const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx === -1) return null;
    return {
      imageBase64: dataUrl.slice(commaIdx + 1),
      mimeType: 'image/jpeg',
    };
  } finally {
    if (shouldClose) img?.close?.();
  }
}

export async function recognizeWithCloudVision(source, { quad = null, cameraPhoto = true } = {}) {
  try {
    const encoded = await encodeImageForCloudVision(source, quad);
    if (!encoded) return null;

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 30_000) : null;
    let res;
    try {
      res = await fetch(CLOUD_VISION_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageBase64: encoded.imageBase64,
          mimeType: encoded.mimeType,
          cameraPhoto: Boolean(cameraPhoto),
        }),
        signal: controller?.signal,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!res || !res.ok) return null;
    const data = await res.json();
    if (!data?.ok || !data?.placement) return null;

    const cleaned = cleanPlacement(data.placement);
    const validation = validatePlacement(cleaned);
    const conf = Number(data.confidence) || (validation.ok ? 0.88 : 0.55);
    return {
      placement: cleaned,
      orientation: data.orientation === 'black' ? 'black' : 'white',
      valid: validation.ok,
      reliable: Boolean(validation.ok && conf >= 0.7),
      reason: validation.ok ? '' : (validation.reason || data.reason || ''),
      meanConfidence: conf,
      minConfidence: conf,
      detectedBox: null,
      detectedQuad: quad ? normalizeQuadOrder(quad) : null,
      rotationApplied: 0,
      method: 'gemini-vision',
      modelUsed: data.modelUsed || 'gemini-vision',
    };
  } catch (err) {
    console.debug('Cloud camera vision unavailable, falling back to local ONNX:', err);
    return null;
  }
}

export async function recognizeScreenshot(source, { cropped = false, cameraPhoto = false, quad = null, preferAiVision = false } = {}) {
  // For camera photos or explicit AI Vision scans, try Multimodal Gemini Vision first
  // because 2D sprite ONNX models cannot read 3D physical boards or angled phone photos reliably.
  let cloudResult = null;
  if (cameraPhoto || preferAiVision) {
    cloudResult = await recognizeWithCloudVision(source, { quad, cameraPhoto: true });
    if (cloudResult?.valid) {
      return cloudResult;
    }
  }

  let grayscaleCandidate = null;
  if (!quad) {
    try {
      const local = await recognizeGrayscaleBoard(source);
      if (local && validatePlacement(local.placement).ok) {
        const oriented = resolveBoardOrientation(local.placement);
        grayscaleCandidate = { ...local, placement: oriented.placement, orientation: oriented.orientation };
        if (local.reliable) return grayscaleCandidate;
      }
    } catch (error) { console.debug('Grayscale scanner not available:', error); }
  }

  const runtime = await getRuntime();
  const img = source instanceof File || source instanceof Blob ? await createImageBitmap(source) : source;
  try {
    const gray0 = bitmapToGray(img, 0);

    // Explicit 4-corner perspective warp requested by user (for angled camera photos)
    if (quad) {
      const ordered = normalizeQuadOrder(quad);
      if (ordered) {
        const quadPx = ordered.map(p => ({ x: p.x * gray0.width, y: p.y * gray0.height }));
        const warped = warpQuadGray(gray0, quadPx, 768);
        if (warped) {
          const bestWarped = await runOnWarpedBoard(runtime, warped);
          if (bestWarped && bestWarped.placement) {
            return {
              placement: bestWarped.placement,
              reliable: bestWarped.reliable,
              reason: bestWarped.reason || (!bestWarped.reliable ? 'بعض القطع غير مؤكدة — عدّل الزوايا الأربع بدقة أو صحّح المربعات يدوياً.' : ''),
              meanConfidence: bestWarped.meanConfidence,
              minConfidence: bestWarped.minConfidence,
              orientation: bestWarped.orientation,
              detectedBox: null,
              detectedQuad: ordered,
              rotationApplied: 0,
              method: 'onnx-perspective-warp',
            };
          }
        }
      }
    }

    let best = await runOnGray(runtime, gray0, { cropped });
    let bestGray = gray0;
    let bestRotation = 0;
    let bestQuadNorm = null;

    // Pass 2: Contrast-normalized grayscale (rescues dim photos & low-contrast themes)
    if (!best?.reliable) {
      const normGray = normalizeContrast(gray0);
      const normCand = await runOnGray(runtime, normGray, { cropped });
      if (candidateScore(normCand) > candidateScore(best)) {
        best = normCand;
        bestGray = normGray;
      }
    }

    // Pass 3: Camera illumination flattening + anti-moire smoothing (rescues phone photos of screens & physical boards)
    if (!best?.reliable) {
      const cameraGray = flattenIllumination(denoiseMoire(gray0));
      const camCand = await runOnGray(runtime, cameraGray, { cropped });
      if (candidateScore(camCand) > candidateScore(best)) {
        best = camCand;
        bestGray = cameraGray;
      }
    }

    // Pass 4: Automatic perspective quad detection & unwarping for angled camera photos
    if (!cropped && (!best?.valid || (cameraPhoto && !best.reliable))) {
      const quadPx = detectBoardQuad(flattenIllumination(denoiseMoire(gray0)));
      if (quadPx) {
        const warped = warpQuadGray(gray0, quadPx, 768);
        if (warped) {
          const quadCand = await runOnWarpedBoard(runtime, warped);
          if (candidateScore(quadCand) > candidateScore(best) + 0.15) {
            best = quadCand;
            bestGray = gray0;
            bestQuadNorm = normalizeQuadForImage(quadPx, gray0);
          }
        }
      }
    }

    // Pass 5: Small-angle camera tilt deskew (-5°, -2.5°, +2.5°, +5°)
    if (!cropped && (!best?.valid || (cameraPhoto && best.meanConfidence < 0.84))) {
      for (const deg of [-3, 3, -6, 6]) {
        const tiltedGray = flattenIllumination(denoiseMoire(bitmapToGray(img, deg)));
        const tiltCand = await runOnGray(runtime, tiltedGray, { cropped: false });
        if (candidateScore(tiltCand) > candidateScore(best) + 0.25) {
          best = tiltCand;
          bestGray = tiltedGray;
          bestRotation = deg;
          bestQuadNorm = null;
          if (best.reliable) break;
        }
      }
    }

    // Pass 6: Full rotation rescue (180° upside-down photo, then 90°/270° sideways camera shots)
    if (!best?.valid || best.meanConfidence < 0.82) {
      for (const deg of [180, 90, 270]) {
        const rotGray = cameraPhoto
          ? flattenIllumination(denoiseMoire(bitmapToGray(img, deg)))
          : bitmapToGray(img, deg);
        const rotCand = await runOnGray(runtime, rotGray, { cropped });
        if (candidateScore(rotCand) > candidateScore(best) + 0.35) {
          best = rotCand;
          bestGray = rotGray;
          bestRotation = deg;
          bestQuadNorm = null;
          if (best.reliable) break;
        }
      }
    }

    if (!best || !best.placement) {
      if (!cloudResult && !cameraPhoto && !preferAiVision) {
        cloudResult = await recognizeWithCloudVision(source, { quad, cameraPhoto: true });
        if (cloudResult?.placement) return cloudResult;
      }
      if (cloudResult?.placement) return cloudResult;
      return grayscaleCandidate ? {
        ...grayscaleCandidate,
        reliable: false,
        reason: 'القطع الظاهرة ليست مؤكدة. راجع الرقعة يدوياً أو حدّد زوايا الرقعة الأربع.',
      } : {
        placement: null,
        reliable: false,
        detectedQuad: bestQuadNorm,
        reason: 'لم يُكتشف إطار رقعة 8×8 تلقائياً — اضبط النقاط الأربع على زوايا الرقعة ثم اضغط «✨ تصحيح المنظور والقراءة».',
      };
    }

    // If local ONNX was NOT reliable on a gallery/uploaded photo (e.g., phone camera photo chosen from gallery),
    // automatically rescue with Gemini Multimodal Vision!
    if (!best.reliable && !cloudResult && !cameraPhoto && !preferAiVision) {
      cloudResult = await recognizeWithCloudVision(source, { quad: bestQuadNorm || quad, cameraPhoto: true });
      if (cloudResult?.valid && (!best.valid || cloudResult.meanConfidence >= best.meanConfidence)) {
        return cloudResult;
      }
    }
    if (cloudResult?.valid && !best.valid) {
      return cloudResult;
    }

    // Check grayscale template recognizer on the detected board crop (for Chess.com neutral gray boards)
    let croppedCandidate = null;
    if (bestRotation === 0 && !bestQuadNorm && best.corners) {
      try {
        const croppedBlob = await cropModelBoard(source, best.corners);
        if (croppedBlob) {
          const local = await recognizeGrayscaleBoard(croppedBlob);
          if (local && validatePlacement(local.placement).ok) {
            const oriented = resolveBoardOrientation(local.placement);
            croppedCandidate = { ...local, placement: oriented.placement, orientation: oriented.orientation };
            if (local.reliable) {
              const detectedBox = normalizeCornersForImage(best.corners, bestGray);
              return {
                ...croppedCandidate,
                detectedBox,
                detectedQuad: boxToNormalizedQuad(detectedBox),
              };
            }
          }
        }
      } catch (error) { console.debug('Model crop scanner not available:', error); }
    }

    const detectedBox = (bestRotation === 0 && !bestQuadNorm)
      ? normalizeCornersForImage(best.corners, bestGray)
      : null;
    const detectedQuad = bestQuadNorm || boxToNormalizedQuad(detectedBox);
    const scanned = {
      placement: best.placement,
      reliable: best.reliable,
      reason: best.reason || (!best.reliable ? 'بعض القطع غير مؤكدة — حرّك الزوايا الأربع حول الرقعة أو عدّل المربعات يدوياً.' : ''),
      meanConfidence: best.meanConfidence,
      minConfidence: best.minConfidence,
      orientation: best.orientation,
      detectedBox,
      detectedQuad,
      rotationApplied: bestRotation,
      method: bestQuadNorm ? 'onnx-perspective-auto' : 'onnx-vision',
    };

    const competing = croppedCandidate || grayscaleCandidate;
    if (competing && competing.placement !== scanned.placement && !scanned.reliable) {
      return {
        ...((competing.meanError < 34) ? competing : scanned),
        detectedBox,
        detectedQuad,
        reliable: false,
        reason: 'التعرّف البصري أعطى نتائج متعارضة. راجع القطع أو اضبط الزوايا الأربع قبل التقييم.',
      };
    }

    return scanned;
  } finally {
    img.close?.();
  }
}
