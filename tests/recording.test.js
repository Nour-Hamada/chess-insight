import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';
import { RecordingSession, RecordingHistory, RECORDING_HISTORY_KEY } from '../src/recording.js';

function memoryStorage() {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
}

function play(session, moves) { for (const move of moves) session.play(move); return session; }
function parse(session) { const board = new Chess(); board.loadPgn(session.toPgn()); return board; }

test('recording alternates both players, rejects illegal moves and exports a PGN snapshot', () => {
  const session = play(new RecordingSession({ title: 'مباراة النادي', white: 'نور', black: 'أحمد' }), ['e2e4', 'e5', 'Nf3']);
  assert.throws(() => session.play('e4'));
  assert.equal(session.moves.length, 3);
  const imported = parse(session);
  assert.deepEqual(imported.history(), ['e4', 'e5', 'Nf3']);
  assert.equal(imported.getHeaders().Event, 'مباراة النادي');
  assert.equal(imported.getHeaders().White, 'نور');
  assert.equal(imported.getHeaders().Result, '*');
  assert.match(session.toPgn(), /1\. e4 e5 2\. Nf3 \*\s*$/);
});

test('export and finish always include the entire game while reviewing an earlier move', () => {
  const session = play(new RecordingSession(), ['e4', 'e5', 'Nf3', 'Nc6']);
  session.jump(1);
  assert.throws(() => session.play('c5'), /آخر نقلة/);
  assert.deepEqual(session.legalMoves('e7'), []);
  assert.equal(parse(session).history().length, 4);
  session.finish('1/2-1/2');
  assert.equal(session.cursor, 4);
  assert.equal(parse(session).getHeaders().Result, '1/2-1/2');
});

for (const result of ['1-0', '0-1', '1/2-1/2', '*']) {
  test(`manual ending ${result} agrees in the PGN header and final result token`, () => {
    const session = play(new RecordingSession(), ['e4', 'e5']);
    session.finish(result);
    assert.equal(session.finished, true);
    assert.equal(session.endReason, 'manual');
    assert.equal(parse(session).getHeaders().Result, result);
    assert.ok(session.toPgn().trim().endsWith(result));
    assert.throws(() => session.play('Nf3'), /انتهت المباراة/);
    session.resume(); session.play('Nf3');
    assert.equal(session.result, '*'); assert.equal(session.finished, false);
  });
}

test('checkmate automatically ends the recording and locks the correct result for both colors', () => {
  for (const [moves, result] of [
    [['f3', 'e5', 'g4', 'Qh4#'], '0-1'],
    [['e4', 'e5', 'Bc4', 'Nc6', 'Qh5', 'Nf6', 'Qxf7#'], '1-0'],
  ]) {
    const session = play(new RecordingSession(), moves);
    assert.equal(session.finished, true); assert.equal(session.endReason, 'checkmate');
    assert.equal(session.result, result); assert.equal(parse(session).isCheckmate(), true);
    session.finish(result === '1-0' ? '0-1' : '1-0');
    assert.equal(session.result, result);
    assert.throws(() => session.resume(), /منتهية/);
    session.undo(); assert.equal(session.finished, false);
    session.play(moves.at(-1)); assert.equal(session.result, result);
  }
});

test('repetition is recognized from the complete recorded history, including after restore', () => {
  const session = play(new RecordingSession(), ['Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Ng1', 'Ng8']);
  assert.equal(session.result, '1/2-1/2'); assert.equal(session.endReason, 'repetition');
  const restored = RecordingSession.fromJSON(JSON.parse(JSON.stringify(session)));
  assert.equal(restored.endReason, 'repetition');
  assert.equal(restored.finalBoard().isThreefoldRepetition(), true);
});

test('castling, en passant and underpromotion survive PGN round trips', () => {
  for (const moves of [
    ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'O-O'],
    ['e4', 'a6', 'e5', 'd5', 'exd6'],
    ['a4', 'h5', 'a5', 'h4', 'a6', 'h3', 'axb7', 'hxg2', 'bxa8=N'],
  ]) {
    const session = play(new RecordingSession(), moves);
    assert.deepEqual(parse(session).history(), session.moves.map(move => move.san));
    assert.equal(parse(session).fen(), session.fen);
  }
});

test('undo corrects the actual latest move without truncating at the review cursor', () => {
  const session = play(new RecordingSession(), ['e4', 'e5', 'Nf3']);
  session.finish('1-0'); session.jump(0); session.undo();
  assert.deepEqual(session.moves.map(move => move.san), ['e4', 'e5']);
  assert.equal(session.canPlay, true); assert.equal(session.result, '*');
  session.play('Bc4'); assert.equal(parse(session).history().at(-1), 'Bc4');
});

test('history keeps multiple games, custom names, player names and review cursor across reloads', () => {
  const storage = memoryStorage(); const history = new RecordingHistory(storage);
  const first = play(new RecordingSession({ title: 'جولة ١', white: 'نور', black: 'عمر' }), ['e4', 'e5']);
  first.finish('1/2-1/2'); history.save(first);
  const second = play(new RecordingSession(), ['d4', 'd5', 'c4']);
  second.jump(1); history.save(second);
  const reloaded = new RecordingHistory(storage);
  assert.equal(reloaded.list().length, 2);
  assert.equal(reloaded.activeId, second.id);
  assert.equal(reloaded.open(second.id).cursor, 1);
  const renamed = reloaded.open(first.id); renamed.rename('بطولة النادي');
  reloaded.save(renamed, undefined, false);
  const final = new RecordingHistory(storage);
  assert.equal(final.open(first.id).title, 'بطولة النادي');
  assert.equal(final.open(first.id).white, 'نور');
  assert.equal(final.open(first.id).finished, true);
  assert.equal(final.activeId, second.id);
});

test('saved full-game analysis survives renaming and is invalidated after correcting moves', () => {
  const history = new RecordingHistory(memoryStorage());
  const session = play(new RecordingSession(), ['e4', 'e5']); session.finish('1/2-1/2');
  const analysis = { white: 99, black: 98, moves: [{ uci: 'e2e4' }, { uci: 'e7e5' }],
    evals: [{ cpWhite: 20 }, { cpWhite: 10 }, { cpWhite: 15 }], counts: { w: { book: 1 }, b: { book: 1 } } };
  history.save(session, analysis);
  session.rename('اسم جديد'); history.save(session);
  assert.deepEqual(history.analysisFor(session), analysis);
  session.undo(); session.play('c5'); history.save(session);
  assert.equal(history.analysisFor(session), null);
});

test('names cannot create invalid PGN headers and empty names receive defaults', () => {
  const session = play(new RecordingSession({ title: 'Test "Club"\nRound', white: 'نور "Nour"' }), ['e4']);
  assert.equal(parse(session).history().length, 1);
  assert.equal(parse(session).getHeaders().Event, "Test 'Club' Round");
  session.rename('  '); session.setPlayers('', '  ');
  assert.ok(session.title.length); assert.equal(session.white, 'الأبيض'); assert.equal(session.black, 'الأسود');
});

test('corrupt histories and illegal stored moves are rejected without overwriting storage', () => {
  const storage = memoryStorage(); storage.setItem(RECORDING_HISTORY_KEY, '{invalid');
  assert.throws(() => new RecordingHistory(storage));
  assert.equal(storage.getItem(RECORDING_HISTORY_KEY), '{invalid');
  const session = new RecordingSession().toJSON(); session.moves = ['e2e5'];
  assert.throws(() => RecordingSession.fromJSON(session));
  session.moves = ['e4']; assert.throws(() => RecordingSession.fromJSON(session));
});

test('storage failure preserves the current-tab history so PGN can still be downloaded', () => {
  const history = new RecordingHistory({ getItem: () => null, setItem: () => { throw new Error('Quota exceeded'); } });
  const session = play(new RecordingSession(), ['e4']);
  assert.throws(() => history.save(session), /Quota/);
  assert.equal(history.list().length, 1);
  assert.equal(parse(history.open(session.id)).history()[0], 'e4');
});


test('returning home clears the active selection and preserves games and their analysis on reload', () => {
  const storage = memoryStorage(); const history = new RecordingHistory(storage);
  const first = play(new RecordingSession({ title: 'مباراة محفوظة' }), ['e4', 'e5']);
  first.finish('1/2-1/2');
  const analysis = { counts: { w: {}, b: {} }, moves: [{}, {}], evals: [{}, {}, {}] };
  history.save(first, analysis);
  const second = play(new RecordingSession(), ['d4']); history.save(second);
  history.clearSelection();
  const restored = new RecordingHistory(storage);
  assert.equal(restored.activeId, null);
  assert.equal(restored.list().length, 2);
  assert.equal(restored.open(first.id).title, 'مباراة محفوظة');
  assert.deepEqual(restored.analysisFor(restored.open(first.id)), analysis);
  assert.equal(restored.open(second.id).moves.length, 1);
  restored.save(restored.open(second.id));
  assert.equal(new RecordingHistory(storage).activeId, second.id);
});
