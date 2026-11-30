import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { RecordingSession, RecordingHistory } from '../src/recording.js';
import { createBoardThumbnail, createHistoryCard } from '../src/history-view.js';

function fixture() {
  const { document, Event } = parseHTML('<html><body></body></html>').window;
  const session = new RecordingSession({ title: 'مباراة النادي', white: 'نور', black: 'أحمد' });
  for (const move of ['e4', 'd5', 'exd5']) session.play(move);
  return { document, Event, session };
}

test('history thumbnails show the actual final board even when the review cursor is earlier', () => {
  const { document, session } = fixture();
  const finalFen = session.fen; session.jump(0);
  const board = createBoardThumbnail(document, session);
  assert.equal(board.getAttribute('data-fen'), finalFen);
  assert.equal(board.querySelectorAll('rect').length, 64);
  assert.equal(board.querySelectorAll('[data-piece]').length, 31);
  assert.equal(board.querySelector('[data-square="d5"] [data-piece]').getAttribute('data-piece'), 'wp');
  assert.equal(board.querySelector('[data-square="e2"] [data-piece]'), null);
});

test('thumbnail clip references are independent across games', () => {
  const { document, session } = fixture();
  const first = createBoardThumbnail(document, session);
  const second = createBoardThumbnail(document, session);
  assert.notEqual(first.querySelector('clipPath').id, second.querySelector('clipPath').id);
});

test('history cards expose facts and small actions without an always-open name input', () => {
  const { document, session } = fixture(); session.finish('1-0');
  const card = createHistoryCard(document, { session, analysis: { white: 92.4, black: 81.7 }, onRename() {} });
  assert.equal(card.querySelector('.history-game-title').textContent, 'مباراة النادي');
  assert.equal(card.querySelector('.history-name-form').hidden, true);
  assert.equal(card.querySelector('.history-result').textContent, '1-0');
  assert.match(card.querySelector('.history-facts').textContent, /3 نقلة/);
  assert.match(card.querySelector('.history-accuracy').textContent, /92\.4%.*81\.7%/);
  assert.equal(card.querySelector('.history-card-actions button').textContent, 'فتح التحليل');
  assert.match(card.querySelector('.history-players').textContent, /نور.*أحمد/);
});

test('side edit saves a renamed game while preserving its moves and saved analysis', () => {
  const { document, session, Event } = fixture();
  const values = new Map();
  const history = new RecordingHistory({ getItem: k => values.get(k), setItem: (k, v) => values.set(k, v) });
  history.save(session);
  const original = session.moveKey;
  const card = createHistoryCard(document, { session, onRename: name => {
    session.rename(name); history.save(session, undefined, false); return session.title;
  } });
  card.querySelector('.history-edit').click();
  assert.equal(card.querySelector('.history-name-form').hidden, false);
  card.querySelector('input').value = 'الجولة الثانية';
  card.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
  assert.equal(card.querySelector('.history-game-title').textContent, 'الجولة الثانية');
  assert.equal(card.querySelector('.history-name-form').hidden, true);
  assert.equal(history.open(session.id).title, 'الجولة الثانية');
  assert.equal(history.open(session.id).moveKey, original);
});

test('cancel and a failed save leave the original game name intact and retry available', () => {
  const { document, session, Event } = fixture(); let saves = 0;
  const card = createHistoryCard(document, { session, onRename: () => { saves++; throw new Error('Storage full'); } });
  card.querySelector('.history-edit').click(); card.querySelector('input').value = 'اسم آخر';
  card.querySelector('[aria-label="إلغاء تعديل الاسم"]').click();
  assert.equal(saves, 0); assert.equal(card.querySelector('.history-game-title').textContent, session.title);
  card.querySelector('.history-edit').click();
  card.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
  assert.equal(saves, 1); assert.match(card.querySelector('.history-name-error').textContent, /تعذر/);
  assert.equal(card.querySelector('form').hidden, false);
});

test('history open and PGN actions are separate and names are rendered safely', () => {
  const { document, session } = fixture(); session.rename('<img src=x onerror=alert(1)>');
  let opened = 0, downloaded = 0;
  const card = createHistoryCard(document, { session, onRename() {}, onOpen: () => opened++, onDownload: () => downloaded++ });
  const buttons = card.querySelectorAll('.history-card-actions button');
  buttons[0].click(); buttons[1].click();
  assert.equal(opened, 1); assert.equal(downloaded, 1);
  assert.equal(card.querySelectorAll('img,script').length, 0);
  assert.equal(card.querySelector('.history-game-title').textContent, session.title);
});

test('history delete removes the saved game and clears active selection', () => {
  const { document, session } = fixture();
  const values = new Map();
  const history = new RecordingHistory({ getItem: k => values.get(k), setItem: (k, v) => values.set(k, v) });
  history.save(session);
  assert.equal(history.list().length, 1);
  assert.equal(history.activeId, session.id);

  let deletedId = null;
  const card = createHistoryCard(document, {
    session,
    onRename() {},
    onDelete: id => { deletedId = id; history.delete(id); },
  });
  card.querySelector('.history-delete').click();
  assert.equal(deletedId, session.id);
  assert.equal(history.list().length, 0);
  assert.equal(history.activeId, null);
});
