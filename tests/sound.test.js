import test from 'node:test';
import assert from 'node:assert/strict';
import { ChessSoundPlayer, moveSoundKind } from '../src/sound.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function harness(options = {}) {
  let time = 0;
  const requests = [], played = [], sources = [];
  const context = {
    state: 'running', destination: {},
    resume: async () => { context.state = 'running'; },
    decodeAudioData: async bytes => ({ file: new TextDecoder().decode(bytes) }),
    createBufferSource() {
      const source = { connect: node => node, disconnect() {},
        start() { played.push(this.buffer.file); },
        stop() { this.stopped = true; this.onended?.(); } };
      sources.push(source);
      return source;
    },
    createGain: () => ({ gain: { value: 0 }, connect() { return this; }, disconnect() {} }),
  };
  const fetchAudio = async url => {
    requests.push(String(url));
    return { ok: true, arrayBuffer: async () => new TextEncoder().encode(String(url)).buffer };
  };
  const player = new ChessSoundPlayer({ baseUrl: 'https://example.test/chess-insight/sounds/',
    createContext: () => context, fetchAudio, random: () => 0, now: () => time, ...options });
  return { player, context, requests, played, sources, advance: (ms = 100) => { time += ms; } };
}

test('checkmate takes precedence over a capture and terminal draws use the ending sound', () => {
  assert.equal(moveSoundKind({ san: 'Qxf7#', captured: 'p' }, { gameOver: true }), 'checkmate');
  assert.equal(moveSoundKind({ san: 'Kxb2', captured: 'n' }, { gameOver: true }), 'end');
  assert.equal(moveSoundKind({ san: 'exd6', captured: 'p' }), 'capture');
  assert.equal(moveSoundKind({ san: 'Nf3' }), 'move');
});

test('rewinding never announces another checkmate, capture or game ending', () => {
  assert.equal(moveSoundKind({ san: 'Qxf7#', captured: 'p' }, { forward: false, gameOver: true }), 'move');
});

test('moves vary without repeats and both sides use the same capture clip', async () => {
  const h = harness();
  for (const kind of ['move', 'move', 'capture', 'capture', 'move']) {
    assert.equal(await h.player.play(kind), true); h.advance();
  }
  assert.notEqual(h.played[0], h.played[1]);
  assert.equal(h.played[2], h.played[3]);
  assert.match(h.played[0], /\/chess-insight\/sounds\/wood-clean-move-/);
  assert.match(h.played[2], /wood-clean-capture/);
});

test('preloading fetches each clip once and permits the first action to use cached bytes', async () => {
  const h = harness();
  await h.player.preload(); await h.player.preload();
  assert.equal(h.requests.length, 7);
  await h.player.play('move');
  assert.equal(h.requests.length, 7); assert.equal(h.played.length, 1);
});

test('muted audio neither creates a context nor plays, and unmuting resumes normal playback', async () => {
  let created = 0;
  const h = harness({ enabled: false, createContext: () => { created++; return null; } });
  assert.equal(await h.player.play('move'), false); assert.equal(created, 0);
  const other = harness();
  await other.player.play('move');
  other.player.setEnabled(false);
  assert.equal(other.sources[0].stopped, true);
  other.advance(); other.player.setEnabled(true);
  assert.equal(await other.player.play('capture'), true);
});

test('a mute while a file is loading cancels the pending sound permanently', async () => {
  const gate = deferred();
  const h = harness({ fetchAudio: () => gate.promise });
  const pending = h.player.play('move');
  h.player.setEnabled(false);
  gate.resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
  assert.equal(await pending, false); assert.equal(h.played.length, 0);
});

test('rapidly superseded requests cannot play late over a newer move', async () => {
  const gate = deferred();
  const h = harness({ fetchAudio: url => String(url).includes('wood-clean-move-1') ? gate.promise
    : Promise.resolve({ ok: true, arrayBuffer: async () => new TextEncoder().encode(String(url)).buffer }) });
  const old = h.player.play('move'); h.advance();
  assert.equal(await h.player.play('capture'), true);
  gate.resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
  assert.equal(await old, false); assert.equal(h.played.length, 1);
  assert.match(h.played[0], /capture/);
});

test('a game-ending sound is not lost to the normal move debounce', async () => {
  const h = harness();
  assert.equal(await h.player.play('move'), true); h.advance(10);
  assert.equal(await h.player.play('checkmate'), true);
  assert.match(h.played.at(-1), /wood-clean-mate/);
  assert.equal(h.sources[0].stopped, true);
});

test('duplicate ending renders do not cancel the first pending terminal sound', async () => {
  const gate = deferred(); const h = harness({ fetchAudio: () => gate.promise });
  const pending = h.player.play('checkmate');
  assert.equal(await h.player.play('checkmate'), false);
  gate.resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
  assert.equal(await pending, true); assert.equal(h.played.length, 1);
});

test('slow first loads stay silent instead of replaying an outdated action', async () => {
  const gate = deferred(); const h = harness({ fetchAudio: () => gate.promise });
  const pending = h.player.play('move'); h.advance(800);
  gate.resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
  assert.equal(await pending, false); assert.equal(h.played.length, 0);
});

test('a temporary download failure can be retried on a later game event', async () => {
  let available = false;
  const h = harness({ fetchAudio: async () => ({ ok: available, arrayBuffer: async () => new ArrayBuffer(8) }) });
  assert.equal(await h.player.play('end'), false);
  available = true; h.advance(200);
  assert.equal(await h.player.play('end'), true);
});

test('unavailable or blocked Web Audio never interrupts the game', async () => {
  const h = harness({ createContext: () => null });
  assert.equal(await h.player.play('move'), false);
  const blocked = harness(); blocked.context.state = 'suspended';
  blocked.context.resume = () => Promise.reject(new Error('Autoplay denied'));
  assert.equal(await blocked.player.play('capture'), false);
  assert.equal(await blocked.player.play('unknown'), false);
});

test('a suspended context is resumed before any asynchronous fetch', async () => {
  const h = harness(); h.context.state = 'suspended';
  const pending = h.player.play('move');
  assert.equal(h.context.state, 'running');
  assert.equal(await pending, true);
});
