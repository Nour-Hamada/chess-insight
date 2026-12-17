// Browser-side camera photo processing for Chess Insight (VISION 4.0):
// - Exact 3x3 projective homography & bilinear unwarping (4-corner perspective correction)
// - Fast separable illumination flattening (removes glare, shadows, and vignetting)
// - Gentle anti-moire Gaussian smoothing (eliminates LCD pixel grid artifacts)
// - Lightweight quadrilateral board edge finder for tilted camera photos

/**
 * Order 4 arbitrary 2D points into canonical [TL, TR, BR, BL] clockwise order.
 * @param {Array<{x:number,y:number}>} pts
 */
export function normalizeQuadOrder(pts) {
  if (!Array.isArray(pts) || pts.length !== 4) return null;
  const copy = pts.map(p => ({ x: Number(p.x), y: Number(p.y) }));
  if (copy.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return null;

  // Sort by y ascending; top two become TL/TR, bottom two become BL/BR
  const byY = [...copy].sort((a, b) => a.y - b.y);
  const top = byY.slice(0, 2).sort((a, b) => a.x - b.x);
  const bottom = byY.slice(2, 4).sort((a, b) => a.x - b.x);
  return [top[0], top[1], bottom[1], bottom[0]];
}

/**
 * Verify that 4 ordered points [TL, TR, BR, BL] form a valid convex quad with meaningful area.
 */
export function isValidQuad(quad, minArea = 0.01) {
  if (!Array.isArray(quad) || quad.length !== 4) return false;
  let area2 = 0;
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];
    area2 += a.x * b.y - b.x * a.y;
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-7) return false;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (sign !== s) return false;
  }
  return Math.abs(area2) * 0.5 >= minArea;
}

/**
 * Solve an 8x8 linear system A*x = b via Gaussian elimination with partial pivoting.
 */
function solve8x8(A, b) {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const val = Math.abs(M[r][col]);
      if (val > maxAbs) {
        maxAbs = val;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }
    const pivot = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= pivot;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (factor === 0) continue;
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }
  return M.map(row => row[n]);
}

/**
 * Compute 3x3 projective homography H mapping `fromPts[i] -> toPts[i]` (4 point correspondences).
 * Returns flat 9-element array [h0..h7, 1] or null if degenerate.
 */
export function computeHomography(fromPts, toPts) {
  if (!fromPts || !toPts || fromPts.length !== 4 || toPts.length !== 4) return null;
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const { x: u, y: v } = fromPts[i];
    const { x, y } = toPts[i];
    A.push([u, v, 1, 0, 0, 0, -x * u, -x * v]);
    b.push(x);
    A.push([0, 0, 0, u, v, 1, -y * u, -y * v]);
    b.push(y);
  }
  const h = solve8x8(A, b);
  if (!h) return null;
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

/**
 * Apply 3x3 homography H to point (u, v).
 */
export function applyHomography(H, u, v) {
  const w = H[6] * u + H[7] * v + H[8];
  if (Math.abs(w) < 1e-9) return { x: 0, y: 0 };
  return {
    x: (H[0] * u + H[1] * v + H[2]) / w,
    y: (H[3] * u + H[4] * v + H[5]) / w,
  };
}

/**
 * Bilinearly warp a 4-corner quad from a Float32Array grayscale image into a flat `outSize x outSize` square.
 * @param {{ data: Float32Array, width: number, height: number, scale?: number }} gray
 * @param {Array<{x:number,y:number}>} cornersPx - 4 corners in pixel coordinates [TL, TR, BR, BL]
 * @param {number} outSize
 */
export function warpQuadGray(gray, cornersPx, outSize = 768) {
  const ordered = normalizeQuadOrder(cornersPx);
  if (!ordered || !isValidQuad(ordered, 100)) return null;

  const dstSquare = [
    { x: 0, y: 0 },
    { x: outSize - 1, y: 0 },
    { x: outSize - 1, y: outSize - 1 },
    { x: 0, y: outSize - 1 },
  ];
  // Inverse homography: flat output square -> source camera image
  const H = computeHomography(dstSquare, ordered);
  if (!H) return null;

  const { data, width, height } = gray;
  const maxX = width - 1;
  const maxY = height - 1;
  const out = new Float32Array(outSize * outSize);

  for (let v = 0; v < outSize; v++) {
    const rowOff = v * outSize;
    const h0v = H[1] * v + H[2];
    const h3v = H[4] * v + H[5];
    const h6v = H[7] * v + H[8];
    for (let u = 0; u < outSize; u++) {
      const denom = H[6] * u + h6v;
      const sx = (H[0] * u + h0v) / denom;
      const sy = (H[3] * u + h3v) / denom;
      if (sx < 0 || sy < 0 || sx >= maxX || sy >= maxY) {
        const cx = Math.max(0, Math.min(maxX, Math.round(sx)));
        const cy = Math.max(0, Math.min(maxY, Math.round(sy)));
        out[rowOff + u] = data[cy * width + cx];
        continue;
      }
      const x0 = sx | 0;
      const y0 = sy | 0;
      const fx = sx - x0;
      const fy = sy - y0;
      const i00 = y0 * width + x0;
      const top = data[i00] + (data[i00 + 1] - data[i00]) * fx;
      const bot = data[i00 + width] + (data[i00 + width + 1] - data[i00 + width]) * fx;
      out[rowOff + u] = top + (bot - top) * fy;
    }
  }
  return { data: out, width: outSize, height: outSize, scale: 1 };
}

/**
 * Warp a 4-corner normalized quad (0..1) from an HTMLImageElement / ImageBitmap to a flat RGBA canvas.
 * @param {HTMLImageElement|ImageBitmap|HTMLCanvasElement} img
 * @param {Array<{x:number,y:number}>} cornersNorm - 4 normalized corners in [0..1]
 * @param {number} outSize
 */
export function warpQuadToCanvas(img, cornersNorm, outSize = 768) {
  const srcW = 'naturalWidth' in img ? img.naturalWidth : img.width;
  const srcH = 'naturalHeight' in img ? img.naturalHeight : img.height;
  if (!srcW || !srcH) return null;

  const orderedNorm = normalizeQuadOrder(cornersNorm);
  if (!orderedNorm || !isValidQuad(orderedNorm, 0.005)) return null;

  // Downscale very large 12MP+ phone photos to <=1800px before sampling to keep unwarping snappy
  const scale = Math.min(1, 1800 / Math.max(srcW, srcH));
  const dw = Math.max(1, Math.round(srcW * scale));
  const dh = Math.max(1, Math.round(srcH * scale));

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = dw;
  srcCanvas.height = dh;
  const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
  if (!srcCtx) return null;
  srcCtx.drawImage(img, 0, 0, dw, dh);
  const srcData = srcCtx.getImageData(0, 0, dw, dh).data;

  const cornersPx = orderedNorm.map(p => ({ x: p.x * (dw - 1), y: p.y * (dh - 1) }));
  const dstSquare = [
    { x: 0, y: 0 },
    { x: outSize - 1, y: 0 },
    { x: outSize - 1, y: outSize - 1 },
    { x: 0, y: outSize - 1 },
  ];
  const H = computeHomography(dstSquare, cornersPx);
  if (!H) return null;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outSize;
  outCanvas.height = outSize;
  const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
  if (!outCtx) return null;
  const outImage = outCtx.createImageData(outSize, outSize);
  const outData = outImage.data;

  const maxX = dw - 1;
  const maxY = dh - 1;

  for (let v = 0; v < outSize; v++) {
    const h0v = H[1] * v + H[2];
    const h3v = H[4] * v + H[5];
    const h6v = H[7] * v + H[8];
    const rowBase = v * outSize * 4;
    for (let u = 0; u < outSize; u++) {
      const denom = H[6] * u + h6v;
      const sx = Math.max(0, Math.min(maxX - 1e-4, (H[0] * u + h0v) / denom));
      const sy = Math.max(0, Math.min(maxY - 1e-4, (H[3] * u + h3v) / denom));
      const x0 = sx | 0;
      const y0 = sy | 0;
      const fx = sx - x0;
      const fy = sy - y0;
      const i00 = (y0 * dw + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + dw * 4;
      const i11 = i01 + 4;
      const o = rowBase + u * 4;
      for (let ch = 0; ch < 3; ch++) {
        const top = srcData[i00 + ch] + (srcData[i10 + ch] - srcData[i00 + ch]) * fx;
        const bot = srcData[i01 + ch] + (srcData[i11 + ch] - srcData[i01 + ch]) * fx;
        outData[o + ch] = top + (bot - top) * fy;
      }
      outData[o + 3] = 255;
    }
  }

  outCtx.putImageData(outImage, 0, 0);
  return outCanvas;
}

/**
 * Light 3x3 Gaussian blur ([1 2 1; 2 4 2; 1 2 1] / 16) to suppress LCD moire and phone sensor noise
 * while preserving chess piece silhouettes.
 */
export function denoiseMoire(gray) {
  const { data, width, height } = gray;
  const out = new Float32Array(data.length);
  for (let y = 0; y < height; y++) {
    const ym = y > 0 ? y - 1 : 0;
    const yp = y + 1 < height ? y + 1 : height - 1;
    const rM = ym * width;
    const r0 = y * width;
    const rP = yp * width;
    for (let x = 0; x < width; x++) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x + 1 < width ? x + 1 : width - 1;
      out[r0 + x] = (
        data[rM + xm] + 2 * data[rM + x] + data[rM + xp] +
        2 * data[r0 + xm] + 4 * data[r0 + x] + 2 * data[r0 + xp] +
        data[rP + xm] + 2 * data[rP + x] + data[rP + xp]
      ) * 0.0625;
    }
  }
  return { data: out, width, height, scale: gray.scale };
}

/**
 * Fast O(N) separable box blur using sliding prefix sums.
 */
function boxBlur(data, width, height, radius) {
  const r = Math.max(1, Math.min(radius, Math.floor(Math.min(width, height) / 4)));
  const temp = new Float32Array(width * height);
  const out = new Float32Array(width * height);

  // Horizontal pass
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let k = -r; k <= r; k++) {
      const x = Math.max(0, Math.min(width - 1, k));
      sum += data[row + x];
    }
    const denom = 2 * r + 1;
    for (let x = 0; x < width; x++) {
      temp[row + x] = sum / denom;
      const xRemove = Math.max(0, x - r);
      const xAdd = Math.min(width - 1, x + r + 1);
      sum += data[row + xAdd] - data[row + xRemove];
    }
  }

  // Vertical pass
  const denom = 2 * r + 1;
  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let k = -r; k <= r; k++) {
      const y = Math.max(0, Math.min(height - 1, k));
      sum += temp[y * width + x];
    }
    for (let y = 0; y < height; y++) {
      out[y * width + x] = sum / denom;
      const yRemove = Math.max(0, y - r);
      const yAdd = Math.min(height - 1, y + r + 1);
      sum += temp[yAdd * width + x] - temp[yRemove * width + x];
    }
  }
  return out;
}

/**
 * Normalize uneven camera lighting (glare, desk lamps, hand shadows, vignetting) by dividing
 * by a wide-radius local illumination estimate, then stretching 2%..98% quantiles into 0..255.
 */
export function flattenIllumination(gray, blurRadius) {
  const { data, width, height } = gray;
  const radius = blurRadius ?? Math.max(12, Math.round(Math.min(width, height) * 0.08));
  const bg = boxBlur(data, width, height, radius);

  const ratio = new Float32Array(data.length);
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < data.length; i++) {
    const v = (data[i] + 12) / Math.max(28, bg[i] + 12);
    ratio[i] = v;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }

  const range = Math.max(1e-4, maxV - minV);
  const hist = new Uint32Array(256);
  const quantized = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const bin = Math.max(0, Math.min(255, Math.round(((ratio[i] - minV) * 255) / range)));
    quantized[i] = bin;
    hist[bin]++;
  }

  const total = data.length;
  let acc = 0, lo = 0, hi = 255;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= total * 0.02) { lo = i; break; }
  }
  acc = 0;
  for (let i = 255; i >= 0; i--) {
    acc += hist[i];
    if (acc >= total * 0.02) { hi = i; break; }
  }
  const span = Math.max(1, hi - lo);
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) {
    out[i] = Math.max(0, Math.min(255, ((quantized[i] - lo) * 255) / span));
  }
  return { data: out, width, height, scale: gray.scale };
}

/**
 * Estimate a tight board bounding quad for camera photos using Sobel edge energy and
 * row/column checkerboard alternation peaks. Returns 4 pixel corners [TL, TR, BR, BL] or null.
 */
export function detectBoardQuad(gray) {
  const { data, width, height } = gray;
  if (width < 120 || height < 120) return null;

  // Work at ~320px for fast gradient scanning
  const step = Math.max(1, Math.floor(Math.max(width, height) / 320));
  const sw = Math.floor(width / step);
  const sh = Math.floor(height / step);
  if (sw < 48 || sh < 48) return null;

  const gx = new Float32Array(sw * sh);
  const gy = new Float32Array(sw * sh);
  for (let y = 1; y < sh - 1; y++) {
    for (let x = 1; x < sw - 1; x++) {
      const px = x * step;
      const py = y * step;
      const l = data[py * width + Math.max(0, px - step)];
      const r = data[py * width + Math.min(width - 1, px + step)];
      const t = data[Math.max(0, py - step) * width + px];
      const b = data[Math.min(height - 1, py + step) * width + px];
      gx[y * sw + x] = Math.abs(r - l);
      gy[y * sw + x] = Math.abs(b - t);
    }
  }

  // Row and column strong-edge profiles
  const rowEnergy = new Float32Array(sh);
  const colEnergy = new Float32Array(sw);
  for (let y = 2; y < sh - 2; y++) {
    let s = 0;
    for (let x = 2; x < sw - 2; x++) {
      const idx = y * sw + x;
      const mag = gx[idx] + gy[idx];
      s += mag;
      colEnergy[x] += mag;
    }
    rowEnergy[y] = s / sw;
  }
  for (let x = 0; x < sw; x++) colEnergy[x] /= sh;

  const findSpan = (arr) => {
    let maxVal = 0;
    for (let i = 2; i < arr.length - 2; i++) if (arr[i] > maxVal) maxVal = arr[i];
    if (maxVal < 8) return null;
    const thresh = maxVal * 0.34;
    let first = -1, last = -1;
    for (let i = 2; i < arr.length - 2; i++) {
      if (arr[i] >= thresh) {
        if (first === -1) first = i;
        last = i;
      }
    }
    if (first === -1 || last - first < arr.length * 0.28) return null;
    return [first, last];
  };

  const ySpan = findSpan(rowEnergy);
  const xSpan = findSpan(colEnergy);
  if (!ySpan || !xSpan) return null;

  const [y0s, y1s] = ySpan;
  const [x0s, x1s] = xSpan;

  // Measure trapezoid slant along top vs bottom horizontal slices for perspective cameras
  const refineEdgeX = (yRow, fromLeft) => {
    const yStart = Math.max(2, yRow - 3);
    const yEnd = Math.min(sh - 3, yRow + 3);
    let bestX = fromLeft ? x0s : x1s;
    let bestScore = -1;
    const minX = fromLeft ? Math.max(2, x0s - Math.round(sw * 0.08)) : Math.max(2, x1s - Math.round(sw * 0.14));
    const maxX = fromLeft ? Math.min(sw - 3, x0s + Math.round(sw * 0.14)) : Math.min(sw - 3, x1s + Math.round(sw * 0.08));
    for (let x = minX; x <= maxX; x++) {
      let e = 0;
      for (let y = yStart; y <= yEnd; y++) e += gx[y * sw + x];
      if (e > bestScore) { bestScore = e; bestX = x; }
    }
    return bestX;
  };

  const tlX = refineEdgeX(y0s + Math.round((y1s - y0s) * 0.1), true);
  const trX = refineEdgeX(y0s + Math.round((y1s - y0s) * 0.1), false);
  const blX = refineEdgeX(y1s - Math.round((y1s - y0s) * 0.1), true);
  const brX = refineEdgeX(y1s - Math.round((y1s - y0s) * 0.1), false);

  const quad = normalizeQuadOrder([
    { x: tlX * step, y: y0s * step },
    { x: trX * step, y: y0s * step },
    { x: brX * step, y: y1s * step },
    { x: blX * step, y: y1s * step },
  ]);

  if (!quad || !isValidQuad(quad, width * height * 0.08)) return null;
  return quad;
}
