import { Chess } from 'chess.js';
import { ManualSession } from './manual.js';
import { toUci } from './review.js';

export const RECORDING_HISTORY_KEY = 'chess-insight-recordings-v1';
const RESULTS = ['1-0', '0-1', '1/2-1/2', '*'];
const cleanName = (value, fallback) => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 120) || fallback;
const pgnName = value => value.replace(/"/g, "'").replace(/\\/g, '/');

function localDate() {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('.');
}

export class RecordingSession extends ManualSession {
  constructor({ title, white, black } = {}) {
    super();
    this.id = globalThis.crypto?.randomUUID?.() || `game-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.createdAt = new Date().toISOString();
    this.date = localDate();
    this.title = cleanName(title, `مباراة ${this.date}`);
    this.white = cleanName(white, 'الأبيض');
    this.black = cleanName(black, 'الأسود');
    this.result = '*';
    this.finished = false;
    this.endReason = null;
  }

  get atEnd() { return this.cursor === this.moves.length; }
  get moveKey() { return this.moves.map(toUci).join(' '); }
  get canPlay() { return !this.finished && this.atEnd; }

  rename(title) { this.title = cleanName(title, `مباراة ${this.date}`); }
  setPlayers(white, black) {
    this.white = cleanName(white, 'الأبيض');
    this.black = cleanName(black, 'الأسود');
  }

  finalBoard() {
    const board = new Chess(this.initialFen);
    for (const move of this.moves) board.move(toUci(move));
    return board;
  }

  detectEnding() {
    const board = this.finalBoard();
    if (!board.isGameOver()) return false;
    this.finished = true;
    this.result = board.isCheckmate() ? (board.turn() === 'b' ? '1-0' : '0-1') : '1/2-1/2';
    this.endReason = board.isCheckmate() ? 'checkmate' : board.isStalemate() ? 'stalemate'
      : board.isInsufficientMaterial() ? 'insufficient-material'
        : board.isThreefoldRepetition() ? 'repetition' : 'fifty-move';
    return true;
  }

  legalMoves(square) { return this.canPlay ? super.legalMoves(square) : []; }

  play(input) {
    if (this.finished) throw new Error('انتهت المباراة. يمكنك التراجع لتصحيح آخر نقلة أو بدء تسجيل جديد.');
    if (!this.atEnd) throw new Error('عد إلى آخر نقلة لإكمال التسجيل. استخدم «تراجع عن آخر نقلة» لتصحيح الإدخال.');
    const move = super.play(input);
    this.detectEnding();
    return move;
  }

  undo() {
    if (!this.moves.length) return false;
    this.moves.pop();
    this.cursor = this.moves.length;
    this.result = '*'; this.finished = false; this.endReason = null;
    this.detectEnding();
    return true;
  }

  finish(result) {
    if (!RESULTS.includes(result)) throw new Error('اختر نتيجة المباراة أولًا.');
    this.cursor = this.moves.length;
    // A delivered mate or a terminal draw always determines the actual result.
    if (this.detectEnding()) return;
    this.result = result;
    this.finished = true;
    this.endReason = 'manual';
  }

  resume() {
    if (this.detectEnding()) throw new Error('الوضعية منتهية. تراجع عن آخر نقلة أولًا لتصحيح التسجيل.');
    this.cursor = this.moves.length;
    this.result = '*'; this.finished = false; this.endReason = null;
  }

  toPgn() {
    const board = this.finalBoard();
    for (const [tag, value] of Object.entries({
      Event: this.title, Site: 'Over-the-board', Date: this.date, Round: '?',
      White: this.white, Black: this.black, Result: this.result,
      Termination: !this.finished ? 'unterminated' : this.result === '*' ? 'abandoned' : 'normal',
    })) board.setHeader(tag, pgnName(value));
    return board.pgn({ maxWidth: 80 }) + '\n';
  }

  toJSON() {
    return { version: 1, id: this.id, createdAt: this.createdAt, date: this.date, title: this.title,
      white: this.white, black: this.black, moves: this.moves.map(toUci), cursor: this.cursor,
      result: this.result, finished: this.finished };
  }

  static fromJSON(data) {
    if (data?.version !== 1 || typeof data.id !== 'string' || !Array.isArray(data.moves)
        || data.moves.length > 1000 || !RESULTS.includes(data.result) || typeof data.finished !== 'boolean') {
      throw new Error('تعذر قراءة تسجيل المباراة المحفوظ.');
    }
    const session = new RecordingSession(data);
    session.id = data.id;
    if (typeof data.createdAt === 'string' && Number.isFinite(Date.parse(data.createdAt))) session.createdAt = data.createdAt;
    if (/^\d{4}\.\d{2}\.\d{2}$/.test(data.date)) session.date = data.date;
    const board = new Chess(session.initialFen);
    for (const move of data.moves) {
      if (typeof move !== 'string' || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move)) throw new Error('نقلة محفوظة غير صحيحة.');
      if (board.isGameOver()) throw new Error('يحتوي التسجيل على نقلات بعد نهاية المباراة.');
      session.moves.push(board.move(move));
    }
    session.cursor = session.moves.length;
    session.detectEnding();
    if (data.finished && !session.finished) session.finish(data.result);
    session.jump(Number.isInteger(data.cursor) ? data.cursor : session.moves.length);
    return session;
  }
}

export class RecordingHistory {
  constructor(storage) {
    this.storage = storage;
    this.records = [];
    this.activeId = null;
    const raw = storage.getItem(RECORDING_HISTORY_KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    if (data?.version !== 1 || !Array.isArray(data.records)
        || data.records.some(record => typeof record?.updatedAt !== 'string' || typeof record?.session?.id !== 'string')) {
      throw new Error('تعذر قراءة سجل المباريات.');
    }
    this.records = data.records;
    this.activeId = data.activeId;
  }

  get(id) { return this.records.find(record => record.session?.id === id); }
  list() { return [...this.records].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }
  open(id) {
    const entry = this.get(id);
    if (!entry) throw new Error('المباراة غير موجودة في السجل.');
    return RecordingSession.fromJSON(entry.session);
  }

  save(session, analysis, select = true) {
    const previous = this.get(session.id);
    const record = { session: session.toJSON(), updatedAt: new Date().toISOString(), moveKey: session.moveKey,
      analysis: previous?.moveKey === session.moveKey ? previous.analysis : null };
    if (analysis !== undefined) record.analysis = analysis;
    const records = this.records.filter(item => item.session?.id !== session.id);
    records.push(record);
    const activeId = select ? session.id : this.activeId;
    this.records = records;
    this.activeId = activeId;
    this.storage.setItem(RECORDING_HISTORY_KEY, JSON.stringify({ version: 1, activeId, records }));
  }

  clearSelection() {
    this.activeId = null;
    this.storage.setItem(RECORDING_HISTORY_KEY, JSON.stringify({ version: 1, activeId: null, records: this.records }));
  }

  delete(id) {
    const before = this.records.length;
    this.records = this.records.filter(item => item.session?.id !== id);
    if (this.records.length === before) return false;
    if (this.activeId === id) this.activeId = null;
    this.storage.setItem(RECORDING_HISTORY_KEY, JSON.stringify({ version: 1, activeId: this.activeId, records: this.records }));
    return true;
  }

  analysisFor(session) {
    const record = this.get(session.id);
    const analysis = record?.analysis;
    if (record?.moveKey !== session.moveKey || !analysis?.counts?.w || !analysis?.counts?.b
        || analysis.moves?.length !== session.moves.length || analysis.evals?.length !== session.moves.length + 1) return null;
    return analysis;
  }
}
