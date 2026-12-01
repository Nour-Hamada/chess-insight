import { Chess } from 'chess.js';
import { getPieceSvg } from './pieces.js';
import { recognizeScreenshot, validatePlacement } from './screenshot-recognition.js';

export function initScreenshotFeature({ onApplyFen, onStatus, onOpenInEditor }) {
  const modal = document.getElementById('screenshot-modal');
  const openBtn = document.getElementById('open-screenshot-btn');
  const closeBtn = document.getElementById('close-screenshot-btn');
  const fileInput = document.getElementById('screenshot-file-input');
  const dropzone = document.getElementById('screenshot-dropzone');
  const previewArea = document.getElementById('screenshot-preview-area');
  const imgElement = document.getElementById('screenshot-img-preview');
  const scanStatus = document.getElementById('screenshot-scan-status');
  const miniBoard = document.getElementById('screenshot-mini-board');
  const fenInput = document.getElementById('screenshot-fen-input');
  const turnWhiteBtn = document.getElementById('turn-white-btn');
  const turnBlackBtn = document.getElementById('turn-black-btn');
  const turnWrap = document.querySelector('.turn-select-wrap');
  const turnHint = document.getElementById('turn-hint');
  const evaluateBtn = document.getElementById('screenshot-evaluate-btn');
  const resetBtn = document.getElementById('screenshot-reset-btn');
  const cropOverlay = document.getElementById('screenshot-crop-overlay');
  const detectedBoxEl = document.getElementById('screenshot-detected-box');
  const orientationBadge = document.getElementById('screenshot-orientation-badge');
  const rescanOriginalBtn = document.getElementById('screenshot-rescan-original');

  // Transformation & quick edit controls
  const btnRotate180 = document.getElementById('btn-rotate-180');
  const btnSwapColors = document.getElementById('btn-swap-colors');
  const btnOpenInEditor = document.getElementById('btn-open-in-editor');
  const brushWhiteRow = document.getElementById('screenshot-brush-white');
  const brushBlackRow = document.getElementById('screenshot-brush-black');

  if (!modal) return;

  // 8x8 piece grid: null or { color: 'w'|'b', type: 'p'|'n'|'b'|'r'|'q'|'k' }
  let currentGrid = createInitialGrid();
  let activeTurn = null; // Chosen explicitly by the user; never assumed.
  let boardPerspective = 'w'; // 'w' = White at bottom attacking UP; 'b' = Black at bottom attacking UP.
  let currentImageBlob = null;
  let currentImageUrl = null;
  let isScanning = false;
  let scanGeneration = 0;
  let cropStart = null;
  let activeBrush = null; // null (move mode), 'erase', or { color, type }
  let selectedMiniCell = null; // { r, c } for move mode

  const blankGrid = () => Array.from({ length: 8 }, () => Array(8).fill(null));
  

  function createInitialGrid() {
    // Default starting board position as a reliable starting point
    const start = [
      ['r','n','b','q','k','b','n','r'],
      ['p','p','p','p','p','p','p','p'],
      [null,null,null,null,null,null,null,null],
      [null,null,null,null,null,null,null,null],
      [null,null,null,null,null,null,null,null],
      [null,null,null,null,null,null,null,null],
      ['P','P','P','P','P','P','P','P'],
      ['R','N','B','Q','K','B','N','R']
    ];
    return start.map(row => row.map(p => {
      if (!p) return null;
      return { color: p === p.toUpperCase() ? 'w' : 'b', type: p.toLowerCase() };
    }));
  }

  function openModal() {
    try {
      if (!modal.open) modal.showModal();
    } catch {
      modal.setAttribute('open', '');
    }
  }

  function closeModal() {
    try {
      if (modal.open) modal.close();
    } catch {
      modal.removeAttribute('open');
    }
  }

  function syncOrientationBadge() {
    if (!orientationBadge) return;
    orientationBadge.textContent = boardPerspective === 'b'
      ? '⬆️ الهجوم للأعلى: الأسود بالأسفل'
      : '⬆️ الهجوم للأعلى: الأبيض بالأسفل';
  }

  function showDetectedBox(box) {
    if (!detectedBoxEl) return;
    if (!box) {
      detectedBoxEl.hidden = true;
      return;
    }
    const apply = () => {
      const rect = imgElement.getBoundingClientRect();
      const stage = imgElement.parentElement?.getBoundingClientRect();
      if (!rect.width || !rect.height || !stage) return;
      detectedBoxEl.hidden = false;
      Object.assign(detectedBoxEl.style, {
        left: `${rect.left - stage.left + box.x0 * rect.width}px`,
        top: `${rect.top - stage.top + box.y0 * rect.height}px`,
        width: `${(box.x1 - box.x0) * rect.width}px`,
        height: `${(box.y1 - box.y0) * rect.height}px`,
      });
    };
    if (imgElement.complete && imgElement.naturalWidth) apply();
    else imgElement.addEventListener('load', apply, { once: true });
  }

  function resetView() {
    scanGeneration++; // Invalidates a previous asynchronous recognition attempt.
    currentGrid = createInitialGrid();
    clearTurnChoice();
    boardPerspective = 'w';
    syncOrientationBadge();
    currentImageBlob = null;
    currentImageUrl = null;
    isScanning = false;
    activeBrush = null;
    selectedMiniCell = null;
    syncBrushUi();
    if (cropOverlay) cropOverlay.hidden = true;
    if (detectedBoxEl) detectedBoxEl.hidden = true;
    dropzone.hidden = false;
    previewArea.hidden = true;
    if (resetBtn) resetBtn.hidden = true;
    imgElement.src = '';
    fenInput.value = '';
    scanStatus.textContent = '';
    scanStatus.className = 'screenshot-status';
    renderMiniBoardFromGrid();
    updateFenFromGrid();
  }

  openBtn?.addEventListener('click', () => {
    openModal();
  });

  closeBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeModal();
  });
  resetBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    resetView();
  });

  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      const rect = modal.querySelector('.screenshot-modal-content')?.getBoundingClientRect();
      if (rect) {
        const clickedInside = (
          e.clientX >= rect.left &&
          e.clientX <= rect.right &&
          e.clientY >= rect.top &&
          e.clientY <= rect.bottom
        );
        if (!clickedInside) {
          closeModal();
        }
      }
    }
  });

  // Global Paste Handler (Ctrl + V)
  window.addEventListener('paste', (e) => {
    const target = e.target;
    if (target && target.tagName === 'INPUT' && target !== fenInput && target.type === 'text') {
      return;
    }

    const items = e.clipboardData?.items;
    if (!items) return;

    for (let i = 0; i < items.length; i++) {
      if (items[i].type && items[i].type.startsWith('image/')) {
        const file = items[i].getAsFile();
        if (file) {
          e.preventDefault();
          e.stopPropagation();
          openModal();
          handleImageInput(file);
          return;
        }
      }
    }
  });

  // Drag & drop
  ['dragenter', 'dragover'].forEach(name => {
    dropzone.addEventListener(name, (e) => {
      e.preventDefault();
      dropzone.classList.add('drag-active');
    });
  });

  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag-active'));

  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-active');
    const files = e.dataTransfer?.files;
    if (files && files.length > 0 && files[0].type.startsWith('image/')) {
      handleImageInput(files[0]);
    }
  });

  const cameraInput = document.getElementById('screenshot-camera-input');
  const btnCameraCapture = document.getElementById('btn-camera-capture');
  const btnGalleryPick = document.getElementById('btn-gallery-pick');

  if (btnCameraCapture && cameraInput) {
    btnCameraCapture.addEventListener('click', (e) => {
      e.stopPropagation();
      cameraInput.click();
    });
  }

  if (btnGalleryPick && fileInput) {
    btnGalleryPick.addEventListener('click', (e) => {
      e.stopPropagation();
      fileInput.click();
    });
  }

  dropzone.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    fileInput.click();
  });

  cameraInput?.addEventListener('change', () => {
    if (cameraInput.files && cameraInput.files.length > 0) {
      if (!modal.open) modal.showModal();
      handleImageInput(cameraInput.files[0]);
      cameraInput.value = '';
    }
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files.length > 0) {
      if (!modal.open) modal.showModal();
      handleImageInput(fileInput.files[0]);
      fileInput.value = '';
    }
  });

  // Drag over the original image to crop a square board, then retry recognition.
  function cropRectFromPointer(e) {
    const r = imgElement.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
      y: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)),
    };
  }

  function drawCropSelection(start, end) {
    const rect = imgElement.getBoundingClientRect();
    const stage = imgElement.parentElement.getBoundingClientRect();
    // A square in real pixels (NOT in 0..1 normalized coordinates).
    const sidePx = Math.min(
      Math.abs(end.x - start.x) * rect.width,
      Math.abs(end.y - start.y) * rect.height,
    );
    const width = sidePx / rect.width;
    const height = sidePx / rect.height;
    const x = end.x < start.x ? start.x - width : start.x;
    const y = end.y < start.y ? start.y - height : start.y;
    if (cropOverlay) {
      cropOverlay.hidden = false;
      Object.assign(cropOverlay.style, {
        left: (rect.left - stage.left + x * rect.width) + 'px',
        top: (rect.top - stage.top + y * rect.height) + 'px',
        width: sidePx + 'px',
        height: sidePx + 'px',
      });
    }
    return { x, y, width, height, sidePx };
  }

  imgElement.addEventListener('pointerdown', e => {
    if (!currentImageBlob || isScanning || e.button !== 0) return;
    cropStart = cropRectFromPointer(e);
    imgElement.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  imgElement.addEventListener('pointermove', e => {
    if (!cropStart) return;
    drawCropSelection(cropStart, cropRectFromPointer(e));
  });
  imgElement.addEventListener('pointercancel', () => {
    cropStart = null;
    if (cropOverlay) cropOverlay.hidden = true;
  });
  imgElement.addEventListener('pointerup', async e => {
    if (!cropStart) return;
    const selection = drawCropSelection(cropStart, cropRectFromPointer(e));
    cropStart = null;
    if (selection.sidePx < 32 || !imgElement.naturalWidth) {
      if (cropOverlay) cropOverlay.hidden = true;
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = 768;
    canvas.height = 768;
    canvas.getContext('2d').drawImage(imgElement,
      selection.x * imgElement.naturalWidth,
      selection.y * imgElement.naturalHeight,
      selection.width * imgElement.naturalWidth,
      selection.height * imgElement.naturalHeight,
      0, 0, 768, 768);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (blob) await scanImage(blob, true);
    if (cropOverlay) cropOverlay.hidden = true;
  });
  rescanOriginalBtn?.addEventListener('click', () => {
    if (currentImageBlob) scanImage(currentImageBlob, false);
  });

  // Turn toggles
  turnWhiteBtn?.addEventListener('click', () => setTurn('w'));
  turnBlackBtn?.addEventListener('click', () => setTurn('b'));

  function setTurn(turn) {
    activeTurn = turn;
    syncTurnUi();
    updateFenFromGrid();
  }

  function clearTurnChoice() {
    activeTurn = null;
    syncTurnUi();
  }

  // The side to move changes the whole evaluation, so it is always the user's explicit choice.
  function syncTurnUi() {
    turnWhiteBtn?.classList.toggle('active', activeTurn === 'w');
    turnBlackBtn?.classList.toggle('active', activeTurn === 'b');
    turnWhiteBtn?.setAttribute('aria-pressed', String(activeTurn === 'w'));
    turnBlackBtn?.setAttribute('aria-pressed', String(activeTurn === 'b'));
    turnWrap?.classList.toggle('needs-choice', !activeTurn);
    if (!turnHint) return;
    if (!activeTurn) {
      turnHint.textContent = '⚠️ اختر من هو صاحب الدور (من سيلعب الآن) قبل التقييم.';
      turnHint.dataset.tone = 'warn';
    } else {
      turnHint.textContent = '';
      turnHint.dataset.tone = '';
    }
  }

  // FEN manual editing
  fenInput?.addEventListener('input', () => {
    const val = fenInput.value.trim();
    if (!val) return;
    try {
      const parts = val.split(/\s+/);
      if (parts[1] === 'b' || parts[1] === 'w') {
        activeTurn = parts[1];
        syncTurnUi();
      }
      if (!validatePlacement(parts[0]).ok) return;
      gridFromPlacement(parts[0]);
      renderMiniBoardFromGrid();
      validateSubmit();
    } catch {}
  });

  // Evaluate Button Action
  evaluateBtn?.addEventListener('click', () => {
    const fen = getNormalizedLegalFen();
    if (!activeTurn) {
      scanStatus.textContent = 'اختر أولاً من هو صاحب الدور (⚪ أبيض أو ⚫ أسود).';
      scanStatus.className = 'screenshot-status error';
      return;
    }
    if (!fen) {
      scanStatus.textContent = 'الوضعية غير مكتملة. تأكد من وجود ملك أبيض وملك أسود على الرقعة.';
      scanStatus.className = 'screenshot-status error';
      return;
    }
    closeModal();
    if (openBtn) {
      openBtn.classList.add('has-screenshot');
    }
    onApplyFen(fen, currentImageBlob, boardPerspective);
  });

  // Build interactive piece brush palette for the mini-board
  function syncBrushUi() {
    document.querySelectorAll('#screenshot-brush-bar .tool-piece').forEach(btn => {
      const erase = btn.dataset.erase === 'true';
      const isActive = erase
        ? activeBrush === 'erase'
        : Boolean(activeBrush && typeof activeBrush === 'object'
          && activeBrush.color === btn.dataset.color && activeBrush.type === btn.dataset.type);
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    });
  }

  function buildBrushBar() {
    if (!brushWhiteRow || !brushBlackRow) return;
    brushWhiteRow.replaceChildren();
    brushBlackRow.replaceChildren();
    const types = ['k', 'q', 'r', 'b', 'n', 'p'];
    const names = { k: 'ملك', q: 'وزير', r: 'رخ', b: 'فيل', n: 'حصان', p: 'بيدق' };
    for (const [color, row, label] of [['w', brushWhiteRow, 'أبيض'], ['b', brushBlackRow, 'أسود']]) {
      for (const type of types) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tool-piece';
        btn.dataset.color = color;
        btn.dataset.type = type;
        btn.title = `${names[type]} ${label}`;
        btn.setAttribute('aria-label', `${names[type]} ${label}`);
        btn.setAttribute('aria-pressed', 'false');
        btn.innerHTML = getPieceSvg(color, type);
        btn.addEventListener('click', () => {
          selectedMiniCell = null;
          activeBrush = (activeBrush && typeof activeBrush === 'object'
            && activeBrush.color === color && activeBrush.type === type) ? null : { color, type };
          syncBrushUi();
          renderMiniBoardFromGrid();
        });
        row.appendChild(btn);
      }
    }
    const eraseBtn = document.createElement('button');
    eraseBtn.type = 'button';
    eraseBtn.className = 'tool-piece tool-erase';
    eraseBtn.dataset.erase = 'true';
    eraseBtn.title = 'ممحاة (حذف قطعة بالنقر)';
    eraseBtn.setAttribute('aria-label', 'ممحاة');
    eraseBtn.setAttribute('aria-pressed', 'false');
    eraseBtn.textContent = '✕';
    eraseBtn.addEventListener('click', () => {
      selectedMiniCell = null;
      activeBrush = activeBrush === 'erase' ? null : 'erase';
      syncBrushUi();
      renderMiniBoardFromGrid();
    });
    brushBlackRow.appendChild(eraseBtn);
  }

  function refreshValidationStatus() {
    if (!scanStatus || isScanning) return;
    const validation = validatePlacement(gridToPlacement());
    if (validation.ok) {
      scanStatus.textContent = activeTurn
        ? '✅ الوضعية جاهزة للتقييم! اضغط «تقييم الوضعية فوراً».'
        : '✅ الوضعية صحيحة! اختر صاحب الدور (أبيض أو أسود) ثم اضغط تقييم.';
      scanStatus.className = 'screenshot-status success';
    } else {
      scanStatus.textContent = `⚠️ ${validation.reason} — عدّل القطع بالنقر على الرقعة المصغّرة أو اضغط «فتح في المحرر».`;
      scanStatus.className = 'screenshot-status warning';
    }
  }

  btnRotate180?.addEventListener('click', () => {
    currentGrid = rotateGrid180(currentGrid);
    boardPerspective = boardPerspective === 'w' ? 'b' : 'w';
    syncOrientationBadge();
    selectedMiniCell = null;
    renderMiniBoardFromGrid();
    updateFenFromGrid();
    refreshValidationStatus();
  });

  btnSwapColors?.addEventListener('click', () => {
    currentGrid = swapGridColors(currentGrid);
    selectedMiniCell = null;
    renderMiniBoardFromGrid();
    updateFenFromGrid();
    refreshValidationStatus();
  });

  btnOpenInEditor?.addEventListener('click', () => {
    const placement = gridToPlacement();
    const turn = activeTurn || 'w';
    closeModal();
    if (typeof onOpenInEditor === 'function') {
      onOpenInEditor(`${placement} ${turn} - - 0 1`, boardPerspective);
    }
  });

  // Grid Transformation Helpers
  function rotateGrid180(grid) {
    let newGrid = Array(8).fill(null).map(() => Array(8).fill(null));
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        newGrid[7 - r][7 - c] = grid[r][c] ? { ...grid[r][c] } : null;
      }
    }
    return newGrid;
  }

  function flipGridV(grid) {
    let newGrid = Array(8).fill(null).map(() => Array(8).fill(null));
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        newGrid[7 - r][c] = grid[r][c] ? { ...grid[r][c] } : null;
      }
    }
    return newGrid;
  }

  function flipGridH(grid) {
    let newGrid = Array(8).fill(null).map(() => Array(8).fill(null));
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        newGrid[r][7 - c] = grid[r][c] ? { ...grid[r][c] } : null;
      }
    }
    return newGrid;
  }

  function swapGridColors(grid) {
    let newGrid = Array(8).fill(null).map(() => Array(8).fill(null));
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (grid[r][c]) {
          newGrid[r][c] = {
            color: grid[r][c].color === 'w' ? 'b' : 'w',
            type: grid[r][c].type
          };
        } else {
          newGrid[r][c] = null;
        }
      }
    }
    return newGrid;
  }

  // Only a trained per-square classifier may label pieces. No invented
  // bishops, no color-threshold-to-piece guesses, and no auto-inserted kings.
  async function handleImageInput(file) {
    if (!file) return;
    currentImageBlob = file;
    currentGrid = blankGrid();
    clearTurnChoice();
    renderMiniBoardFromGrid();
    updateFenFromGrid();
    dropzone.hidden = true;
    previewArea.hidden = false;
    if (resetBtn) resetBtn.hidden = false;
    activeBrush = null;
    selectedMiniCell = null;
    syncBrushUi();

    if (currentImageUrl) URL.revokeObjectURL(currentImageUrl);
    currentImageUrl = URL.createObjectURL(file);
    imgElement.src = currentImageUrl;
    imgElement.draggable = false;
    if (cropOverlay) cropOverlay.hidden = true;
    await scanImage(file, false);
  }

  async function scanImage(file, cropped) {
    const sequence = ++scanGeneration;
    isScanning = true;
    if (cropped && detectedBoxEl) detectedBoxEl.hidden = true;
    validateSubmit();
    scanStatus.textContent = cropped
      ? '⏳ جارٍ تحليل الرقعة المحددة باستخدام نموذج التعرّف البصري…'
      : '⏳ جارٍ اكتشاف حدود الرقعة وقراءة المربعات الـ64…';
    scanStatus.className = 'screenshot-status loading';
    try {
      // A browser-side ONNX neural model detects board bounds and each piece.
      const result = await recognizeScreenshot(file, { cropped });
      if (sequence !== scanGeneration) return;
      if (!cropped) showDetectedBox(result.detectedBox || null);
      if (result.placement) {
        boardPerspective = result.orientation === 'black' ? 'b' : 'w';
        syncOrientationBadge();
        gridFromPlacement(result.placement);
        renderMiniBoardFromGrid();
        updateFenFromGrid();
        const validation = validatePlacement(result.placement);
        if (validation.ok) {
          const orientText = boardPerspective === 'b' ? ' (الأسود بالأسفل ⬆️)' : ' (الأبيض بالأسفل ⬆️)';
          scanStatus.textContent = result.reliable
            ? `✅ تم استخراج الوضعية بنجاح تلقائياً${orientText}! حدد صاحب الدور واضغط تقييم.`
            : `✅ تم استخراج الوضعية${orientText}. راجع القطع سريعاً، حدد صاحب الدور، ثم اضغط تقييم.`;
          scanStatus.className = 'screenshot-status success';
        } else {
          scanStatus.textContent = `⚠️ تم رصد بعض القطع: ${validation.reason} عدّلها بالنقر على الرقعة المصغّرة أو اسحب مربعاً حول الرقعة.`;
          scanStatus.className = 'screenshot-status warning';
        }
      } else {
        currentGrid = blankGrid();
        renderMiniBoardFromGrid();
        updateFenFromGrid();
        scanStatus.textContent = '⚠️ ' + (result.reason || 'تعذر التعرّف بشكل موثوق على الرقعة.') +
          ' اسحب مربعاً دقيقاً حول الرقعة في الصورة لإعادة القراءة، أو اضغط «فتح في المحرر».';
        scanStatus.className = 'screenshot-status warning';
      }
    } catch (error) {
      if (sequence !== scanGeneration) return;
      currentGrid = blankGrid();
      renderMiniBoardFromGrid();
      updateFenFromGrid();
      scanStatus.textContent = '⚠️ تعذر تحليل الصورة: ' + (error.message || 'تأكد من وضوح الصورة وتصوير الرقعة رأسياً.') + ' يمكنك استخدام «تعديل الرقعة» لوضع القطع يدوياً.';
      scanStatus.className = 'screenshot-status warning';
      console.warn('Chess screenshot recognition error:', error);
    } finally {
      if (sequence === scanGeneration) {
        isScanning = false;
        validateSubmit();
      }
    }
  }

  function gridFromPlacement(placement) {
    const rows = (placement || '').trim().split('/');
    if (rows.length !== 8) return false;
    currentGrid = rows.map(row => {
      const cells = [];
      for (const char of row) {
        if (/^[1-8]$/.test(char)) {
          for (let i = 0; i < Number(char); i++) cells.push(null);
        } else if (/^[a-zA-Z]$/.test(char)) {
          cells.push({
            color: char === char.toUpperCase() ? 'w' : 'b',
            type: char.toLowerCase()
          });
        }
      }
      while (cells.length < 8) cells.push(null);
      return cells.slice(0, 8);
    });
    return true;
  }

  function gridToPlacement() {
    return currentGrid.map(row => {
      let str = '';
      let empty = 0;
      for (const cell of row) {
        if (!cell) empty++;
        else {
          if (empty > 0) { str += empty; empty = 0; }
          str += cell.color === 'w' ? cell.type.toUpperCase() : cell.type.toLowerCase();
        }
      }
      if (empty > 0) str += empty;
      return str || '8';
    }).join('/');
  }

  function updateFenFromGrid() {
    const placement = gridToPlacement();
    if (fenInput) fenInput.value = activeTurn ? `${placement} ${activeTurn} - - 0 1` : placement;
    validateSubmit();
  }

  function getNormalizedLegalFen() {
    const placement = gridToPlacement();
    if (!activeTurn || !validatePlacement(placement).ok) return null;
    try {
      const fen = `${placement} ${activeTurn} - - 0 1`;
      const board = new Chess(fen);
      // The opponent (the player who just moved) cannot be in check.
      const opposite = new Chess(`${placement} ${activeTurn === 'w' ? 'b' : 'w'} - - 0 1`);
      if (opposite.isCheck()) {
        if (turnHint) { turnHint.textContent = '❌ هذا الدور غير ممكن: ملك الخصم مهدد بالفعل. جرّب اللون الآخر.'; turnHint.dataset.tone = 'error'; }
        return null;
      }
      return board.fen();
    } catch { return null; }
  }

  function validateSubmit() {
    const fen = getNormalizedLegalFen();
    const allowed = Boolean(fen && !isScanning);
    if (evaluateBtn) {
      evaluateBtn.disabled = !allowed;
      evaluateBtn.classList.toggle('pulse-ready', allowed);
    }
  }

  // Render 8x8 Mini Interactive Board with click-to-edit respecting boardPerspective
  // (whoever is at the bottom ALWAYS attacks upward).
  function renderMiniBoardFromGrid() {
    if (!miniBoard) return;
    miniBoard.innerHTML = '';
    const isFlipped = boardPerspective === 'b';
    for (let vr = 0; vr < 8; vr++) {
      for (let vc = 0; vc < 8; vc++) {
        const r = isFlipped ? 7 - vr : vr;
        const c = isFlipped ? 7 - vc : vc;
        const sq = document.createElement('div');
        const isDark = (r + c) % 2 === 1;
        sq.className = `mini-sq ${isDark ? 'dark' : 'light'}`;
        sq.dataset.row = r;
        sq.dataset.col = c;
        const file = 'abcdefgh'[c];
        const rank = 8 - r;
        const squareName = `${file}${rank}`;
        sq.title = squareName;

        // Rank number on leftmost visible column
        if (vc === 0) {
          const rLabel = document.createElement('span');
          rLabel.className = 'mini-rank-label';
          rLabel.textContent = rank;
          sq.appendChild(rLabel);
        }

        // File letter on bottom visible rank
        if (vr === 7) {
          const fLabel = document.createElement('span');
          fLabel.className = 'mini-file-label';
          fLabel.textContent = file;
          sq.appendChild(fLabel);
        }

        const piece = currentGrid[r][c];
        if (selectedMiniCell && selectedMiniCell.r === r && selectedMiniCell.c === c) {
          sq.classList.add('selected');
        }
        if (piece) {
          const svgWrap = document.createElement('div');
          svgWrap.className = 'mini-piece-svg';
          svgWrap.innerHTML = getPieceSvg(piece.color, piece.type);
          sq.appendChild(svgWrap);
        }

        sq.addEventListener('click', () => {
          if (isScanning) return;
          if (activeBrush === 'erase') {
            currentGrid[r][c] = null;
          } else if (activeBrush && typeof activeBrush === 'object') {
            const existing = currentGrid[r][c];
            if (existing && existing.color === activeBrush.color && existing.type === activeBrush.type) {
              currentGrid[r][c] = null;
            } else {
              currentGrid[r][c] = { color: activeBrush.color, type: activeBrush.type };
            }
          } else if (selectedMiniCell) {
            if (selectedMiniCell.r !== r || selectedMiniCell.c !== c) {
              currentGrid[r][c] = currentGrid[selectedMiniCell.r][selectedMiniCell.c];
              currentGrid[selectedMiniCell.r][selectedMiniCell.c] = null;
            }
            selectedMiniCell = null;
          } else if (currentGrid[r][c]) {
            selectedMiniCell = { r, c };
          }
          renderMiniBoardFromGrid();
          updateFenFromGrid();
          refreshValidationStatus();
        });

        sq.addEventListener('contextmenu', e => {
          e.preventDefault();
          if (isScanning) return;
          currentGrid[r][c] = null;
          selectedMiniCell = null;
          renderMiniBoardFromGrid();
          updateFenFromGrid();
          refreshValidationStatus();
        });

        miniBoard.appendChild(sq);
      }
    }
  }

  buildBrushBar();
  syncOrientationBadge();
  syncTurnUi();

  // Initial render
  renderMiniBoardFromGrid();
  updateFenFromGrid();
}
