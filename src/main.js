import { Chess } from 'chess.js';
import { getPieceSvg } from './pieces.js';
import { createHistoryCard } from './history-view.js';
import './style.css';
import { getMoveBadgeSvg } from './badge-icons.js';
import { winChance, toUci, isBookMove, classifyMove, parseEngineLine } from './review.js';
import { ManualSession, positionSummary } from './manual.js';
import { RecordingSession, RecordingHistory } from './recording.js';
import { ChessSoundPlayer, moveSoundKind } from './sound.js';
import { initScreenshotFeature } from './screenshot.js';
import { explainPlayedMove, explainCurrentPosition, isWeakCategory } from './coach.js';

const START_FEN = new Chess().fen();
const DEMO = `[Event "Chess Insight Demo"]
[Site "Local analysis"]
[Date "2026.10.28"]
[White "White Player"]
[Black "Black Player"]
[Result "1-0"]

1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6?? 4. Qxf7# 1-0`;

const LABELS = [
  ['brilliant', 'عبقرية', '!!', '#21bcc7'],
  ['great', 'رائعة', '!', '#5b8bb0'],
  ['book', 'افتتاحية', '📖', '#d5a47e'],
  ['best', 'الأفضل', '★', '#81b64c'],
  ['excellent', 'ممتازة', '👍', '#96bc76'],
  ['good', 'جيدة', '✓', '#86b59b'],
  ['inaccuracy', 'عدم دقة', '?!', '#f7c631'],
  ['mistake', 'خطأ', '?', '#ffa459'],
  ['miss', 'إضاعة فرصة', '✖', '#fa7069'],
  ['blunder', 'هفوة فادحة', '??', '#fa412d'],
];

const byId = id => document.getElementById(id);
let game = null;
let currentPgn = '';
let position = 0;
let flipped = false;
let screenshotApi = null;
let worker = null;
let readyPromise = null;
let runId = 0;
let abortRequested = false;
let analyses = null;
let analysisRunning = false;
let hintRunning = false;
let searchRunning = false;
let manualMode = false;
let resettingBoard = false;
let manualSession = null;
let recordingMode = false;
let reviewingRecording = false;
let recordingSession = null;
let recordingSaveError = '';
let recordingHistory;
try { recordingHistory = new RecordingHistory(localStorage); }
catch {
  recordingSaveError = 'تعذر الحفظ التلقائي. نزّل PGN للاحتفاظ بمباراتك.';
  recordingHistory = new RecordingHistory({ getItem: () => null, setItem: () => { throw new Error('Storage unavailable'); } });
}
let selectedSquare = null;
let editorMode = false;
let editorPieces = {};
let editorTurn = 'w';
let editorReturnState = null;
let selectedPaletteTool = null;
let editorSelectedBoardSquare = null;
let hasUserGame = false;
let pendingPromotion = null;
let manualEvaluation = null;
let manualEvalVersion = 0;
let manualEvalTimer = null;
let manualSearchActive = false;
let manualShowBest = false;
let manualDragTime = 0;
let previousTab = 'review';
const manualEvalCache = new Map();
const manualFenEvalCache = new Map();
let currentHint = null; // { fen, uci, from, to, san, cpText }
let linePreview = null; // { line, stepIndex, playing, timer, returnMode, returnCursor, isWeakReturn }
let gameReviewSummary = '';
let lastRenderedPosition = 0;
let soundEnabled = true;
try { soundEnabled = localStorage.getItem('chess-insight-sound') !== 'off'; } catch {}
const soundPlayer = new ChessSoundPlayer({ baseUrl: new URL('./sounds/', window.location.href), enabled: soundEnabled });
void soundPlayer.preload();

const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
// A full move consists of White's move and Black's reply. Keep ply indices
// internally so review navigation still visits each player's individual move.
const fullMoveCount = plies => Math.ceil(plies / 2);
const formatNum = n => Number.isFinite(n) ? n.toFixed(1) : '—';
const pause = ms => new Promise(res => setTimeout(res, ms));
const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const ltr = s => `<bdi dir="ltr">${escapeHtml(s)}</bdi>`;

function formatArabicCount(n, singular, dual, plural3to10, singularAcc) {
  if (n === 1) return singular;
  if (n === 2) return dual;
  if (n >= 3 && n <= 10) return `${n} ${plural3to10}`;
  return `${n} ${singularAcc}`;
}
const formatMovesCount = n => formatArabicCount(n, 'نقلة واحدة', 'نقلتان', 'نقلات', 'نقلة');
const formatPiecesCount = n => formatArabicCount(n, 'قطعة واحدة', 'قطعتان', 'قطع', 'قطعة');

function setEngineState(state, label = 'STOCKFISH 19') {
  const badge = byId('engine-badge');
  const text = byId('engine-badge-text');
  if (badge) badge.dataset.state = state;
  if (text) text.textContent = label;
}

function status(text, type = 'info') {
  const el = byId('status');
  if (el) {
    el.textContent = text;
    el.dataset.type = type;
  }
}

function uciToSan(fen, uci) {
  if (!uci || uci === '(none)') return null;
  try {
    const c = new Chess(fen);
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promotion = uci.slice(4, 5) || undefined;
    const m = c.move({ from, to, promotion });
    return m ? m.san : uci;
  } catch {
    return uci;
  }
}

function computeGames(pgn) {
  const chess = new Chess();
  chess.loadPgn(pgn.trim());
  const moves = chess.history({ verbose: true });
  if (!moves.length) throw new Error('لم يتم العثور على نقلات صحيحة في ملف PGN.');
  if (moves.length > 500) throw new Error('هذه النسخة تدعم حتى 250 نقلة كاملة في المباراة الواحدة.');
  const headers = chess.getHeaders ? chess.getHeaders() : (chess.header ? chess.header() : {});
  return {
    moves,
    headers,
    fens: [moves[0].before, ...moves.map(m => m.after)]
  };
}

function resetResults() {
  analyses = null;
  currentHint = null;
  for (const color of ['white', 'black']) {
    byId(`${color}-accuracy`).innerHTML = '—<small>%</small>';
    byId(`${color}-mini-score`).textContent = '—';
    byId(`${color}-accuracy-sub`).textContent = 'لم يُحلّل بعد';
    byId(`${color}-meter`).style.width = '0%';
  }
  byId('chart-wrap').innerHTML = '<div class="chart-empty"><span>↗</span> سيظهر المنحنى بعد التحليل</div>';
  byId('coach-bubble').textContent = 'المباراة جاهزة للعرض. اضغط على «ابدأ التحليل» وسنستعرض دقة النقلات وتصنيفاتها بالكامل.';
  gameReviewSummary = '';
  const reviewLines = byId('review-coach-lines');
  if (reviewLines) { reviewLines.replaceChildren(); reviewLines.hidden = true; }
  const hintBanner = byId('hint-banner');
  if (hintBanner) {
    hintBanner.hidden = true;
    hintBanner.textContent = '';
  }
  updateEvalBar(0);
  renderStats();
}

function loadGame(pgn, { userLoaded = true } = {}) {
  if (linePreview) exitLinePreview({ goToReturn: false, skipRender: true });
  if (manualMode) leaveManualMode();
  if (analysisRunning) cancelAnalysis();
  recordingMode = false; reviewingRecording = false;
  game = computeGames(pgn);
  if (userLoaded) hasUserGame = true;
  currentPgn = pgn.trim();
  runId++;
  position = 0;
  lastRenderedPosition = 0;
  flipped = false;
  resetResults();

  const whiteName = game.headers.White || 'الأبيض';
  const blackName = game.headers.Black || 'الأسود';
  byId('white-name').textContent = whiteName;
  byId('black-name').textContent = blackName;
  byId('report-white-name').textContent = whiteName;
  byId('report-black-name').textContent = blackName;
  byId('white-elo').textContent = game.headers.WhiteElo ? `ELO ${game.headers.WhiteElo}` : 'WHITE';
  byId('black-elo').textContent = game.headers.BlackElo ? `ELO ${game.headers.BlackElo}` : 'BLACK';
  byId('input-hint').textContent = userLoaded
    ? `تم تحميل المباراة بنجاح · عدد النقلات: ${fullMoveCount(game.moves.length)}.`
    : 'يمكنك نسخ مباراة من Chess.com أو Lichess ولصقها هنا.';
  status('المباراة جاهزة. اضغط «ابدأ التحليل» لتشغيل Stockfish.', 'success');
  setManualControls();
  renderAll();
}

function updateEvalBar(cp, result = null) {
  const barWrap = byId('eval-bar-wrapper');
  const barFill = byId('eval-bar-fill');
  const barScore = byId('eval-bar-score');
  if (!barFill || !barScore) return;

  if (barWrap) barWrap.classList.toggle('is-flipped', Boolean(flipped));

  const placeScore = (whiteWinning) => {
    const atBottom = flipped ? !whiteWinning : whiteWinning;
    barScore.className = `eval-bar-score ${whiteWinning ? 'white-adv' : 'black-adv'} ${atBottom ? 'pos-bottom' : 'pos-top'}`;
  };

  if (result) {
    const whiteWon = result === '1-0';
    barScore.textContent = result;
    // White's bar height is ALWAYS White's share (100% if White won, 0% if Black won).
    // When flipped, CSS anchors the white fill to the top so Black's black bar grows from the bottom.
    barFill.style.height = `${whiteWon ? 100 : 0}%`;
    placeScore(whiteWon);
    return;
  }

  if (cp === null || cp === undefined) {
    barFill.style.height = '50%';
    barScore.textContent = '0.0';
    placeScore(true);
    return;
  }

  let pct = 50;
  let text = '0.0';

  if (Math.abs(cp) >= 9000) {
    const distance = Math.round((10000 - Math.abs(cp)) / 50);
    if (distance <= 0) {
      text = cp > 0 ? '1-0' : '0-1';
      pct = cp > 0 ? 100 : 0;
    } else {
      text = `M${cp > 0 ? '' : '-'}${distance}`;
      pct = cp > 0 ? 98 : 2;
    }
  } else {
    pct = 50 + 50 * (2 / (1 + Math.exp(-0.0035 * cp)) - 1);
    pct = Math.max(3, Math.min(97, pct));
    const val = (Math.abs(cp) / 100).toFixed(1);
    text = cp > 0 ? `+${val}` : (cp < 0 ? `-${val}` : '0.0');
  }

  barFill.style.height = `${pct}%`;
  barScore.textContent = text;
  placeScore(cp >= 0);
}

function boardCells(fen) {
  let chess = null;
  try {
    chess = new Chess(fen);
  } catch {
    try { chess = new Chess(); } catch {}
  }
  let checked = false;
  let turn = 'w';
  if (chess) {
    try {
      checked = chess.inCheck();
      turn = chess.turn();
    } catch {}
  }

  // Backup manual piece placement parser if chess.js failed
  let manualPlacement = null;
  if (!chess) {
    try {
      const placement = (fen || '').trim().split(/\s+/)[0];
      const rows = placement.split('/');
      manualPlacement = {};
      for (let r = 0; r < 8; r++) {
        const row = rows[r] || '8';
        let c = 0;
        for (const ch of row) {
          if (/[1-8]/.test(ch)) c += parseInt(ch, 10);
          else if (/[a-zA-Z]/.test(ch) && c < 8) {
            const sq = `${'abcdefgh'[c]}${8 - r}`;
            manualPlacement[sq] = {
              color: ch === ch.toUpperCase() ? 'w' : 'b',
              type: ch.toLowerCase()
            };
            c++;
          }
        }
      }
    } catch {}
  }

  const cells = [];
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const file = 'abcdefgh'[c];
      const rank = 8 - r;
      const square = `${file}${rank}`;
      let piece = null;
      if (chess) {
        try { piece = chess.get(square); } catch {}
      } else if (manualPlacement) {
        piece = manualPlacement[square] || null;
      }
      const isCheckedKing = checked && piece && piece.type === 'k' && piece.color === turn;
      cells.push({ r, c, square, piece, isCheckedKing });
    }
  }
  return cells;
}

function drawMoveArrow(grid, from, to) {
  const center = square => {
    const file = 'abcdefgh'.indexOf(square[0]);
    const rank = Number(square[1]);
    const x = flipped ? 7 - file : file;
    const y = flipped ? rank - 1 : 8 - rank;
    return { x: (x + 0.5) * 12.5, y: (y + 0.5) * 12.5 };
  };
  const start = center(from), end = center(to);
  const dx = end.x - start.x, dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (!length) return;
  const ux = dx / length, uy = dy / length;
  const tip = { x: end.x - ux * 1.2, y: end.y - uy * 1.2 };
  const base = { x: tip.x - ux * 4.2, y: tip.y - uy * 4.2 };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('best-move-arrow');
  const line = document.createElementNS(svg.namespaceURI, 'line');
  line.setAttribute('x1', start.x); line.setAttribute('y1', start.y);
  line.setAttribute('x2', base.x); line.setAttribute('y2', base.y);
  const head = document.createElementNS(svg.namespaceURI, 'polygon');
  head.setAttribute('points', `${tip.x},${tip.y} ${base.x - uy * 2.8},${base.y + ux * 2.8} ${base.x + uy * 2.8},${base.y - ux * 2.8}`);
  svg.append(line, head);
  grid.appendChild(svg);
}

function updateSoundControl() {
  const button = byId('sound-toggle');
  button.textContent = soundEnabled ? '🔊' : '🔇';
  button.title = soundEnabled ? 'إيقاف أصوات اللعبة' : 'تشغيل أصوات اللعبة';
  button.setAttribute('aria-label', button.title);
  button.setAttribute('aria-pressed', String(soundEnabled));
}

// Captures, terminal moves and normal moves have separate wooden sound banks.
function playMoveSound(move = null, gameOver = false, forward = true) {
  void soundPlayer.play(moveSoundKind(move, { gameOver, forward }));
}

function fenToPieces(fen) {
  const placement = (fen || '').trim().split(/\s+/)[0];
  const rows = placement.split('/');
  const pieces = {};
  for (let r = 0; r < 8; r++) {
    const row = rows[r] || '8';
    let c = 0;
    for (const ch of row) {
      if (/[1-8]/.test(ch)) c += parseInt(ch, 10);
      else if (/[a-zA-Z]/.test(ch) && c < 8) {
        const sq = 'abcdefgh'[c] + (8 - r);
        pieces[sq] = { color: ch === ch.toUpperCase() ? 'w' : 'b', type: ch.toLowerCase() };
        c++;
      }
    }
  }
  return pieces;
}

function getEditorCastlingString(pieces) {
  let castling = '';
  const has = (sq, color, type) => pieces[sq]?.color === color && pieces[sq]?.type === type;
  if (byId('castle-wk')?.checked && has('e1', 'w', 'k') && has('h1', 'w', 'r')) castling += 'K';
  if (byId('castle-wq')?.checked && has('e1', 'w', 'k') && has('a1', 'w', 'r')) castling += 'Q';
  if (byId('castle-bk')?.checked && has('e8', 'b', 'k') && has('h8', 'b', 'r')) castling += 'k';
  if (byId('castle-bq')?.checked && has('e8', 'b', 'k') && has('a8', 'b', 'r')) castling += 'q';
  return castling || '-';
}

function syncCastlingCheckboxesFromFen(fen, pieces) {
  const castling = (fen || '').split(' ')[2] || '-';
  const has = (sq, color, type) => pieces[sq]?.color === color && pieces[sq]?.type === type;
  const set = (id, checked) => { const el = byId(id); if (el) el.checked = checked; };
  set('castle-wk', castling.includes('K') && has('e1', 'w', 'k') && has('h1', 'w', 'r'));
  set('castle-wq', castling.includes('Q') && has('e1', 'w', 'k') && has('a1', 'w', 'r'));
  set('castle-bk', castling.includes('k') && has('e8', 'b', 'k') && has('h8', 'b', 'r'));
  set('castle-bq', castling.includes('q') && has('e8', 'b', 'k') && has('a8', 'b', 'r'));
}

function piecesToFen(pieces, turn = 'w', castling = null) {
  const rows = [];
  for (let r = 8; r >= 1; r--) {
    let row = '';
    let empty = 0;
    for (let c = 0; c < 8; c++) {
      const file = 'abcdefgh'[c];
      const sq = file + r;
      const p = pieces[sq];
      if (p) {
        if (empty > 0) { row += empty; empty = 0; }
        row += p.color === 'w' ? p.type.toUpperCase() : p.type.toLowerCase();
      } else empty++;
    }
    if (empty > 0) row += empty;
    rows.push(row);
  }
  const cStr = castling ?? getEditorCastlingString(pieces);
  return `${rows.join('/')} ${turn} ${cStr} - 0 1`;
}

function rotatePieces180(pieces) {
  const files = 'abcdefgh';
  const rotated = {};
  for (const [sq, piece] of Object.entries(pieces)) {
    const fi = files.indexOf(sq[0]);
    const r = Number(sq[1]);
    if (fi < 0 || !Number.isFinite(r)) continue;
    const newSq = `${files[7 - fi]}${9 - r}`;
    rotated[newSq] = { ...piece };
  }
  return rotated;
}

/**
 * Enforce that the side visually placed at the BOTTOM of the board ALWAYS attacks UPWARDS
 * (and the side at the TOP always attacks downwards).
 * If Black pieces are visually placed at the bottom while coordinates are unflipped (White-at-bottom),
 * rotates all piece coordinates 180° and flips the board view so every piece stays in its exact
 * visual square on screen, while Black pawns legally march UPWARD and White pawns march DOWNWARD
 * (and vice versa if White is placed at the bottom of a flipped board).
 */
function normalizeEditorOrientation(pieces, isFlipped) {
  const visualRowOf = sq => {
    const rank = Number(sq[1]); // 1..8
    return isFlipped ? (rank - 1) : (8 - rank); // 0 = visual top, 7 = visual bottom
  };
  const wPawns = [], bPawns = [], wAll = [], bAll = [];
  for (const [sq, p] of Object.entries(pieces)) {
    const vr = visualRowOf(sq);
    if (p.color === 'w') {
      wAll.push(vr);
      if (p.type === 'p') wPawns.push(vr);
    } else {
      bAll.push(vr);
      if (p.type === 'p') bPawns.push(vr);
    }
  }
  const avg = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
  const avgWP = avg(wPawns), avgBP = avg(bPawns);
  const avgW = avg(wAll), avgB = avg(bAll);

  let desiredFlipped = isFlipped;
  if (avgWP !== null && avgBP !== null && Math.abs(avgBP - avgWP) > 0.25) {
    desiredFlipped = avgBP > avgWP;
  } else if (avgBP !== null && avgWP === null) {
    if (avgW !== null && Math.abs(avgBP - avgW) > 0.5) desiredFlipped = avgBP > avgW;
    else if (avgBP >= 4.5) desiredFlipped = true;
    else if (avgBP <= 2.5) desiredFlipped = false;
  } else if (avgWP !== null && avgBP === null) {
    if (avgB !== null && Math.abs(avgB - avgWP) > 0.5) desiredFlipped = avgB > avgWP;
    else if (avgWP <= 2.5) desiredFlipped = true;
    else if (avgWP >= 4.5) desiredFlipped = false;
  } else if (avgW !== null && avgB !== null && Math.abs(avgB - avgW) > 0.5) {
    desiredFlipped = avgB > avgW;
  }

  if (desiredFlipped !== isFlipped) {
    return { pieces: rotatePieces180(pieces), flipped: desiredFlipped, rotated: true };
  }
  return { pieces, flipped: isFlipped, rotated: false };
}

function validateFenPosition(fen) {
  const parts = (fen || '').trim().split(/\s+/);
  const placement = parts[0] || '';
  const turn = parts[1] === 'b' ? 'b' : 'w';
  const castling = parts[2] || '-';
  const rows = placement.split('/');
  if (rows.length !== 8) return { ok: false, reason: 'صيغة الرقعة غير مكتملة.' };

  let wKings = 0, bKings = 0;
  let wKingPos = null, bKingPos = null;
  for (let r = 0; r < 8; r++) {
    let c = 0;
    for (const ch of rows[r]) {
      if (/^[1-8]$/.test(ch)) { c += Number(ch); continue; }
      if (ch === 'K') { wKings++; wKingPos = [r, c]; }
      if (ch === 'k') { bKings++; bKingPos = [r, c]; }
      if ((ch === 'P' || ch === 'p') && (r === 0 || r === 7)) {
        return { ok: false, reason: 'لا يمكن وضع بيدق على الصف الأول أو الثامن.' };
      }
      c++;
    }
  }
  if (wKings !== 1) return { ok: false, reason: wKings === 0 ? 'يجب وضع ملك أبيض واحد على الرقعة قبل بدء التحليل.' : 'لا يمكن وضع أكثر من ملك أبيض واحد.' };
  if (bKings !== 1) return { ok: false, reason: bKings === 0 ? 'يجب وضع ملك أسود واحد على الرقعة قبل بدء التحليل.' : 'لا يمكن وضع أكثر من ملك أسود واحد.' };
  if (Math.abs(wKingPos[0] - bKingPos[0]) <= 1 && Math.abs(wKingPos[1] - bKingPos[1]) <= 1) {
    return { ok: false, reason: 'الوضعية غير قانونية: لا يمكن أن يكون الملكان متجاورين.' };
  }

  try {
    const normalized = `${placement} ${turn} ${castling} - 0 1`;
    const board = new Chess(normalized);
    const opposite = new Chess(`${placement} ${turn === 'w' ? 'b' : 'w'} - - 0 1`);
    if (opposite.isCheck()) {
      const oppName = turn === 'w' ? 'الأسود' : 'الأبيض';
      return { ok: false, reason: `الوضعية غير قانونية: ملك ${oppName} مهدد بالكش بينما الدور ليس له. غيّر «دور اللعب» أو حرّك القطع.` };
    }
    return { ok: true, fen: board.fen() };
  } catch {
    return { ok: false, reason: 'الوضعية غير قانونية للتحليل. تأكد من أماكن الملكين والقطع.' };
  }
}

function initEditorPalette() {
  const bContainer = byId('editor-black-pieces');
  const wContainer = byId('editor-white-pieces');
  if (!bContainer || !wContainer) return;
  bContainer.replaceChildren();
  wContainer.replaceChildren();

  const types = ['k', 'q', 'r', 'b', 'n', 'p'];
  for (const t of types) {
    const bBtn = document.createElement('button');
    bBtn.type = 'button';
    bBtn.className = 'palette-btn';
    bBtn.dataset.color = 'b';
    bBtn.dataset.type = t;
    bBtn.title = `قطعة أسود: ${t.toUpperCase()}`;
    bBtn.innerHTML = getPieceSvg('b', t);
    bBtn.draggable = true;
    bBtn.addEventListener('dragstart', event => {
      event.dataTransfer.setData('text/plain', `palette:b:${t}`);
      event.dataTransfer.effectAllowed = 'copy';
    });
    bBtn.addEventListener('click', () => {
      if (selectedPaletteTool?.color === 'b' && selectedPaletteTool?.type === t) {
        selectedPaletteTool = null;
      } else {
        selectedPaletteTool = { color: 'b', type: t };
      }
      updateEditorPaletteUI();
    });
    bContainer.appendChild(bBtn);

    const wBtn = document.createElement('button');
    wBtn.type = 'button';
    wBtn.className = 'palette-btn';
    wBtn.dataset.color = 'w';
    wBtn.dataset.type = t;
    wBtn.title = `قطعة أبيض: ${t.toUpperCase()}`;
    wBtn.innerHTML = getPieceSvg('w', t);
    wBtn.draggable = true;
    wBtn.addEventListener('dragstart', event => {
      event.dataTransfer.setData('text/plain', `palette:w:${t}`);
      event.dataTransfer.effectAllowed = 'copy';
    });
    wBtn.addEventListener('click', () => {
      if (selectedPaletteTool?.color === 'w' && selectedPaletteTool?.type === t) {
        selectedPaletteTool = null;
      } else {
        selectedPaletteTool = { color: 'w', type: t };
      }
      updateEditorPaletteUI();
    });
    wContainer.appendChild(wBtn);
  }

  byId('editor-trash-tool')?.addEventListener('click', () => {
    selectedPaletteTool = selectedPaletteTool === 'trash' ? null : 'trash';
    updateEditorPaletteUI();
  });

  byId('editor-turn-white')?.addEventListener('click', () => {
    editorTurn = 'w';
    updateEditorPaletteUI();
    renderBoard();
  });
  byId('editor-turn-black')?.addEventListener('click', () => {
    editorTurn = 'b';
    updateEditorPaletteUI();
    renderBoard();
  });

  byId('editor-flip-btn')?.addEventListener('click', () => {
    flipped = !flipped;
    byId('header-flip-btn')?.setAttribute('aria-pressed', String(flipped));
    byId('editor-flip-btn')?.setAttribute('aria-pressed', String(flipped));
    renderBoard();
    status(flipped ? 'تم قلب الرقعة: الأسود الآن بالأسفل ⬆️' : 'تم قلب الرقعة: الأبيض الآن بالأسفل ⬆️', 'info');
  });

  byId('editor-camera-btn')?.addEventListener('click', () => {
    if (screenshotApi) screenshotApi.openCamera();
  });

  byId('editor-clear-btn')?.addEventListener('click', () => {
    editorPieces = {};
    editorSelectedBoardSquare = null;
    syncCastlingCheckboxesFromFen('8/8/8/8/8/8/8/8 w - - 0 1', editorPieces);
    const errEl = byId('editor-error'); if (errEl) errEl.textContent = '';
    renderBoard();
    status('تم إفراغ الرقعة بالكامل. اختر القطع من الشريط وضعها على المربعات.', 'info');
  });

  byId('editor-initial-btn')?.addEventListener('click', () => {
    editorPieces = fenToPieces(START_FEN);
    editorTurn = 'w';
    editorSelectedBoardSquare = null;
    syncCastlingCheckboxesFromFen(START_FEN, editorPieces);
    const errEl = byId('editor-error'); if (errEl) errEl.textContent = '';
    updateEditorPaletteUI();
    renderBoard();
    status('تمت استعادة الوضعية الابتدائية.', 'info');
  });

  byId('editor-done-btn')?.addEventListener('click', applyBoardEditor);
  byId('editor-cancel-btn')?.addEventListener('click', closeBoardEditor);
}

function updateEditorPaletteUI() {
  document.querySelectorAll('.palette-btn').forEach(btn => {
    const isTrash = btn.id === 'editor-trash-tool';
    if (isTrash) {
      btn.classList.toggle('active', selectedPaletteTool === 'trash');
    } else {
      const color = btn.dataset.color;
      const type = btn.dataset.type;
      const isActive = selectedPaletteTool && typeof selectedPaletteTool === 'object' && selectedPaletteTool.color === color && selectedPaletteTool.type === type;
      btn.classList.toggle('active', Boolean(isActive));
    }
  });

  byId('editor-turn-white')?.classList.toggle('active', editorTurn === 'w');
  byId('editor-turn-black')?.classList.toggle('active', editorTurn === 'b');
}

function openBoardEditor(clear = false, customFen = null, perspective = null) {
  if (linePreview) exitLinePreview({ goToReturn: false, skipRender: true });
  const wasManual = manualMode && !recordingMode;
  const currentFen = customFen
    || (wasManual && manualSession ? manualSession.fen : (game ? game.fens[position] : START_FEN));
  editorReturnState = { manualMode: wasManual, position, flipped };
  if (recordingMode || reviewingRecording) leaveManualMode();
  if (analysisRunning) cancelAnalysis();
  editorMode = true;
  manualMode = false;
  if (perspective === 'b' || perspective === 'w') {
    flipped = perspective === 'b';
    byId('header-flip-btn')?.setAttribute('aria-pressed', String(flipped));
  }
  byId('editor-flip-btn')?.setAttribute('aria-pressed', String(flipped));
  if (clear) {
    editorPieces = {};
    editorTurn = 'w';
    syncCastlingCheckboxesFromFen('8/8/8/8/8/8/8/8 w - - 0 1', editorPieces);
  } else {
    editorPieces = fenToPieces(currentFen);
    editorTurn = currentFen.split(' ')[1] === 'b' ? 'b' : 'w';
    syncCastlingCheckboxesFromFen(currentFen, editorPieces);
  }
  selectedPaletteTool = null;
  editorSelectedBoardSquare = null;
  const errEl = byId('editor-error');
  if (errEl) errEl.textContent = '';
  byId('editor-bar').hidden = false;
  updateEditorPaletteUI();
  renderBoard();
  status(clear ? 'تم إفراغ الرقعة بالكامل. ضع الملكين والقطع على المربعات، ثم اضغط «بدء التحليل».' : 'وضع تعديل الرقعة مفعل. انقر لوضع القطع أو حذفها بالزر الأيمن.', 'info');
}

function closeBoardEditor() {
  editorMode = false;
  byId('editor-bar').hidden = true;
  const errEl = byId('editor-error');
  if (errEl) errEl.textContent = '';
  const prev = editorReturnState;
  editorReturnState = null;
  manualMode = Boolean(prev?.manualMode && manualSession);
  setManualControls();
  renderAll();
  status('تم إلغاء تعديل الرقعة.', 'info');
}

function applyBoardEditor() {
  const normalized = normalizeEditorOrientation(editorPieces, flipped);
  if (normalized.rotated) {
    editorPieces = normalized.pieces;
    flipped = normalized.flipped;
    byId('header-flip-btn')?.setAttribute('aria-pressed', String(flipped));
    syncCastlingCheckboxesFromFen(piecesToFen(editorPieces, editorTurn, 'KQkq'), editorPieces);
  }
  const fen = piecesToFen(editorPieces, editorTurn);
  const validation = validateFenPosition(fen);
  const errEl = byId('editor-error');
  if (!validation.ok) {
    if (errEl) errEl.textContent = validation.reason;
    status(validation.reason, 'error');
    return;
  }
  if (errEl) errEl.textContent = '';
  editorMode = false;
  editorReturnState = null;
  byId('editor-bar').hidden = true;
  enterManualModeWithFen(validation.fen, { flip: flipped });
}

// Real-board recording uses the same legal board input, with a separate saved game.
function saveRecording(analysis) {
  if (!recordingSession) return;
  if (!recordingSession.moves.length && !recordingHistory.get(recordingSession.id)) {
    byId('recording-save-state').textContent = 'تُحفظ المباراة تلقائيًا بمجرد تسجيل أول نقلة.';
    return;
  }
  try {
    recordingHistory.save(recordingSession, analysis);
    recordingSaveError = '';
  } catch {
    recordingSaveError = 'تعذر الحفظ التلقائي. نزّل PGN للاحتفاظ بمباراتك.';
  }
  byId('recording-save-state').textContent = recordingSaveError || 'محفوظة تلقائيًا في سجل المباريات على هذا الجهاز.';
}

function recordingResultText(session) {
  const reasons = { checkmate: 'انتهت المباراة بالكش مات', stalemate: 'تعادل بالبات',
    'insufficient-material': 'تعادل لعدم كفاية القطع', repetition: 'تعادل بتكرار الوضعية',
    'fifty-move': 'تعادل بقاعدة الخمسين نقلة' };
  if (!session.finished) return 'تسجيل المباراة جارٍ';
  return reasons[session.endReason] || (session.result === '1-0' ? 'انتهت المباراة — فوز الأبيض'
    : session.result === '0-1' ? 'انتهت المباراة — فوز الأسود'
      : session.result === '1/2-1/2' ? 'انتهت المباراة بالتعادل' : 'توقف التسجيل دون نتيجة');
}

function renderRecordingPanel() {
  if (!recordingSession) return;
  const session = recordingSession;
  const board = session.board();
  byId('recording-state').textContent = recordingResultText(session);
  byId('recording-score').textContent = session.result === '1/2-1/2' ? '½-½' : session.finished ? session.result : '●';
  byId('recording-turn').textContent = session.finished ? `${session.moves.length} نقلة مسجلة · ${session.white} — ${session.black}`
    : !session.atEnd ? 'أنت تراجع نقلة سابقة. اضغط ⏭ للعودة إلى آخر نقلة وإكمال التسجيل.'
      : `دور ${board.turn() === 'w' ? session.white : session.black}${board.inCheck() ? ' · كش' : ''} · ${session.moves.length} نقلة مسجلة`;
  for (const [id, value] of [['recording-title', session.title], ['recording-white', session.white], ['recording-black', session.black]]) {
    const input = byId(id);
    if (document.activeElement !== input) input.value = value;
    input.disabled = analysisRunning;
  }
  byId('recording-players').hidden = reviewingRecording;
  byId('recording-instructions').hidden = reviewingRecording;
  byId('recording-move-form').hidden = reviewingRecording || session.finished;
  byId('recording-move-input').disabled = !session.canPlay;
  byId('recording-move-form').querySelector('button').disabled = !session.canPlay;
  byId('recording-finish').hidden = session.finished;
  byId('recording-finish').disabled = !session.moves.length || analysisRunning;
  byId('recording-download').disabled = !session.moves.length;
  byId('recording-undo').disabled = !session.moves.length || analysisRunning;
  byId('recording-new').disabled = analysisRunning || hintRunning;
  byId('recording-resume').hidden = !session.finished || session.endReason !== 'manual';
  byId('recording-resume').disabled = analysisRunning;
  byId('recording-review').hidden = !session.finished;
  byId('recording-review').disabled = analysisRunning || !session.moves.length;
  byId('recording-review').textContent = analysisRunning ? 'جارٍ تحليل المباراة…' : analyses && reviewingRecording ? 'إعادة تحليل المباراة' : 'تحليل المباراة كاملة';
  byId('recording-pgn').value = session.toPgn();
  byId('recording-save-state').textContent = recordingSaveError || 'محفوظة تلقائيًا في سجل المباريات على هذا الجهاز.';
}

function enterRecordingMode() {
  if (analysisRunning || hintRunning || (searchRunning && !manualSearchActive)) return;
  if (!manualMode) previousTab = byId('tab-moves-btn').classList.contains('active') ? 'moves' : 'review';
  manualEvalVersion++;
  clearTimeout(manualEvalTimer); manualEvalTimer = null;
  if (manualSearchActive && searchRunning) worker?.postMessage('stop');
  recordingSession ||= new RecordingSession();
  manualSession = recordingSession;
  recordingMode = true; reviewingRecording = false; manualMode = true; editorMode = false;
  byId('editor-bar').hidden = true;
  selectedSquare = null; pendingPromotion = null; currentHint = null;
  manualEvaluation = null; manualShowBest = false;
  if (byId('promotion-dialog').open) byId('promotion-dialog').close();
  byId('recording-error').textContent = '';
  byId('recording-move-input').value = '';
  saveRecording();
  setManualControls(); setTab('moves');
  renderBoard(); renderMoves();
  status('سجّل نقلات الأبيض والأسود بالتناوب. عند الإنهاء تُحفظ المباراة ويبدأ تحليلها الكامل.', 'info');
}

function newRecording() {
  if (analysisRunning || hintRunning) return;
  if (recordingSession) saveRecording();
  recordingSession = new RecordingSession();
  byId('recording-export').open = false;
  if (byId('recording-history-dialog').open) byId('recording-history-dialog').close();
  enterRecordingMode();
}

function downloadRecording(session = recordingSession) {
  if (!session?.moves.length) return;
  const url = URL.createObjectURL(new Blob([session.toPgn()], { type: 'application/x-chess-pgn;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${session.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80) || 'chess-game'}.pgn`;
  document.body.appendChild(anchor); anchor.click(); anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function reviewRecording(force = false) {
  if (!recordingSession?.finished || !recordingSession.moves.length || analysisRunning || hintRunning) return;
  const session = recordingSession;
  const pgn = session.toPgn().trim();
  try { loadGame(pgn); }
  catch (error) {
    enterRecordingMode();
    status('التسجيل محفوظ. تعذر فتح التحليل: ' + error.message, 'error');
    return;
  }
  byId('pgn-text').value = pgn;
  reviewingRecording = true;
  position = game.moves.length;
  lastRenderedPosition = position; // Opening a saved review is not a newly played move.
  setManualControls(); setTab('review');
  const savedAnalysis = !force && recordingHistory.analysisFor(session);
  if (savedAnalysis) {
    analyses = savedAnalysis; displayResults(); renderRecordingPanel();
    status('تم فتح المباراة وتحليلها المحفوظ من السجل.', 'success');
    return;
  }
  renderAll();
  status('تم حفظ المباراة. جارٍ تجهيز تحليل جميع النقلات ودقة كل لاعب…', 'info');
  // Let a cancelled position search release the worker before reviewing the whole game.
  while (manualSearchActive || searchRunning) {
    await pause(50);
    if (!reviewingRecording || recordingSession !== session) return;
  }
  if (reviewingRecording && recordingSession === session) await startAnalysis();
}

function syncRecordingNames() {
  if (!recordingSession) return;
  recordingSession.rename(byId('recording-title').value);
  recordingSession.setPlayers(byId('recording-white').value, byId('recording-black').value);
  saveRecording();
  if (reviewingRecording) {
    currentPgn = recordingSession.toPgn().trim();
    byId('pgn-text').value = currentPgn;
    game.headers.Event = recordingSession.title;
  }
  setManualControls();
}

function renderRecordingHistory() {
  const root = byId('recording-history-list');
  root.replaceChildren();
  byId('recording-history-error').textContent = recordingSaveError;
  const records = recordingHistory.list();
  for (const record of records) {
    let session;
    try { session = recordingHistory.open(record.session.id); } catch { continue; }
    root.appendChild(createHistoryCard(document, {
      session, analysis: recordingHistory.analysisFor(session),
      selected: session.id === recordingHistory.activeId,
      busy: analysisRunning || hintRunning,
      renameDisabled: analysisRunning && session.id === recordingSession?.id,
      onRename: value => {
        session.rename(value);
        recordingHistory.save(session, undefined, false);
        if (recordingSession?.id === session.id) {
          recordingSession.rename(session.title);
          if (recordingMode || reviewingRecording) {
            byId('recording-title').value = session.title;
            syncRecordingNames();
          }
        }
        return session.title;
      },
      onOpen: () => {
        if (analysisRunning || hintRunning) return;
        if (recordingSession) saveRecording();
        recordingSession = recordingHistory.open(session.id);
        saveRecording();
        byId('recording-history-dialog').close();
        if (recordingSession.finished && recordingSession.moves.length) void reviewRecording();
        else enterRecordingMode();
      },
      onDownload: () => downloadRecording(recordingHistory.open(session.id)),
      onDelete: id => {
        if (analysisRunning || hintRunning) return;
        try {
          recordingHistory.delete(id);
          if (recordingSession?.id === id) {
            recordingSession = null;
            if (recordingMode || reviewingRecording) leaveManualMode();
          }
          renderRecordingHistory();
          status('تم حذف المباراة من السجل.', 'info');
        } catch {
          byId('recording-history-error').textContent = 'تعذر حذف المباراة من السجل.';
        }
      },
    }));
  }
  if (!root.children.length) {
    const empty = document.createElement('p');
    empty.className = 'history-empty'; empty.textContent = 'لا توجد مباريات بعد. سجّل مباراتك الأولى لتظهر هنا.';
    root.appendChild(empty);
  }
  const count = root.querySelectorAll('.recording-history-card').length;
  byId('recording-history-count').textContent = formatArabicCount(count, 'مباراة واحدة', 'مباراتان', 'مباريات', 'مباراة');
  byId('recording-history-new').disabled = analysisRunning || hintRunning;
}

function enterManualModeWithFen(fen, { flip = null } = {}) {
  if (recordingMode || reviewingRecording) leaveManualMode();
  if (analysisRunning) cancelAnalysis();
  const validation = validateFenPosition(fen);
  const safeFen = validation.ok ? validation.fen : ensureKingsInFen(fen);
  manualSession = new ManualSession(safeFen);
  manualMode = true;
  if (flip !== null) flipped = Boolean(flip);
  byId('header-flip-btn')?.setAttribute('aria-pressed', String(flipped));
  manualShowBest = true;
  selectedSquare = null;
  currentHint = null;
  setManualControls();
  renderBoard();
  renderMoves();
  requestManualEvaluation();
  status('تم اعتماد الوضعية، وبدأ التحليل بمحرك Stockfish 19!', 'success');
}

function enterManualMode(fresh = false) {
  if (analysisRunning || hintRunning || (searchRunning && !manualSearchActive)) return;
  if (recordingMode || reviewingRecording) leaveManualMode();
  if (!manualMode) previousTab = byId('tab-moves-btn').classList.contains('active') ? 'moves' : 'review';
  manualMode = true;
  manualSession = new ManualSession(fresh ? START_FEN : (game?.fens[0] || START_FEN));
  if (!fresh && game) {
    manualSession.moves = game.moves.slice(0, position);
    manualSession.cursor = position;
  }
  selectedSquare = null;
  manualShowBest = false;
  currentHint = null;
  byId('manual-error').textContent = '';
  byId('manual-move-input').value = '';
  setManualControls();
  setTab('moves');
  renderBoard(); renderMoves();
  requestManualEvaluation();
}

function leaveManualMode() {
  if (linePreview) exitLinePreview({ goToReturn: false, skipRender: true });
  if (recordingMode) saveRecording();
  recordingMode = false; reviewingRecording = false;
  manualMode = false;
  manualEvalVersion++;
  clearTimeout(manualEvalTimer); manualEvalTimer = null;
  if (manualSearchActive && searchRunning) worker?.postMessage('stop');
  selectedSquare = null; pendingPromotion = null; currentHint = null;
  if (byId('promotion-dialog').open) byId('promotion-dialog').close();
  setManualControls();
  setTab(previousTab);
  renderAll();
  status('عدت إلى المباراة الأصلية.', 'info');
}

function setManualControls() {
  document.body.classList.toggle('manual-mode', manualMode);
  document.body.classList.toggle('recording-mode', recordingMode);
  byId('recording-panel').hidden = !recordingMode && !reviewingRecording;
  byId('recording-toggle').setAttribute('aria-pressed', String(recordingMode || reviewingRecording));
  byId('recording-toggle').querySelector('.tool-label').textContent = recordingMode ? 'الخروج من التسجيل' : 'تسجيل مباراة';
  byId('manual-toggle').setAttribute('aria-pressed', String(manualMode && !recordingMode));
  byId('manual-toggle').querySelector('.tool-label').textContent = (manualMode && !recordingMode && hasUserGame) ? 'مراجعة المباراة' : 'تحليل يدوي';
  byId('manual-panel').hidden = !manualMode || recordingMode;
  const exitBtn = byId('manual-exit');
  if (exitBtn) exitBtn.hidden = !hasUserGame;
  byId('analyze-btn').hidden = manualMode || analysisRunning;
  byId('analyze-btn').disabled = manualSearchActive || hintRunning;
  byId('hint-btn').hidden = recordingMode;
  byId('hint-btn').disabled = resettingBoard || recordingMode || analysisRunning || hintRunning;
  byId('board').setAttribute('role', 'group');
  byId('board').setAttribute('aria-label', editorMode ? 'رقعة تعديل القطع' : manualMode ? 'رقعة تفاعلية، اختر قطعة ثم مربع الوصول' : 'رقعة الشطرنج');
  document.querySelector('.review-title').innerHTML = `<span aria-hidden="true">★</span> ${recordingMode ? 'تسجيل مباراة واقعية' : manualMode ? 'تحليل الوضعية' : 'مراجعة المباراة'}`;
  for (const color of ['white', 'black']) {
    const key = color === 'white' ? 'White' : 'Black';
    byId(`${color}-name`).textContent = recordingMode ? recordingSession[color] : manualMode ? (color === 'white' ? 'الأبيض' : 'الأسود') : (game?.headers[key] || (color === 'white' ? 'الأبيض' : 'الأسود'));
    byId(`${color}-elo`).textContent = manualMode ? color.toUpperCase() : (game?.headers[`${key}Elo`] ? `ELO ${game.headers[`${key}Elo`]}` : color.toUpperCase());
  }
  if (recordingMode || reviewingRecording) renderRecordingPanel();
  if (manualMode) renderManualSummary();
}

function renderManualSummary() {
  if (!manualMode) return;
  if (recordingMode) { renderRecordingPanel(); return; }
  const board = manualSession.board();
  const summary = positionSummary(board, manualEvaluation);
  byId('manual-leader').textContent = summary.title;
  byId('manual-score').textContent = summary.score;
  byId('manual-score').dataset.tone = summary.tone;
  const terminal = board.isGameOver();
  byId('manual-turn').textContent = terminal ? 'انتهت هذه الوضعية؛ تراجع عن نقلة لتجربة بديل.'
    : `دور ${board.turn() === 'w' ? 'الأبيض' : 'الأسود'}${board.inCheck() ? ' · كش' : ''}${manualEvaluation ? ` · العمق ${manualEvaluation.depth || '—'}` : ''}`;
  byId('manual-move-input').disabled = terminal;
  byId('manual-move-form').querySelector('button').disabled = terminal;
  byId('hint-btn').disabled = terminal || resettingBoard;
  renderManualCoach();
}

/* =========================================================
   INTERACTIVE COACH EXPLANATIONS & CLICKABLE PROOF LINES
   ========================================================= */
function stopLinePreviewTimer() {
  if (!linePreview) return;
  if (linePreview.timer) {
    clearTimeout(linePreview.timer);
    linePreview.timer = null;
  }
  linePreview.playing = false;
}

function exitLinePreview({ goToReturn = false, skipRender = false } = {}) {
  if (!linePreview) return;
  const prev = linePreview;
  stopLinePreviewTimer();
  linePreview = null;
  const banner = byId('preview-banner');
  if (banner) banner.hidden = true;
  if (skipRender) return;
  if (goToReturn) {
    if (prev.returnMode === 'manual' && manualMode && manualSession) {
      if (manualSession.cursor !== prev.returnCursor) {
        navigateManual(prev.returnCursor);
        status(prev.isWeakReturn
          ? 'تمت العودة إلى الوضعية الأصلية قبل النقلة الضعيفة — جرّب النقلة الأفضل الآن.'
          : 'تمت العودة إلى الوضعية الأصلية.', 'info');
        return;
      }
      renderBoard();
      renderMoves();
      renderManualCoach();
      status('تمت العودة إلى الوضعية الأصلية.', 'info');
      return;
    }
    if (prev.returnMode === 'review' && !manualMode && game) {
      position = clamp(prev.returnCursor, 0, game.moves.length);
      currentHint = null;
      renderBoard();
      updateActiveMove();
      renderChart();
      status(prev.isWeakReturn
        ? 'تمت العودة إلى ما قبل النقلة الضعيفة.'
        : 'تمت العودة إلى الوضعية الأصلية.', 'info');
      return;
    }
  }
  renderBoard();
  if (manualMode) renderManualCoach();
  else renderReviewCoach();
}

function scheduleNextPreviewStep() {
  if (!linePreview || !linePreview.playing) return;
  if (linePreview.stepIndex >= linePreview.line.steps.length) {
    linePreview.playing = false;
    renderPreviewBanner();
    return;
  }
  linePreview.timer = setTimeout(() => {
    if (!linePreview || !linePreview.playing) return;
    linePreview.timer = null;
    linePreview.stepIndex = Math.min(linePreview.line.steps.length, linePreview.stepIndex + 1);
    const step = linePreview.line.steps[linePreview.stepIndex - 1];
    if (step) playMoveSound(step, step.isCheckmate, true);
    renderBoard();
    renderPreviewBanner();
    if (manualMode) renderManualCoach();
    else renderReviewCoach();
    if (linePreview.stepIndex < linePreview.line.steps.length) {
      scheduleNextPreviewStep();
    } else {
      linePreview.playing = false;
      renderPreviewBanner();
    }
  }, 820);
}

function startLinePreview(line, { returnCursor, isWeakReturn = false, startStep = 1, autoPlay = true } = {}) {
  if (!line?.steps?.length) return;
  if (linePreview) stopLinePreviewTimer();
  const clampedStart = clamp(startStep, 0, line.steps.length);
  linePreview = {
    line,
    stepIndex: clampedStart,
    playing: autoPlay && clampedStart < line.steps.length,
    timer: null,
    returnMode: manualMode ? 'manual' : 'review',
    returnCursor,
    isWeakReturn: Boolean(isWeakReturn),
  };
  const step = clampedStart > 0 ? line.steps[clampedStart - 1] : null;
  if (step) playMoveSound(step, step.isCheckmate, true);
  renderBoard();
  renderPreviewBanner();
  if (manualMode) renderManualCoach();
  else renderReviewCoach();
  if (linePreview.playing) scheduleNextPreviewStep();
}

function stepLinePreview(delta) {
  if (!linePreview) return;
  stopLinePreviewTimer();
  const next = clamp(linePreview.stepIndex + delta, 0, linePreview.line.steps.length);
  if (next === linePreview.stepIndex) { renderPreviewBanner(); return; }
  const forward = next > linePreview.stepIndex;
  linePreview.stepIndex = next;
  if (next > 0) {
    const step = linePreview.line.steps[next - 1];
    playMoveSound(step, step.isCheckmate, forward);
  }
  renderBoard();
  renderPreviewBanner();
  if (manualMode) renderManualCoach();
  else renderReviewCoach();
}

function renderPreviewBanner() {
  const banner = byId('preview-banner');
  if (!banner) return;
  if (!linePreview) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  const { line, stepIndex, playing, isWeakReturn } = linePreview;
  const total = line.steps.length;
  const activeStep = stepIndex > 0 ? line.steps[stepIndex - 1] : null;
  const modeLabel = line.kind === 'best' ? 'عرض البديل الأفضل' : 'إثبات اللاين المتوقع';
  const stepDesc = activeStep
    ? `${modeLabel} · خطوة ${stepIndex} من ${total}: ${ltr(activeStep.san)}`
    : `${modeLabel} · بداية اللاين (0 من ${total})`;
  byId('preview-banner-text').innerHTML = `🎬 ${stepDesc}`;
  byId('preview-prev-btn').disabled = stepIndex <= 0;
  byId('preview-next-btn').disabled = stepIndex >= total;
  byId('preview-play-btn').textContent = playing ? '⏸' : '▶';
  byId('preview-return-btn').textContent = isWeakReturn
    ? '↩ العودة للوضعية الأصلية (قبل النقلة الضعيفة)'
    : '↩ العودة للوضعية الأصلية';
}

function renderCoachLines(container, explanation, { returnCursor }) {
  if (!container) return;
  container.replaceChildren();
  const lines = [explanation?.refutationLine, explanation?.bestLine].filter(Boolean);
  if (!lines.length) {
    container.hidden = true;
    return;
  }
  container.hidden = false;

  for (const line of lines) {
    const card = document.createElement('div');
    card.className = `coach-line-card is-${line.kind}`;
    const isThisPreview = Boolean(linePreview && linePreview.line.startFen === line.startFen && linePreview.line.text === line.text);
    if (isThisPreview) card.classList.add('is-playing');

    const linkBtn = document.createElement('button');
    linkBtn.type = 'button';
    linkBtn.className = 'coach-line-link';
    linkBtn.innerHTML = `<span class="coach-line-play-icon" aria-hidden="true">${isThisPreview && linePreview.playing ? '⏸' : '▶'}</span><span class="coach-line-label">${escapeHtml(line.buttonLabel)}</span>`;
    linkBtn.addEventListener('click', () => {
      if (isThisPreview && linePreview.playing) {
        stopLinePreviewTimer();
        renderPreviewBanner();
        if (manualMode) renderManualCoach();
        else renderReviewCoach();
      } else {
        startLinePreview(line, {
          returnCursor,
          isWeakReturn: explanation.isWeak,
          startStep: 1,
          autoPlay: true,
        });
      }
    });

    const movesRow = document.createElement('div');
    movesRow.className = 'coach-line-moves';
    movesRow.dir = 'ltr';
    line.steps.forEach((step, idx) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'coach-pv-chip';
      if (isThisPreview && linePreview.stepIndex === idx + 1) chip.classList.add('is-active');
      const prefix = step.color === 'w' ? `${step.moveNumber}. ` : (idx === 0 ? `${step.moveNumber}... ` : '');
      chip.textContent = `${prefix}${step.san}`;
      chip.title = `انتقل إلى الخطوة ${idx + 1}: ${step.san}`;
      chip.addEventListener('click', () => {
        startLinePreview(line, {
          returnCursor,
          isWeakReturn: explanation.isWeak,
          startStep: idx + 1,
          autoPlay: false,
        });
      });
      movesRow.appendChild(chip);
    });

    card.append(linkBtn, movesRow);
    container.appendChild(card);
  }
}

function renderManualCoach() {
  const card = byId('manual-coach-card');
  if (!card) return;
  if (!manualMode || recordingMode || !manualSession) {
    card.hidden = true;
    return;
  }

  let explanation = null;
  const cursor = manualSession.cursor;
  if (cursor > 0) {
    const lm = manualSession.lastMove;
    if (lm?.category) {
      explanation = explainPlayedMove({
        move: lm,
        category: lm.category,
        accuracy: lm.accuracy,
        bestEval: lm.bestEval || lm.prevEval || null,
        afterEval: lm.afterEval || manualEvaluation || null,
      });
    }
  } else if (manualEvaluation) {
    explanation = explainCurrentPosition({ fen: manualSession.fen, evaluation: manualEvaluation });
  }

  if (!explanation) {
    card.hidden = true;
    return;
  }

  card.hidden = false;
  card.dataset.tone = explanation.isWeak ? 'weak' : 'good';

  const head = byId('manual-coach-head');
  const badgeStyle = `background:${explanation.badge.color}`;
  head.innerHTML = `
    <span class="coach-explain-badge" style="${badgeStyle}">${escapeHtml(explanation.badge.icon)}</span>
    <strong class="coach-explain-title">${escapeHtml(explanation.headline)}</strong>
    ${explanation.evalShift ? `<span class="coach-eval-shift">${escapeHtml(explanation.evalShift)}</span>` : ''}`;

  byId('manual-coach-reason').textContent = explanation.reason;

  const returnCursor = explanation.isWeak ? Math.max(0, cursor - 1) : cursor;
  renderCoachLines(byId('manual-coach-lines'), explanation, { returnCursor });

  const returnBtn = byId('manual-coach-return-btn');
  if (returnBtn) {
    const showReturn = Boolean(linePreview || (explanation.isWeak && cursor > 0));
    returnBtn.hidden = !showReturn;
    returnBtn.textContent = (linePreview?.isWeakReturn || explanation.isWeak)
      ? '↩ العودة للوضعية الأصلية (قبل النقلة الضعيفة)'
      : '↩ العودة للوضعية الأصلية';
    returnBtn.onclick = () => {
      if (linePreview) {
        exitLinePreview({ goToReturn: true });
      } else if (explanation.isWeak && cursor > 0) {
        navigateManual(cursor - 1);
        status('تمت العودة إلى ما قبل النقلة الضعيفة — جرّب النقلة الأفضل الآن.', 'info');
      }
    };
  }
}

function renderReviewCoach() {
  const bubble = byId('coach-bubble');
  const linesBox = byId('review-coach-lines');
  if (!bubble || !linesBox || manualMode) return;
  if (!analyses || !game) {
    linesBox.hidden = true;
    linesBox.replaceChildren();
    return;
  }
  if (position === 0) {
    if (gameReviewSummary) bubble.textContent = gameReviewSummary;
    linesBox.hidden = true;
    linesBox.replaceChildren();
    return;
  }
  const m = game.moves[position - 1];
  const mInfo = analyses.moves[position - 1];
  if (!m || !mInfo) return;
  const explanation = explainPlayedMove({
    move: m,
    category: mInfo.category,
    accuracy: mInfo.accuracy,
    bestEval: analyses.evals?.[position - 1] || null,
    afterEval: analyses.evals?.[position] || null,
  });
  if (!explanation) return;
  bubble.innerHTML = `<strong>${escapeHtml(explanation.headline)}</strong><br>${escapeHtml(explanation.reason)}${explanation.evalShift ? `<div class="coach-bubble-shift">${escapeHtml(explanation.evalShift)}</div>` : ''}`;
  const returnCursor = explanation.isWeak ? Math.max(0, position - 1) : position;
  renderCoachLines(linesBox, explanation, { returnCursor });
  if (linePreview) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-secondary coach-return-btn';
    btn.textContent = linePreview.isWeakReturn
      ? '↩ العودة للوضعية الأصلية (قبل النقلة الضعيفة)'
      : '↩ العودة للوضعية الأصلية';
    btn.addEventListener('click', () => exitLinePreview({ goToReturn: true }));
    linesBox.appendChild(btn);
  }
}

function requestManualEvaluation() {
  if (recordingMode) { renderRecordingPanel(); return; }
  status('جارٍ تقييم الوضعية الحالية…', 'info');
  manualEvalVersion++;
  selectedSquare = null;
  manualEvaluation = null;
  currentHint = null;
  clearTimeout(manualEvalTimer);
  renderBoard();
  manualEvalTimer = setTimeout(() => { manualEvalTimer = null; evaluateManualPosition(); }, 180);
}

async function evaluateManualPosition() {
  if (resettingBoard || recordingMode || !manualMode || manualSearchActive) return;
  const version = manualEvalVersion;
  const board = manualSession.board();
  const fen = board.fen();
  const positionCommand = manualSession.positionCommand;
  const depth = Number(byId('depth-select').value) || 16;
  const key = `${positionCommand}|${depth}`;
  manualSearchActive = true;
  try {
    let result = manualEvalCache.get(key);
    if (board.isGameOver()) result = { cpWhite: board.isCheckmate() ? (board.turn() === 'w' ? -10000 : 10000) : 0, best: '(none)', depth: 0 };
    if (!result) {
      await ensureEngine();
      if (!manualMode || version !== manualEvalVersion) return;
      result = await analyzePosition(fen, depth, { multiPv: 2, positionCommand });
      if (result.depth >= depth) {
        if (manualEvalCache.size >= 150) manualEvalCache.delete(manualEvalCache.keys().next().value);
        manualEvalCache.set(key, result);
        if (manualFenEvalCache.size >= 150) manualFenEvalCache.delete(manualFenEvalCache.keys().next().value);
        manualFenEvalCache.set(`${fen}|${depth}`, result);
      }
    }
    if (!manualMode || version !== manualEvalVersion) return;
    manualEvaluation = result;

    // Classify the last manual move accurately using before-vs-after evaluation
    if (manualSession?.lastMove) {
      const lm = manualSession.lastMove;
      lm.afterEval = result;
      if (!lm.bestEval && lm.prevEval) lm.bestEval = lm.prevEval;
      if (!lm.category) {
        const uci = toUci(lm);
        if (isBookMove(lm.before, uci)) {
          lm.category = 'book';
          lm.accuracy = 100;
          lm.winLoss = 0;
        } else {
          let best = lm.prevEval || manualFenEvalCache.get(`${lm.before}|${depth}`) || null;
          if (!best) {
            for (const [k, v] of manualFenEvalCache.entries()) {
              if (k.startsWith(`${lm.before}|`)) { best = v; break; }
            }
          }
          if (!best && lm.before) {
            try {
              const quickDepth = Math.min(depth, 12);
              best = await analyzePosition(lm.before, quickDepth, { multiPv: 2 });
              if (best) manualFenEvalCache.set(`${lm.before}|${quickDepth}`, best);
            } catch {}
          }
          if (!manualMode || version !== manualEvalVersion) return;
          if (best) {
            lm.bestEval = best;
            const played = { cpWhite: result.cpWhite };
            const second = best.lines?.find(line => line.best !== best.best) || null;
            const classification = classifyMove({ move: lm, best, played, second });
            lm.category = classification.category;
            lm.accuracy = classification.accuracy;
            lm.winLoss = classification.winLoss;
            lm.cpLoss = classification.cpLoss;
          }
        }
      }
    }

    if (manualShowBest && result.best && result.best !== '(none)') {
      currentHint = { fen, from: result.best.slice(0, 2), to: result.best.slice(2, 4), cp: result.cpWhite,
        text: `أفضل نقلة: ${result.bestSan || uciToSan(fen, result.best)}` };
    }
    renderBoard();
    renderMoves();
    status(`${positionSummary(board, result).title} · التقييم محدث للوضعية الحالية.`, 'success');
  } catch (err) {
    if (manualMode && version === manualEvalVersion) {
      byId('manual-leader').textContent = 'تعذر تقييم الوضعية';
      status(err.message, 'error');
    }
  } finally {
    manualSearchActive = false;
    if (!manualMode) byId('analyze-btn').disabled = analysisRunning || hintRunning;
    else if (!resettingBoard && !recordingMode && version !== manualEvalVersion && !manualEvalTimer) evaluateManualPosition();
  }
}

function playManualMove(input) {
  if (!manualMode) return;
  if (linePreview) exitLinePreview({ goToReturn: false, skipRender: true });
  try {
    const prevEval = manualEvaluation;
    const move = manualSession.play(input);
    if (recordingMode) {
      playMoveSound(move, manualSession.board().isGameOver());
      selectedSquare = null;
      byId('recording-error').textContent = '';
      byId('recording-move-input').value = '';
      saveRecording();
      renderBoard(); renderMoves(); updateActiveMove();
      if (recordingSession.finished) void reviewRecording();
      return;
    }
    move.prevEval = prevEval;

    // Check if it's a known book opening move immediately
    const uci = toUci(move);
    if (isBookMove(move.before, uci)) {
      move.category = 'book';
      move.accuracy = 100;
      move.winLoss = 0;
    }

    playMoveSound(move, manualSession.board().isGameOver());
    selectedSquare = null;
    manualShowBest = false;
    byId('manual-error').textContent = '';
    byId('manual-move-input').value = '';
    renderBoard();
    renderMoves();
    requestManualEvaluation();
    updateActiveMove();
  } catch (err) { byId(recordingMode ? 'recording-error' : 'manual-error').textContent = err.message; }
}

function navigateManual(cursor) {
  if (linePreview) exitLinePreview({ goToReturn: false, skipRender: true });
  if (manualSession.cursor === cursor) return;
  const before = manualSession.cursor;
  manualSession.jump(cursor);
  if (recordingMode) { selectedSquare = null; saveRecording(); }
  if (before !== manualSession.cursor) {
    const soundedMove = manualSession.moves[Math.max(before, manualSession.cursor) - 1];
    playMoveSound(soundedMove, manualSession.board().isGameOver(), manualSession.cursor > before);
  }
  manualShowBest = false;
  byId('manual-error').textContent = '';
  renderBoard();
  renderMoves();
  requestManualEvaluation();
  updateActiveMove();
}

function chooseManualDestination(from, to) {
  const candidates = manualSession.legalMoves(from).filter(move => move.to === to);
  if (!candidates.length) return false;
  if (candidates.some(move => move.promotion)) {
    pendingPromotion = { from, to };
    const color = manualSession.board().turn();
    const options = byId('promotion-options'); options.replaceChildren();
    for (const [piece, name] of [['q', 'وزير'], ['r', 'رخ'], ['b', 'فيل'], ['n', 'حصان']]) {
      const button = document.createElement('button');
      button.type = 'button'; button.setAttribute('aria-label', `ترقية إلى ${name}`);
      button.innerHTML = getPieceSvg(color, piece);
      button.addEventListener('click', () => {
        const move = pendingPromotion; pendingPromotion = null;
        byId('promotion-dialog').close();
        if (move) playManualMove({ ...move, promotion: piece });
      });
      options.appendChild(button);
    }
    byId('promotion-dialog').showModal();
  } else playManualMove({ from, to });
  return true;
}

function selectManualSquare(square) {
  if (!manualMode || Date.now() - manualDragTime < 120 || (recordingMode && !recordingSession.canPlay)) return;
  if (selectedSquare && chooseManualDestination(selectedSquare, square)) return;
  const board = manualSession.board();
  const piece = board.get(square);
  selectedSquare = !board.isGameOver() && piece?.color === board.turn() && selectedSquare !== square ? square : null;
  renderBoard();
}

function renderBoard() {
  document.body.classList.toggle('editor-mode', editorMode);
  const grid = byId('board');

  if (editorMode) {
    grid.replaceChildren();
    grid.dataset.fen = piecesToFen(editorPieces, editorTurn);
    grid.dataset.orientation = flipped ? 'black' : 'white';

    const cells = [];
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const file = 'abcdefgh'[c];
        const rank = 8 - r;
        const square = `${file}${rank}`;
        cells.push({ square, r, c, piece: editorPieces[square] || null });
      }
    }
    const view = flipped ? [...cells].reverse() : cells;

    view.forEach((entry, i) => {
      const sq = document.createElement('div');
      sq.className = `square ${(entry.r + entry.c) % 2 === 0 ? 'light' : 'dark'}`;
      sq.dataset.square = entry.square;
      sq.setAttribute('role', 'button');
      sq.tabIndex = 0;
      sq.setAttribute('aria-label', entry.square + (entry.piece ? ` ${entry.piece.color === 'w' ? 'أبيض' : 'أسود'}` : ' فارغ'));
      if (editorSelectedBoardSquare === entry.square) sq.classList.add('editor-selected-sq');

      const file = flipped ? 'hgfedcba'[i % 8] : 'abcdefgh'[i % 8];
      const rank = flipped ? (1 + Math.floor(i / 8)) : (8 - Math.floor(i / 8));
      if (i % 8 === 0) {
        const axis = document.createElement('span');
        axis.className = 'rank-label';
        axis.textContent = rank;
        sq.appendChild(axis);
      }
      if (i >= 56) {
        const axis = document.createElement('span');
        axis.className = 'file-label';
        axis.textContent = file;
        sq.appendChild(axis);
      }

      if (entry.piece) {
        const svgCode = getPieceSvg(entry.piece.color, entry.piece.type);
        if (svgCode) {
          const pieceWrap = document.createElement('div');
          pieceWrap.className = 'piece-svg-wrap';
          pieceWrap.dataset.piece = entry.piece.color + entry.piece.type;
          pieceWrap.innerHTML = svgCode;
          pieceWrap.draggable = true;
          pieceWrap.addEventListener('dragstart', event => {
            event.dataTransfer.setData('text/plain', `board:${entry.square}`);
            event.dataTransfer.effectAllowed = 'move';
          });
          sq.appendChild(pieceWrap);
        }
      }

      sq.addEventListener('contextmenu', event => {
        event.preventDefault();
        delete editorPieces[entry.square];
        renderBoard();
      });

      sq.addEventListener('click', () => {
        if (selectedPaletteTool === 'trash') {
          delete editorPieces[entry.square];
          renderBoard();
        } else if (selectedPaletteTool) {
          editorPieces[entry.square] = { color: selectedPaletteTool.color, type: selectedPaletteTool.type };
          renderBoard();
        } else if (editorSelectedBoardSquare) {
          editorPieces[entry.square] = editorPieces[editorSelectedBoardSquare];
          if (editorSelectedBoardSquare !== entry.square) delete editorPieces[editorSelectedBoardSquare];
          editorSelectedBoardSquare = null;
          renderBoard();
        } else if (editorPieces[entry.square]) {
          editorSelectedBoardSquare = entry.square;
          renderBoard();
        }
      });

      sq.addEventListener('dragover', event => event.preventDefault());
      sq.addEventListener('drop', event => {
        event.preventDefault();
        const data = event.dataTransfer.getData('text/plain');
        if (data && data.startsWith('palette:')) {
          const [_, color, type] = data.split(':');
          editorPieces[entry.square] = { color, type };
          renderBoard();
        } else if (data && data.startsWith('board:')) {
          const fromSquare = data.split(':')[1];
          if (fromSquare && editorPieces[fromSquare]) {
            editorPieces[entry.square] = editorPieces[fromSquare];
            if (fromSquare !== entry.square) delete editorPieces[fromSquare];
            renderBoard();
          }
        }
      });

      grid.appendChild(sq);
    });

    const orientNote = byId('editor-orientation-note');
    if (orientNote) {
      const previewNorm = normalizeEditorOrientation(editorPieces, flipped);
      orientNote.textContent = previewNorm.flipped
        ? '⬆️ الهجوم للأعلى: الأسود بالأسفل'
        : '⬆️ الهجوم للأعلى: الأبيض بالأسفل';
    }
    byId('move-counter').textContent = `تعديل (${formatPiecesCount(Object.keys(editorPieces).length)})`;
    byId('move-description').textContent = 'وضع تعديل الرقعة: الهجوم دائماً باتجاه الأعلى. انقر أو اسحب القطع.';
    return;
  }

  if (!manualMode && !linePreview && position !== lastRenderedPosition) {
    const soundedMove = game?.moves[Math.max(position, lastRenderedPosition) - 1];
    const ended = position === game?.moves.length && ['1-0', '0-1', '1/2-1/2'].includes(game.headers.Result);
    playMoveSound(soundedMove, ended, position > lastRenderedPosition);
    lastRenderedPosition = position;
  }
  document.body.classList.toggle('preview-active', Boolean(linePreview));
  const focusedSquare = manualMode && !linePreview ? document.activeElement?.closest('.square')?.dataset.square : null;
  grid.replaceChildren();

  const isPreview = Boolean(linePreview);
  const previewStep = isPreview && linePreview.stepIndex > 0 ? linePreview.line.steps[linePreview.stepIndex - 1] : null;
  const previewNextStep = isPreview && linePreview.stepIndex < linePreview.line.steps.length ? linePreview.line.steps[linePreview.stepIndex] : null;
  const currentFen = isPreview
    ? (previewStep ? previewStep.fenAfter : linePreview.line.startFen)
    : (manualMode ? manualSession.fen : (game ? game.fens[position] : START_FEN));
  grid.dataset.fen = currentFen;
  grid.dataset.orientation = flipped ? 'black' : 'white';
  const displayedPosition = manualMode ? manualSession.cursor : position;
  const displayedMoves = manualMode ? manualSession.moves : (game?.moves || []);
  let manualBoard = null;
  if (!isPreview && manualMode && manualSession) { try { manualBoard = manualSession.board(); } catch (e) { console.warn(e); } }
  const legalTargets = !isPreview && manualMode && selectedSquare && manualSession ? (() => { try { return manualSession.legalMoves(selectedSquare) || []; } catch { return []; } })() : [];
  const info = !isPreview && !manualMode && position > 0 ? analyses?.moves[position - 1] : null;
  const alternative = info?.best && info.best !== info.uci && /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(info.best) ? info.best : null;
  const hint = !isPreview && currentHint?.fen === currentFen ? currentHint : null;
  const fen = currentFen;
  const last = isPreview
    ? previewStep
    : (manualMode ? manualSession.lastMove : (game && position > 0 ? game.moves[position - 1] : null));
  // Keep the played position visible. The arrow shows the alternative's original
  // source and destination without moving a piece or rewinding the board.
  const arrow = isPreview
    ? (previewNextStep ? { from: previewNextStep.from, to: previewNextStep.to } : (previewStep ? { from: previewStep.from, to: previewStep.to } : null))
    : (hint || (alternative ? { from: alternative.slice(0, 2), to: alternative.slice(2, 4) } : null));
  const cells = boardCells(fen);
  const view = flipped ? [...cells].reverse() : cells;

  view.forEach((entry, i) => {
    const sq = document.createElement('div');
    sq.className = `square ${(entry.r + entry.c) % 2 === 0 ? 'light' : 'dark'}`;
    sq.dataset.square = entry.square;
    const currentTurn = currentFen.split(' ')[1] || 'w';
    sq.setAttribute('role', 'button'); sq.tabIndex = 0;
    sq.setAttribute('aria-label', entry.square + (entry.piece ? ` ${entry.piece.color === 'w' ? 'أبيض' : 'أسود'}` : ' فارغ'));
    if (manualMode && !isPreview) {
      if (selectedSquare === entry.square) sq.classList.add('manual-selected');
      if (legalTargets.some(move => move.to === entry.square)) sq.classList.add(entry.piece ? 'manual-capture-target' : 'manual-legal-target');
    }
    sq.addEventListener('click', () => {
      if (isPreview) return;
      if (!manualMode) {
        if (entry.piece && entry.piece.color === currentTurn) {
          enterManualMode(false);
          selectManualSquare(entry.square);
        }
      } else {
        selectManualSquare(entry.square);
      }
    });
    sq.addEventListener('keydown', event => {
      if (isPreview) return;
      if (['Enter', ' '].includes(event.key)) {
        event.preventDefault(); event.stopPropagation();
        if (!manualMode) {
          if (entry.piece && entry.piece.color === currentTurn) {
            enterManualMode(false);
            selectManualSquare(entry.square);
          }
        } else {
          selectManualSquare(entry.square);
        }
      }
    });
    sq.addEventListener('dragover', event => event.preventDefault());
    sq.addEventListener('drop', event => {
      event.preventDefault(); manualDragTime = Date.now();
      if (isPreview) return;
      const from = event.dataTransfer.getData('text/plain');
      if (/^[a-h][1-8]$/.test(from)) {
        if (!manualMode) enterManualMode(false);
        chooseManualDestination(from, entry.square);
      }
    });

    if (last && (last.from === entry.square || last.to === entry.square)) {
      sq.classList.add('last-move');
    }
    if (entry.isCheckedKing) {
      sq.classList.add('check');
    }

    // Best move hint highlights
    if (arrow) {
      if (entry.square === arrow.from) sq.classList.add('hint-from');
      if (entry.square === arrow.to) sq.classList.add('hint-to');
    }

    const file = flipped ? 'hgfedcba'[i % 8] : 'abcdefgh'[i % 8];
    const rank = flipped ? (1 + Math.floor(i / 8)) : (8 - Math.floor(i / 8));

    if (i % 8 === 0) {
      const axis = document.createElement('span');
      axis.className = 'rank-label';
      axis.textContent = rank;
      sq.appendChild(axis);
    }
    if (i >= 56) {
      const axis = document.createElement('span');
      axis.className = 'file-label';
      axis.textContent = file;
      sq.appendChild(axis);
    }

    // Render Chess.com style vector piece SVG (Large & Crisp - 95%)
    if (entry.piece) {
      const svgCode = getPieceSvg(entry.piece.color, entry.piece.type);
      if (svgCode) {
        const pieceWrap = document.createElement('div');
        pieceWrap.className = 'piece-svg-wrap';
        pieceWrap.dataset.piece = entry.piece.color + entry.piece.type;
        pieceWrap.innerHTML = svgCode;
        const isTurnPiece = !isPreview && (manualMode && manualBoard
          ? (entry.piece.color === manualBoard.turn?.() && !manualBoard.isGameOver?.() && (!recordingMode || recordingSession.canPlay))
          : (entry.piece.color === currentTurn));
        if (isTurnPiece) {
          pieceWrap.draggable = true;
          pieceWrap.addEventListener('dragstart', event => {
            if (!manualMode) enterManualMode(false);
            selectedSquare = entry.square;
            event.dataTransfer.setData('text/plain', entry.square);
            event.dataTransfer.effectAllowed = 'move';
          });
          pieceWrap.addEventListener('dragend', () => { manualDragTime = Date.now(); });
        }
        sq.appendChild(pieceWrap);
      }
    }

    // Move classification badge on the target square of the last move (Chess.com style)
    const activeMove = isPreview ? null : (manualMode ? manualSession?.lastMove : (analyses && position > 0 ? analyses.moves[position - 1] : null));
    if (last && last.to === entry.square && activeMove && activeMove.category) {
      const catMeta = LABELS.find(x => x[0] === activeMove.category);
      const svgIcon = getMoveBadgeSvg(activeMove.category);
      if (svgIcon) {
        const badge = document.createElement('div');
        badge.className = `square-badge badge-${activeMove.category}`;
        badge.innerHTML = svgIcon;
        badge.title = `${catMeta ? catMeta[1] : activeMove.category}${activeMove.accuracy != null ? ` (${Math.round(activeMove.accuracy)}%)` : ''}`;
        sq.appendChild(badge);
      }
    }

    grid.appendChild(sq);
  });

  if (focusedSquare) grid.querySelector(`[data-square="${focusedSquare}"]`)?.focus({ preventScroll: true });
  if (arrow) drawMoveArrow(grid, arrow.from, arrow.to);
  byId('move-counter').textContent = `${fullMoveCount(displayedPosition)} / ${fullMoveCount(displayedMoves.length)}`;

  let descHtml = 'بداية المباراة';
  if (displayedPosition > 0) {
    const m = displayedMoves[displayedPosition - 1];
    const moveLabel = `${Number(m.before.split(' ')[5])}${m.color === 'w' ? '.' : '...'} ${m.san}`;
    descHtml = ltr(moveLabel);
    const info = manualMode ? (m.category ? { category: m.category, accuracy: m.accuracy, winLoss: m.winLoss } : null) : analyses?.moves[position - 1];
    if (info) {
      const lbl = LABELS.find(x => x[0] === info.category);
      descHtml += ` · ${escapeHtml(lbl?.[1] || '')} · دقة ${ltr(`${formatNum(info.accuracy)}%`)}`;
      if (info.best && info.best !== info.uci && info.bestSan) {
        descHtml += ` · المحرك يفضّل ${ltr(`${info.bestSan} (${info.best})`)}`;
      } else if (info.best && info.best !== info.uci) {
        descHtml += ` · المحرك يفضّل ${ltr(info.best)}`;
      }
    }
  }
  byId('move-description').innerHTML = descHtml;

  // Update evaluation bar for current position
  let matedResult = null;
  let isTerminalPosition = false;
  try {
    const terminalBoard = manualMode ? manualBoard : new Chess(fen);
    if (terminalBoard) {
      isTerminalPosition = terminalBoard.isGameOver();
      if (terminalBoard.isCheckmate()) matedResult = terminalBoard.turn() === 'w' ? '0-1' : '1-0';
    }
  } catch {}
  const curEval = manualMode ? (manualEvaluation?.cpWhite ?? null) : (analyses?.evals?.[position]?.cpWhite ?? (hint ? hint.cp : 0));
  updateEvalBar(curEval, matedResult);

  // Update hint banner
  const hintBanner = byId('hint-banner');
  if (hintBanner) {
    if (currentHint && currentHint.fen === fen) {
      hintBanner.hidden = false;
      hintBanner.innerHTML = currentHint.text;
    } else {
      hintBanner.hidden = true;
      hintBanner.textContent = '';
    }
  }

  byId('first-btn').disabled = isPreview ? linePreview.stepIndex <= 0 : displayedPosition === 0;
  byId('prev-btn').disabled = isPreview ? linePreview.stepIndex <= 0 : displayedPosition === 0;
  byId('next-btn').disabled = isPreview ? linePreview.stepIndex >= linePreview.line.steps.length : displayedPosition === displayedMoves.length;
  byId('last-btn').disabled = isPreview ? linePreview.stepIndex >= linePreview.line.steps.length : displayedPosition === displayedMoves.length;
  byId('hint-btn').disabled = isPreview || isTerminalPosition || resettingBoard || recordingMode || analysisRunning || hintRunning;
  if (manualMode) {
    if (!manualEvaluation && !matedResult) byId('eval-bar-score').textContent = '…';
    renderManualSummary();
  } else {
    renderReviewCoach();
  }
  renderPreviewBanner();
}

function renderMoves() {
  const root = byId('moves-list');
  root.replaceChildren();
  const displayedMoves = manualMode ? manualSession.moves : game?.moves;
  const activePosition = manualMode ? manualSession.cursor : position;
  if (!displayedMoves?.length) {
    root.innerHTML = `<div class="empty-moves">${manualMode ? 'حرّك قطعة على الرقعة لإضافة أول نقلة.' : 'لنبدأ بإدخال مباراتك.'}</div>`;
    return;
  }

  for (let i = 0; i < displayedMoves.length; i += 2) {
    const row = document.createElement('div');
    row.className = 'move-row';
    const num = document.createElement('span');
    num.className = 'move-number';
    num.textContent = `${Math.floor(i / 2) + 1}.`;
    row.appendChild(num);

    for (let j = i; j < Math.min(i + 2, displayedMoves.length); j++) {
      const m = displayedMoves[j];
      const info = manualMode ? (m.category ? { category: m.category, accuracy: m.accuracy, winLoss: m.winLoss } : null) : analyses?.moves[j];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'move-chip' + (activePosition === j + 1 ? ' active' : '');
      btn.title = info
        ? `دقة تقديرية ${formatNum(info.accuracy)}% · انخفاض فرص الفوز ${formatNum(info.winLoss)} نقطة مئوية`
        : 'انقر لعرض هذه النقلة';

      btn.addEventListener('click', () => {
        if (manualMode) { navigateManual(j + 1); return; }
        position = j + 1;
        renderBoard();
        updateActiveMove();
        renderChart();
      });

      const label = document.createElement('span');
      label.textContent = m.san;
      btn.appendChild(label);

      if (info) {
        const lbl = LABELS.find(x => x[0] === info.category);
        if (lbl) {
          const marker = document.createElement('b');
          marker.className = 'move-mark';
          marker.style.color = lbl[3];
          marker.textContent = lbl[2];
          btn.appendChild(marker);
          btn.title = `${lbl[1]} · دقة ${formatNum(info.accuracy)}% · انخفاض فرص الفوز ${formatNum(info.winLoss)} نقطة مئوية`;
        }
      }
      row.appendChild(btn);
    }
    root.appendChild(row);
  }

  updateActiveMove();
}

// Internal-Only Scroll for Move List: NEVER Scrolls the Outer Window
function updateActiveMove() {
  const root = byId('moves-list');
  if (!root) return;
  const container = root.closest('.tab-content-container');
  const chips = root.querySelectorAll('.move-chip');

  chips.forEach((btn, idx) => {
    const isActive = (manualMode ? manualSession.cursor : position) === idx + 1;
    btn.classList.toggle('active', isActive);
    if (isActive && container) {
      const btnTop = btn.offsetTop;
      const btnBottom = btnTop + btn.offsetHeight;
      const cTop = container.scrollTop;
      const cHeight = container.clientHeight;
      if (btnTop < cTop + 10) {
        container.scrollTop = Math.max(0, btnTop - 10);
      } else if (btnBottom > cTop + cHeight - 10) {
        container.scrollTop = btnBottom - cHeight + 10;
      }
    }
  });
}

function renderStats() {
  const root = byId('stats');
  if (!root) return;
  root.replaceChildren();

  for (const [cat, name, icon, color] of LABELS) {
    const line = document.createElement('div');
    line.className = 'stat-row';

    const w = document.createElement('strong');
    w.className = 'stat-count-w';
    w.textContent = analyses ? String(analyses.counts.w[cat] ?? 0) : '—';
    if (analyses && (analyses.counts.w[cat] ?? 0) > 0) w.style.color = color;

    const center = document.createElement('div');
    center.className = 'stat-badge-center';

    const badge = document.createElement('span');
    badge.className = `stat-circle-icon badge-${cat}`;
    badge.textContent = icon;
    badge.style.background = color;

    const title = document.createElement('span');
    title.className = 'stat-type-title';
    title.textContent = name;

    center.append(badge, title);

    const b = document.createElement('strong');
    b.className = 'stat-count-b';
    b.textContent = analyses ? String(analyses.counts.b[cat] ?? 0) : '—';
    if (analyses && (analyses.counts.b[cat] ?? 0) > 0) b.style.color = color;

    line.append(w, center, b);
    root.appendChild(line);
  }
}

function renderChart() {
  if (manualMode) return;
  const wrap = byId('chart-wrap');
  if (!analyses?.evals?.length) return;
  const values = analyses.evals.map(e => e.cpWhite);
  const width = Math.max(200, Math.round(wrap.clientWidth));
  const height = 74, pad = 5, mid = height / 2;
  const usable = width - pad * 2;
  const x = i => pad + usable * i / Math.max(1, values.length - 1);
  const y = cp => mid - (mid - pad) * Math.tanh(cp / 320);
  const points = values.map((value, i) => `${x(i).toFixed(2)},${y(value).toFixed(2)}`);
  const boundary = points.map((point, i) => `${i ? 'L' : 'M'}${point}`).join(' ');
  // White's share fills down to the bottom, with Black's share above it.
  const area = `${boundary} L${width},${y(values.at(-1)).toFixed(2)} L${width},${height} L0,${height} L0,${y(values[0]).toFixed(2)}Z`;
  const step = Math.max(1, Math.ceil(analyses.moves.length / 75));
  const markers = analyses.moves.map((move, i) => {
    const important = ['blunder', 'mistake', 'miss', 'brilliant', 'great'].includes(move.category);
    if (i % step && i !== position - 1 && !important) return '';
    const meta = LABELS.find(label => label[0] === move.category);
    return `<circle cx="${x(i + 1)}" cy="${y(values[i + 1])}" r="3.5" fill="${meta?.[3] || '#99968f'}"><title>${Math.floor(i / 2) + 1}${move.color === 'w' ? '.' : '...'} ${move.san}: ${meta?.[1] || ''}</title></circle>`;
  }).join('');

  // Keep this SVG mounted while dragging so pointer capture remains intact.
  let svg = wrap.querySelector('.eval-chart');
  if (!svg) {
    svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('eval-chart');
    wrap.replaceChildren(svg);
  }
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('role', 'img');
  svg.setAttribute('tabindex', '0');
  svg.setAttribute('aria-label', `منحنى تقييم المباراة: الأبيض أسفل المنحنى والأسود أعلاه. النقلة ${fullMoveCount(position)} من ${fullMoveCount(values.length - 1)}. انقر أو اسحب أو استخدم مفاتيح الأسهم للتنقل.`);
  svg.innerHTML = `
    <path d="${area}" fill="#fff"/>
    <line x1="0" y1="${mid}" x2="${width}" y2="${mid}" stroke="#ffffff" stroke-opacity=".19" stroke-width="1.4"/>
    ${markers}
    <line x1="${x(position)}" y1="0" x2="${x(position)}" y2="${height}" stroke="#c7c4bd" stroke-width="1" stroke-opacity=".42"/>
    <g class="chart-tooltip" visibility="hidden" pointer-events="none">
      <rect x="-25" y="-19" width="50" height="18" rx="3" fill="#242320"/>
      <text x="0" y="-6" text-anchor="middle" fill="#fff" font-size="11" font-family="system-ui" font-weight="700"></text>
    </g>`;

  const indexAt = clientX => {
    const rect = svg.getBoundingClientRect();
    const plotX = (clientX - rect.left) * width / rect.width;
    return Math.round(clamp((plotX - pad) / usable, 0, 1) * (values.length - 1));
  };
  const jumpTo = index => {
    if (position === index) return;
    position = index;
    currentHint = null;
    renderBoard();
    updateActiveMove();
    renderChart();
  };
  const showTooltip = index => {
    const value = values[index];
    const text = Math.abs(value) >= 9000 ? (value > 0 ? 'M' : '−M')
      : `${value >= 0 ? '+' : ''}${(value / 100).toFixed(1)}`;
    const tooltip = svg.querySelector('.chart-tooltip');
    tooltip.setAttribute('transform', `translate(${clamp(x(index), 27, width - 27)},${clamp(y(value), 22, height - 3)})`);
    tooltip.setAttribute('visibility', 'visible');
    tooltip.querySelector('text').textContent = text;
  };
  svg.onpointerdown = event => {
    if (event.button !== 0) return;
    event.preventDefault();
    svg.focus({ preventScroll: true });
    svg.setPointerCapture(event.pointerId);
    jumpTo(indexAt(event.clientX));
  };
  svg.onpointermove = event => {
    const index = indexAt(event.clientX);
    if (svg.hasPointerCapture(event.pointerId)) jumpTo(index);
    showTooltip(index);
  };
  svg.onpointerup = event => {
    if (svg.hasPointerCapture(event.pointerId)) {
      jumpTo(indexAt(event.clientX));
      svg.releasePointerCapture(event.pointerId);
    }
  };
  svg.onpointercancel = event => {
    if (svg.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId);
  };
  svg.onpointerleave = () => svg.querySelector('.chart-tooltip').setAttribute('visibility', 'hidden');
  svg.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? values.length - 1
      : clamp(position + (event.key === 'ArrowRight' ? 1 : -1), 0, values.length - 1);
    jumpTo(next);
    showTooltip(next);
  };
}

function renderAll() {
  renderBoard();
  renderMoves();
  renderStats();
  renderChart();
}

function waitForEngine(target, command, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('لم يستجب محرك Stockfish. تأكد أن ملفات المحرك موجودة على الخادم وتم تشغيل خادم محلي.'));
    }, timeoutMs);

    const listener = e => {
      for (const line of String(e.data || '').split(/\r?\n/)) {
        if (target(line)) {
          cleanup();
          resolve(line);
          return;
        }
      }
    };

    const cleanup = () => {
      clearTimeout(timeout);
      worker?.removeEventListener('message', listener);
    };

    worker.addEventListener('message', listener);
    worker.postMessage(command);
  });
}

async function ensureEngine() {
  if (readyPromise) return readyPromise;
  setEngineState('busy', 'جارٍ تهيئة المحرك…');
  readyPromise = (async () => {
    const workerUrl = new URL('./engine/stockfish-19-lite-single.js', window.location.href);
    const wasmUrl = new URL('./engine/stockfish-19-lite-single.wasm', window.location.href);
    worker = new Worker(`${workerUrl.href}#${encodeURIComponent(wasmUrl.href)}`);

    let engineFailed = false;
    worker.onerror = (err) => {
      engineFailed = true;
      console.error('Stockfish Worker Error:', err);
      setEngineState('error', 'تعطل المحرك');
      try { worker?.terminate(); } catch {}
      worker = null;
      readyPromise = null;
      searchRunning = false;
      status('حدث خطأ في محرك Stockfish. ستتم إعادة تشغيله تلقائياً عند المحاولة التالية.', 'error');
    };

    await waitForEngine(s => s.includes('uciok'), 'uci', 45000);
    if (engineFailed) throw new Error('فشل محرك Stockfish أثناء التهيئة.');
    await waitForEngine(s => s.includes('readyok'), 'isready', 15000);
    worker.postMessage('setoption name Hash value 16');
    worker.postMessage('ucinewgame');
    setEngineState('ready', 'STOCKFISH 19');
  })();

  try {
    await readyPromise;
  } catch (err) {
    worker?.terminate();
    worker = null;
    readyPromise = null;
    setEngineState('error', 'تعطل المحرك');
    throw err;
  }
}

function analyzePosition(fen, depth, { multiPv = 1, searchMove = null, positionCommand = null } = {}) {
  if (searchRunning) return Promise.reject(new Error('المحرك مشغول بتحليل آخر.'));
  const board = new Chess(fen);
  if (board.isCheckmate() || board.isDraw()) {
    return Promise.resolve({ cpWhite: board.isCheckmate() ? (board.turn() === 'w' ? -10000 : 10000) : 0,
      best: '(none)', bestSan: null, depth, lines: [] });
  }
  searchRunning = true;
  return new Promise((resolve, reject) => {
    const lines = new Map();
    const cleanup = () => {
      clearTimeout(timeout);
      worker?.removeEventListener('message', listener);
      searchRunning = false;
    };
    const timeout = setTimeout(() => {
      cleanup();
      // A terminated search cannot leak a late bestmove into the next search.
      worker?.terminate(); worker = null; readyPromise = null;
      reject(new Error('انتهى وقت التحليل. جرّب العمق السريع أو مباراة أقصر.'));
    }, 120000);
    const listener = event => {
      for (const line of String(event.data || '').split(/\r?\n/)) {
        const parsed = parseEngineLine(line, fen);
        if (parsed) {
          const old = lines.get(parsed.multiPv);
          if (!old || parsed.depth >= old.depth) lines.set(parsed.multiPv, parsed);
        }
        if (line.startsWith('bestmove ')) {
          const best = line.split(/\s+/)[1];
          const primary = [...lines.values()].find(item => item.best === best);
          cleanup();
          if (!primary || !Number.isFinite(primary.cpWhite)) {
            reject(new Error('لم يعُد المحرك بتقييم موثوق لهذه الوضعية. أعد التحليل.'));
            return;
          }
          const complete = [...lines.values()].filter(item => item.depth === primary.depth);
          resolve({ ...primary, best, bestSan: uciToSan(fen, best), lines: complete });
          return;
        }
      }
    };
    worker.addEventListener('message', listener);
    worker.postMessage(`setoption name MultiPV value ${multiPv}`);
    worker.postMessage(positionCommand || `position fen ${fen}`);
    worker.postMessage(`go depth ${depth}${searchMove ? ` searchmoves ${searchMove}` : ''}`);
  });
}

// Interactive Best Move Calculation for Current Position
async function showBestMoveHint() {
  if (recordingMode || resettingBoard) return;
  if (manualMode) {
    manualShowBest = true;
    evaluateManualPosition();
    return;
  }
  if (!game || analysisRunning || hintRunning) return;
  currentHint = null;
  renderBoard();
  const fen = game.fens[position];
  const board = new Chess(fen);
  if (board.isGameOver()) {
    status('المباراة منتهية في هذه الوضعية.', 'info');
    return;
  }

  const hintRun = runId;
  hintRunning = true;
  byId('hint-btn').disabled = true;
  byId('analyze-btn').disabled = true;
  byId('manual-toggle').disabled = true;
  const turnName = board.turn() === 'w' ? 'الأبيض' : 'الأسود';
  const hintBanner = byId('hint-banner');
  if (hintBanner) {
    hintBanner.hidden = false;
    hintBanner.textContent = `💡 جارٍ حساب أفضل نقلة لـ ${turnName} عبر Stockfish 19…`;
  }

  try {
    await ensureEngine();
    const depth = Number(byId('depth-select').value) || 16;
    if (hintRun !== runId || manualMode) return;
    const res = await analyzePosition(fen, depth);
    if (hintRun !== runId || manualMode) return;

    if (res.best && res.best !== '(none)') {
      const from = res.best.slice(0, 2);
      const to = res.best.slice(2, 4);
      const san = res.bestSan || res.best;
      const evalText = res.cpWhite !== null
        ? (res.cpWhite > 0 ? `+${(res.cpWhite / 100).toFixed(1)}` : `${(res.cpWhite / 100).toFixed(1)}`)
        : '';

      currentHint = {
        fen,
        uci: res.best,
        from,
        to,
        san,
        cp: res.cpWhite,
        text: `💡 أفضل نقلة لـ ${turnName}: <strong>${san}</strong> (${from} → ${to}) ${evalText ? `· التقييم: ${evalText}` : ''}`
      };

      updateEvalBar(res.cpWhite);
      renderBoard();
      status(`أفضل نقلة لـ ${turnName}: ${san} (${from} إلى ${to})`, 'success');
    } else {
      if (hintBanner) hintBanner.textContent = 'لا توجد نقلات قانونية متاحة.';
    }
  } catch (err) {
    if (hintRun === runId && hintBanner) hintBanner.textContent = 'تعذر حساب أفضل نقلة: ' + err.message;
  } finally {
    if (hintRun !== runId) return;
    hintRunning = false;
    byId('hint-btn').disabled = false;
    byId('analyze-btn').disabled = false;
    byId('manual-toggle').disabled = false;
  }
}

function aggregateAccuracy(moves, evals, color) {
  const own = moves.filter(m => m.color === color);
  if (!own.length) return null;
  const accs = own.map(m => m.accuracy);
  const harmonic = own.length / accs.reduce((sum, x) => sum + 1 / Math.max(1, x), 0);
  const windowSize = clamp(Math.round(moves.length / 10), 2, 8);
  const volatility = own.map(m => {
    const around = evals.slice(Math.max(0, m.index - windowSize + 1), Math.min(evals.length, m.index + windowSize + 1)).map(e => winChance(e.cpWhite));
    const avg = around.reduce((a, b) => a + b, 0) / around.length;
    return clamp(Math.sqrt(around.reduce((a, b) => a + (b - avg) ** 2, 0) / around.length), 0.5, 12);
  });
  const weights = volatility.reduce((a, b) => a + b, 0);
  const weighted = accs.reduce((sum, a, i) => sum + a * volatility[i], 0) / weights;
  return clamp((harmonic + weighted) / 2, 0, 100);
}

function buildResult(evals, playedScores) {
  const counts = {
    w: Object.fromEntries(LABELS.map(([k]) => [k, 0])),
    b: Object.fromEntries(LABELS.map(([k]) => [k, 0]))
  };

  const moves = game.moves.map((m, i) => {
    const uci = toUci(m);
    const best = evals[i];
    const second = best.lines.find(line => line.best !== best.best) || null;
    const classification = classifyMove({ move: m, best, played: playedScores[i], second, previous: i ? evals[i - 1] : null });
    const { category, cpLoss } = classification;
    counts[m.color][category]++;
    return {
      index: i,
      color: m.color,
      san: m.san,
      uci,
      category,
      cpLoss,
      accuracy: classification.accuracy,
      winLoss: classification.winLoss,
      best: evals[i].best,
      bestSan: evals[i].bestSan
    };
  });

  return {
    moves,
    evals,
    counts,
    white: aggregateAccuracy(moves, evals, 'w'),
    black: aggregateAccuracy(moves, evals, 'b')
  };
}

function displayResults() {
  for (const [word, code] of [['white', 'white'], ['black', 'black']]) {
    const score = analyses?.[word];
    byId(`${code}-accuracy`).innerHTML = `${formatNum(score)}<small>%</small>`;
    byId(`${code}-mini-score`).textContent = `${formatNum(score)}%`;
    const moveCnt = game.moves.filter(m => m.color === (code === 'white' ? 'w' : 'b')).length;
    byId(`${code}-accuracy-sub`).textContent = `${formatMovesCount(moveCnt)} محلّلة`;
    byId(`${code}-meter`).style.width = Number.isFinite(score) ? `${score}%` : '0%';
  }

  const diff = (analyses.white ?? 0) - (analyses.black ?? 0);
  const winner = diff > 0 ? (game.headers.White || 'الأبيض') : (game.headers.Black || 'الأسود');
  const lead = Math.abs(diff);
  const alertCount = (analyses.counts.w.blunder || 0) + (analyses.counts.b.blunder || 0) +
                     (analyses.counts.w.mistake || 0) + (analyses.counts.b.mistake || 0);

  gameReviewSummary = lead < 2
    ? 'مباراة متقاربة جداً في الدقة! تصفّح النقلات الملوّنة لتعرف أين تحولت الأفضلية في اللحظات الحاسمة.'
    : `كانت دقة ${winner} أعلى بفارق ${lead.toFixed(1)} نقطة مئوية. ${alertCount ? `وجدنا ${alertCount} خطأ أو هفوة تستحق المراجعة.` : 'لم تظهر أخطاء أو هفوات فادحة.'} انقر على أي نقلة لمعرفة التفاصيل.`;
  byId('coach-bubble').textContent = gameReviewSummary;

  renderAll();
}

function setAnalyzing(active) {
  analysisRunning = active;
  byId('recording-toggle').disabled = active;
  byId('recording-history-new').disabled = active;
  if (reviewingRecording || recordingMode) renderRecordingPanel();
  byId('manual-toggle').disabled = active;
  byId('hint-btn').disabled = active;
  byId('open-pgn-btn').disabled = active;
  byId('pgn-modal-file').disabled = active;
  byId('depth-select').disabled = active;
  byId('analyze-btn').hidden = active;
  byId('cancel-btn').hidden = !active;
  byId('cancel-btn').disabled = false;
  byId('load-btn').disabled = active;
  byId('demo-btn').disabled = active;
  byId('pgn-file').disabled = active;
  byId('progress-wrap').hidden = !active;
}

function updateProgress(done, total) {
  const pct = Math.round(done / total * 100);
  const totalMoves = fullMoveCount(total - 1);
  byId('progress-text').textContent = `تحليل النقلة ${Math.min(totalMoves, fullMoveCount(done))} من ${totalMoves}`;
  byId('progress-value').textContent = `${pct}%`;
  byId('progress-bar').style.width = `${pct}%`;
}

async function startAnalysis() {
  if (manualMode || manualSearchActive || analysisRunning || hintRunning || searchRunning) return;
  const text = byId('pgn-text').value.trim();
  if (!text) {
    status('أدخل نص PGN صحيحاً أولاً.', 'error');
    openModal();
    return;
  }

  if (!game || text !== currentPgn) {
    try {
      loadGame(text);
    } catch (err) {
      status('PGN غير صحيح: ' + err.message, 'error');
      openModal();
      return;
    }
  }

  const gameSnapshot = game;
  const id = ++runId;
  abortRequested = false;
  const depth = Number(byId('depth-select').value);

  setAnalyzing(true);
  updateProgress(0, gameSnapshot.fens.length);
  status('يتم الآن تجهيز محرك Stockfish 19 داخل المتصفح…');

  try {
    await ensureEngine();
    if (abortRequested || id !== runId) return;

    worker.postMessage('ucinewgame');
    const evals = [];
    const playedScores = [];
    const uciMoves = gameSnapshot.moves.map(toUci);

    for (let i = 0; i < gameSnapshot.fens.length; i++) {
      if (abortRequested || id !== runId) break;
      const turnName = gameSnapshot.fens[i].split(' ')[1] === 'w' ? 'الأبيض' : 'الأسود';
      const moveNum = Math.floor(i / 2) + 1;
      status(i < gameSnapshot.moves.length
        ? `جارٍ تحليل النقلة ${moveNum} من ${fullMoveCount(gameSnapshot.moves.length)} (${turnName}) · العمق ${depth}…`
        : `جارٍ استكمال تقييم الوضعية النهائية · العمق ${depth}…`);
      const history = uciMoves.slice(0, i).join(' ');
      const positionCommand = `position fen ${gameSnapshot.fens[0]}${history ? ` moves ${history}` : ''}`;
      const best = await analyzePosition(gameSnapshot.fens[i], depth, { multiPv: i < uciMoves.length ? 2 : 1, positionCommand });
      evals.push(best);
      if (abortRequested || id !== runId) break;
      if (i < uciMoves.length) {
        let played = best.lines.find(line => line.best === uciMoves[i]);
        if (!played) {
          status(`فحص النقلة ${moveNum} (${turnName}) من ${fullMoveCount(uciMoves.length)} ومقارنتها بأفضل البدائل…`);
          played = await analyzePosition(gameSnapshot.fens[i], depth, { searchMove: uciMoves[i], positionCommand });
        }
        playedScores.push(played);
      }
      updateProgress(i + 1, gameSnapshot.fens.length);
      await pause(0);
    }

    if (abortRequested || id !== runId) {
      if (id !== runId) return;
      status('تم إيقاف التحليل. يمكنك إعادة المحاولة في أي وقت.', 'warning');
      return;
    }

    analyses = buildResult(evals, playedScores);
    if (reviewingRecording && recordingSession) saveRecording({ ...analyses,
      evals: analyses.evals.map(({ cpWhite, depth, best, bestSan }) => ({ cpWhite, depth, best, bestSan })) });
    displayResults();
    status(`اكتمل التحليل بنجاح · عدد النقلات: ${fullMoveCount(gameSnapshot.moves.length)} · العمق: ${depth}.`, 'success');
  } catch (err) {
    if (id !== runId) return;
    if (abortRequested) status('تم إيقاف التحليل.', 'warning');
    else { status(err.message || 'حدث خطأ أثناء التحليل.', 'error'); console.error(err); }
  } finally {
    if (id === runId) setAnalyzing(false);
  }
}

function cancelAnalysis() {
  abortRequested = true;
  worker?.postMessage('stop');
  byId('cancel-btn').disabled = true;
  status('جارٍ إيقاف التحليل…', 'warning');
}

// Modal handling
const modal = byId('pgn-modal');
function openModal() {
  if (typeof modal.showModal === 'function') {
    modal.showModal();
  } else {
    modal.setAttribute('open', '');
  }
}

function closeModal() {
  if (typeof modal.close === 'function') {
    modal.close();
  } else {
    modal.removeAttribute('open');
  }
}

byId('open-pgn-btn').addEventListener('click', openModal);
byId('close-pgn-btn').addEventListener('click', closeModal);
modal.addEventListener('click', (e) => {
  if (e.target === modal) closeModal();
});

// Tab Switcher Handling
const tabMovesBtn = byId('tab-moves-btn');
const tabReviewBtn = byId('tab-review-btn');
const paneMoves = byId('pane-moves');
const paneReview = byId('pane-review');

function setTab(tab) {
  if (tab === 'moves') {
    tabMovesBtn.classList.add('active');
    tabMovesBtn.setAttribute('aria-selected', 'true');
    tabReviewBtn.classList.remove('active');
    tabReviewBtn.setAttribute('aria-selected', 'false');
    paneMoves.removeAttribute('hidden');
    paneReview.setAttribute('hidden', '');
    updateActiveMove();
  } else {
    tabReviewBtn.classList.add('active');
    tabReviewBtn.setAttribute('aria-selected', 'true');
    tabMovesBtn.classList.remove('active');
    tabMovesBtn.setAttribute('aria-selected', 'false');
    paneReview.removeAttribute('hidden');
    paneMoves.setAttribute('hidden', '');
  }
}

tabMovesBtn.addEventListener('click', () => setTab('moves'));
tabReviewBtn.addEventListener('click', () => setTab('review'));

// Demo Button
byId('demo-btn').addEventListener('click', () => {
  byId('pgn-text').value = DEMO;
  try {
    loadGame(DEMO);
    closeModal();
  } catch (err) {
    status(err.message, 'error');
  }
});

// Load Button
byId('load-btn').addEventListener('click', () => {
  const text = byId('pgn-text').value.trim();
  if (!text) {
    status('الرجاء إدخال نص PGN.', 'error');
    return;
  }
  try {
    loadGame(text);
    closeModal();
  } catch (err) {
    status('PGN غير صحيح: ' + err.message, 'error');
  }
});

// File Inputs
function handleFileInput(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) {
    status('الملف كبير جداً. الحد الأقصى 2MB.', 'error');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const content = reader.result;
    byId('pgn-text').value = content;
    try {
      loadGame(content);
      closeModal();
    } catch (err) {
      status('PGN غير صحيح: ' + err.message, 'error');
    }
  };
  reader.readAsText(file);
  e.target.value = '';
}

byId('pgn-file').addEventListener('change', handleFileInput);
byId('pgn-modal-file').addEventListener('change', handleFileInput);

async function resetBoardToStart() {
  if (linePreview) exitLinePreview({ goToReturn: false, skipRender: true });
  const homeRun = ++runId;
  resettingBoard = true;
  abortRequested = true;
  manualEvalVersion++;
  clearTimeout(manualEvalTimer); manualEvalTimer = null;
  worker?.postMessage('stop');
  if (recordingSession) saveRecording();
  try { recordingHistory.clearSelection(); } catch {}
  recordingSession = null;
  recordingMode = false; reviewingRecording = false; editorMode = false;
  manualMode = true; manualSession = new ManualSession(START_FEN);
  selectedSquare = null; pendingPromotion = null; currentHint = null;
  manualEvaluation = null; manualShowBest = false; hintRunning = false;
  position = 0; lastRenderedPosition = 0; flipped = false;
  byId('header-flip-btn')?.setAttribute('aria-pressed', 'false');
  byId('editor-bar').hidden = true;
  byId('manual-error').textContent = ''; byId('manual-move-input').value = '';
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  setAnalyzing(false); resetResults(); setManualControls(); setTab('moves'); renderAll();
  setToolsOpen(false);
  status('رقعة البداية جاهزة. مبارياتك السابقة محفوظة في السجل.', 'success');
  while (searchRunning || manualSearchActive) {
    await pause(30);
    if (homeRun !== runId) return;
    if (recordingMode || !manualMode || editorMode) {
      resettingBoard = false; setManualControls(); return;
    }
  }
  if (homeRun !== runId) return;
  resettingBoard = false; setManualControls();
  if (manualMode && !recordingMode && !editorMode) requestManualEvaluation();
}
byId('home-btn').addEventListener('click', () => { void resetBoardToStart(); });
byId('pgn-upload-tool').addEventListener('keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); byId('pgn-file').click(); }
});

function setToolsOpen(open) {
  document.body.classList.toggle('tools-open', open);
  byId('tools-toggle').setAttribute('aria-expanded', String(open));
  if (!open && matchMedia('(max-width: 700px)').matches) byId('tools-toggle').focus();
}
byId('tools-toggle').addEventListener('click', () => setToolsOpen(!document.body.classList.contains('tools-open')));
byId('tools-close').addEventListener('click', () => setToolsOpen(false));
byId('tools-backdrop').addEventListener('click', () => setToolsOpen(false));
byId('action-sidebar').addEventListener('click', event => {
  if (event.target.closest('.sidebar-actions button, .sidebar-actions label')) setToolsOpen(false);
});
window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && document.body.classList.contains('tools-open')) {
    event.preventDefault(); event.stopImmediatePropagation(); setToolsOpen(false);
  }
}, true);

byId('recording-toggle').addEventListener('click', () => recordingMode ? leaveManualMode() : enterRecordingMode());
byId('recording-new').addEventListener('click', newRecording);
byId('recording-history-new').addEventListener('click', newRecording);
byId('recording-history-btn').addEventListener('click', () => {
  renderRecordingHistory(); byId('recording-history-dialog').showModal();
});
byId('recording-history-close').addEventListener('click', () => byId('recording-history-dialog').close());
byId('recording-download').addEventListener('click', () => downloadRecording());
byId('recording-review').addEventListener('click', () => { void reviewRecording(true); });
byId('recording-undo').addEventListener('click', () => {
  if (analysisRunning || !recordingSession?.moves.length) return;
  recordingSession.undo();
  enterRecordingMode();
});
byId('recording-resume').addEventListener('click', () => {
  if (analysisRunning || !recordingSession) return;
  try { recordingSession.resume(); enterRecordingMode(); }
  catch (error) { byId('recording-error').textContent = error.message; }
});
for (const id of ['recording-title', 'recording-white', 'recording-black']) byId(id).addEventListener('change', syncRecordingNames);
byId('recording-move-form').addEventListener('submit', event => {
  event.preventDefault(); playManualMove(byId('recording-move-input').value);
});
byId('recording-finish').addEventListener('click', () => {
  if (!recordingMode || !recordingSession?.moves.length || recordingSession.finished) return;
  byId('recording-result').value = '';
  byId('recording-finish-dialog').showModal();
});
byId('recording-finish-cancel').addEventListener('click', () => byId('recording-finish-dialog').close());
byId('recording-finish-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!recordingMode || !recordingSession) return;
  try {
    recordingSession.finish(byId('recording-result').value);
    void soundPlayer.play('end');
    saveRecording();
    byId('recording-finish-dialog').close();
    void reviewRecording();
  } catch (error) { byId('recording-error').textContent = error.message; }
});

byId('manual-toggle').addEventListener('click', () => {
  if (manualMode && !recordingMode) {
    if (hasUserGame) leaveManualMode();
    else enterManualMode(true);
  } else {
    enterManualMode();
  }
});
byId('manual-new').addEventListener('click', () => enterManualMode(true));
byId('manual-exit').addEventListener('click', () => { if (hasUserGame) leaveManualMode(); });

// Clear board and editor triggers
byId('header-camera-btn')?.addEventListener('click', () => {
  if (screenshotApi) {
    screenshotApi.openCamera();
  } else {
    const sm = byId('screenshot-modal');
    if (sm && !sm.open) sm.showModal();
  }
});
byId('header-new-game-btn')?.addEventListener('click', () => { void resetBoardToStart(); });
byId('header-flip-btn')?.addEventListener('click', () => {
  flipped = !flipped;
  byId('header-flip-btn')?.setAttribute('aria-pressed', String(flipped));
  byId('editor-flip-btn')?.setAttribute('aria-pressed', String(flipped));
  renderBoard();
});
byId('header-clear-btn')?.addEventListener('click', () => openBoardEditor(true));
byId('header-editor-btn')?.addEventListener('click', () => openBoardEditor(false));
byId('manual-move-form').addEventListener('submit', event => {
  event.preventDefault(); playManualMove(byId('manual-move-input').value);
});
byId('depth-select').addEventListener('change', () => { if (manualMode) requestManualEvaluation(); });
byId('promotion-cancel').addEventListener('click', () => { pendingPromotion = null; byId('promotion-dialog').close(); });
byId('promotion-dialog').addEventListener('cancel', () => { pendingPromotion = null; });

// Action buttons
byId('analyze-btn').addEventListener('click', startAnalysis);
byId('cancel-btn').addEventListener('click', cancelAnalysis);
byId('hint-btn').addEventListener('click', showBestMoveHint);
byId('sound-toggle').addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  soundPlayer.setEnabled(soundEnabled);
  try { localStorage.setItem('chess-insight-sound', soundEnabled ? 'on' : 'off'); } catch {}
  updateSoundControl();
  if (soundEnabled) playMoveSound();
});
updateSoundControl();


// Preview proof-line controls
byId('preview-prev-btn')?.addEventListener('click', () => stepLinePreview(-1));
byId('preview-next-btn')?.addEventListener('click', () => stepLinePreview(1));
byId('preview-play-btn')?.addEventListener('click', () => {
  if (!linePreview) return;
  if (linePreview.playing) {
    stopLinePreviewTimer();
    renderPreviewBanner();
    if (manualMode) renderManualCoach();
    else renderReviewCoach();
  } else {
    if (linePreview.stepIndex >= linePreview.line.steps.length) linePreview.stepIndex = 0;
    linePreview.playing = true;
    renderBoard();
    renderPreviewBanner();
    scheduleNextPreviewStep();
  }
});
byId('preview-return-btn')?.addEventListener('click', () => exitLinePreview({ goToReturn: true }));

byId('first-btn').addEventListener('click', () => {
  if (linePreview) { stepLinePreview(-linePreview.stepIndex); return; }
  if (manualMode) { navigateManual(0); return; }
  position = 0;
  currentHint = null;
  renderBoard();
  updateActiveMove();
  renderChart();
});

byId('prev-btn').addEventListener('click', () => {
  if (linePreview) { stepLinePreview(-1); return; }
  if (manualMode) { navigateManual(manualSession.cursor - 1); return; }
  position = Math.max(0, position - 1);
  currentHint = null;
  renderBoard();
  updateActiveMove();
  renderChart();
});

byId('next-btn').addEventListener('click', () => {
  if (linePreview) { stepLinePreview(1); return; }
  if (manualMode) { navigateManual(manualSession.cursor + 1); return; }
  position = Math.min(game?.moves.length || 0, position + 1);
  currentHint = null;
  renderBoard();
  updateActiveMove();
  renderChart();
});

byId('last-btn').addEventListener('click', () => {
  if (linePreview) { stepLinePreview(linePreview.line.steps.length - linePreview.stepIndex); return; }
  if (manualMode) { navigateManual(manualSession.moves.length); return; }
  position = game?.moves.length || 0;
  currentHint = null;
  renderBoard();
  updateActiveMove();
  renderChart();
});

byId('flip-btn').addEventListener('click', () => {
  flipped = !flipped;
  byId('header-flip-btn')?.setAttribute('aria-pressed', String(flipped));
  byId('editor-flip-btn')?.setAttribute('aria-pressed', String(flipped));
  renderBoard();
});

// Keyboard Navigation - Intercepts Arrow Keys to Prevent Window Scroll
window.addEventListener('keydown', e => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if (linePreview) {
    if (e.key === 'Escape') { e.preventDefault(); exitLinePreview({ goToReturn: true }); return; }
    if (['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Home') stepLinePreview(-linePreview.stepIndex);
      else if (e.key === 'End') stepLinePreview(linePreview.line.steps.length - linePreview.stepIndex);
      else stepLinePreview(['ArrowRight', 'ArrowDown'].includes(e.key) ? 1 : -1);
      return;
    }
  }
  if (manualMode) {
    if (e.key === 'Escape') { selectedSquare = null; renderBoard(); return; }
    if (['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      e.preventDefault(); e.stopPropagation();
      navigateManual(e.key === 'Home' ? 0 : e.key === 'End' ? manualSession.moves.length
        : manualSession.cursor + (['ArrowRight', 'ArrowDown'].includes(e.key) ? 1 : -1));
    }
    return;
  }
  if (!game) return;

  const navKeys = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End', ' '];
  if (navKeys.includes(e.key)) {
    e.preventDefault();
    e.stopPropagation();
  }

  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
    position = Math.min(game.moves.length, position + 1);
    currentHint = null;
    renderBoard();
    updateActiveMove();
    renderChart();
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
    position = Math.max(0, position - 1);
    currentHint = null;
    renderBoard();
    updateActiveMove();
    renderChart();
  } else if (e.key === 'Home') {
    position = 0;
    currentHint = null;
    renderBoard();
    updateActiveMove();
    renderChart();
  } else if (e.key === 'End') {
    position = game.moves.length;
    currentHint = null;
    renderBoard();
    updateActiveMove();
    renderChart();
  }
}, { passive: false });

// Redraw at the container's real width so dots stay round on every screen.
let chartWidth = 0;
new ResizeObserver(entries => {
  const width = Math.round(entries[0].contentRect.width);
  if (width !== chartWidth) {
    chartWidth = width;
    renderChart();
  }
}).observe(byId('chart-wrap'));

// Startup initialization
initEditorPalette();
byId('pgn-text').value = DEMO;
loadGame(DEMO, { userLoaded: false });
try {
  if (recordingHistory.activeId) recordingSession = recordingHistory.open(recordingHistory.activeId);
} catch { recordingSaveError = 'تعذر استعادة آخر مباراة. يمكنك فتح مباراة أخرى من السجل.'; }
if (recordingSession?.finished && recordingSession.moves.length) void reviewRecording();
else if (recordingSession) enterRecordingMode();
else enterManualMode(true);
// A position shared by the browser extension opens as an editable board.
function loadSharedPosition() {
  try {
    const sharedFen = new URLSearchParams(location.hash.slice(1)).get('fen');
    if (!sharedFen) return;
    const session = new ManualSession(sharedFen);
    if (recordingMode || reviewingRecording) leaveManualMode();
    if (!manualMode) enterManualMode(true);
    if (!manualMode) return status('أوقف التحليل الحالي أولًا لفتح الوضعية المرسلة.', 'error');
    manualSession = session;
    selectedSquare = null; currentHint = null;
    renderBoard(); renderMoves(); requestManualEvaluation();
  } catch { status('تعذر فتح الوضعية المرسلة: صيغة FEN غير صالحة.', 'error'); }
}
loadSharedPosition();
addEventListener('hashchange', loadSharedPosition);



function ensureKingsInFen(fen) {
  try {
    const parts = (fen || '').trim().split(/\s+/);
    let placement = parts[0] || '';
    let turn = parts[1] || 'w';
    let castling = parts[2] || '-';
    let ep = parts[3] || '-';
    const hasWhiteKing = placement.includes('K');
    const hasBlackKing = placement.includes('k');
    if (hasWhiteKing && hasBlackKing) {
      try {
        const c = new Chess(`${placement} ${turn} ${castling} ${ep} 0 1`);
        return c.fen();
      } catch {}
    }
    const rows = placement.split('/');
    let grid = Array(8).fill(null).map(() => Array(8).fill(null));
    for (let r = 0; r < 8; r++) {
      const row = rows[r] || '8';
      let c = 0;
      for (const ch of row) {
        if (/[1-8]/.test(ch)) c += parseInt(ch, 10);
        else if (/[a-zA-Z]/.test(ch) && c < 8) { grid[r][c] = ch; c++; }
      }
    }
    let foundW = false, foundB = false;
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (grid[r][c] === 'K') foundW = true;
        if (grid[r][c] === 'k') foundB = true;
      }
    }
    if (!foundW) {
      if (!grid[7][4]) { grid[7][4] = 'K'; foundW = true; }
      else {
        for (let r = 7; r >= 0 && !foundW; r--) {
          for (let c = 0; c < 8; c++) {
            if (!grid[r][c]) { grid[r][c] = 'K'; foundW = true; break; }
          }
        }
      }
    }
    if (!foundB) {
      if (!grid[0][4]) { grid[0][4] = 'k'; foundB = true; }
      else {
        for (let r = 0; r < 8 && !foundB; r++) {
          for (let c = 0; c < 8; c++) {
            if (!grid[r][c]) { grid[r][c] = 'k'; foundB = true; break; }
          }
        }
      }
    }
    const newPlacement = grid.map(row => {
      let s = '', empty = 0;
      for (const ch of row) {
        if (!ch) empty++;
        else { if (empty) { s += empty; empty = 0; } s += ch; }
      }
      if (empty) s += empty;
      return s || '8';
    }).join('/');
    try {
      const c = new Chess(`${newPlacement} ${turn} - - 0 1`);
      return c.fen();
    } catch {
      return `${newPlacement} ${turn} - - 0 1`;
    }
  } catch {
    return START_FEN;
  }
}

function applyPositionFromScreenshot(fen, _blob = null, perspective = null) {
  try {
    if (analysisRunning || hintRunning) return;
    if (linePreview) exitLinePreview({ goToReturn: false, skipRender: true });
    const validation = validateFenPosition(fen);
    const safeFen = validation.ok ? validation.fen : ensureKingsInFen(fen);
    const session = new ManualSession(safeFen);
    if (recordingMode || reviewingRecording) leaveManualMode();
    if (!manualMode) enterManualMode(true);
    manualSession = session;
    // Keep the visually bottom side attacking UPWARDS (never flip solely based on turn).
    if (perspective === 'b' || perspective === 'w') {
      flipped = perspective === 'b';
    } else {
      flipped = false;
    }
    byId('header-flip-btn')?.setAttribute('aria-pressed', String(flipped));
    manualShowBest = true;
    selectedSquare = null;
    currentHint = null;
    renderBoard();
    renderMoves();
    requestManualEvaluation();
    status('تم استخراج وضعية الصورة، وجارٍ تقييم الموقف بمحرك Stockfish 19…', 'success');
  } catch (err) {
    status('تعذر تحميل الوضعية: ' + (err.message || err), 'error');
  }
}

screenshotApi = initScreenshotFeature({
  onApplyFen: applyPositionFromScreenshot,
  onStatus: status,
  onOpenInEditor: (fen, perspective) => openBoardEditor(false, fen, perspective)
});
