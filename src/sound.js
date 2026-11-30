// Short edits of the two supplied wooden-chess recordings; see sounds/CREDITS.txt.
export const SOUND_FILES = Object.freeze({
  move: ['wood-clean-move-1.mp3', 'wood-clean-move-2.mp3', 'wood-clean-move-3.mp3', 'wood-clean-move-4.mp3'],
  capture: ['wood-clean-capture.mp3'],
  end: ['wood-clean-end.mp3'],
  checkmate: ['wood-clean-mate.mp3'],
});
const VOLUME = { move: 0.65, capture: 0.72, end: 0.72, checkmate: 0.76 };

export function moveSoundKind(move, { forward = true, gameOver = false } = {}) {
  if (!forward) return 'move';
  if (move?.san?.includes('#')) return 'checkmate';
  if (gameOver) return 'end';
  return move?.captured ? 'capture' : 'move';
}

export class ChessSoundPlayer {
  constructor({ baseUrl, enabled = true, fetchAudio = (...args) => fetch(...args),
    createContext = () => {
      const AudioEngine = globalThis.AudioContext || globalThis.webkitAudioContext;
      return AudioEngine ? new AudioEngine() : null;
    }, random = Math.random, now = () => performance.now() } = {}) {
    this.baseUrl = baseUrl;
    this.enabled = enabled;
    this.fetchAudio = fetchAudio;
    this.createContext = createContext;
    this.random = random;
    this.now = now;
    this.context = null;
    this.bytes = new Map();
    this.buffers = new Map();
    this.previous = new Map();
    this.sources = new Set();
    this.volumes = new Map();
    this.request = 0;
    this.lastRequestAt = -Infinity;
    this.lastKind = null;
  }

  async loadBytes(file) {
    if (!this.bytes.has(file)) {
      const pending = Promise.resolve().then(() => this.fetchAudio(new URL(file, this.baseUrl)))
        .then(response => response.ok ? response.arrayBuffer() : null).catch(() => null);
      this.bytes.set(file, pending);
      pending.then(bytes => { if (!bytes && this.bytes.get(file) === pending) this.bytes.delete(file); });
    }
    return this.bytes.get(file);
  }

  preload() { return Promise.all(Object.values(SOUND_FILES).flat().map(file => this.loadBytes(file))); }

  async bufferFor(file, context) {
    if (!this.buffers.has(file)) {
      const pending = this.loadBytes(file).then(bytes => bytes ? context.decodeAudioData(bytes.slice(0)) : null).catch(() => null);
      this.buffers.set(file, pending);
      pending.then(buffer => { if (!buffer && this.buffers.get(file) === pending) this.buffers.delete(file); });
    }
    return this.buffers.get(file);
  }

  chooseFile(kind) {
    const choices = SOUND_FILES[kind];
    const candidates = choices.length > 1 ? choices.filter(file => file !== this.previous.get(kind)) : choices;
    const file = candidates[Math.floor(this.random() * candidates.length)];
    this.previous.set(kind, file);
    return file;
  }

  stopActive() {
    for (const source of this.sources) {
      try {
        const at = this.context?.currentTime || 0;
        const gain = this.volumes.get(source)?.gain;
        if (gain?.setTargetAtTime) {
          gain.cancelScheduledValues(at);
          gain.setTargetAtTime(0, at, 0.004);
          source.stop(at + 0.02);
        } else source.stop();
      } catch {}
    }
    this.sources.clear();
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    if (!enabled) { this.request++; this.stopActive(); }
  }

  async play(kind = 'move') {
    if (!this.enabled || !SOUND_FILES[kind]) return false;
    try {
      const requestedAt = this.now();
      const ending = kind === 'end' || kind === 'checkmate';
      // A render of the same ending must not cancel its pending sound.
      if (ending && this.lastKind === kind && requestedAt - this.lastRequestAt < 100) return false;
      const request = ++this.request;
      this.stopActive();
      if (!ending && requestedAt - this.lastRequestAt < 70) return false;
      this.lastRequestAt = requestedAt;
      this.lastKind = kind;
      this.context ||= this.createContext();
      const context = this.context;
      if (!context || context.state === 'closed') return false;
      // Resume synchronously inside the user's gesture, including on iOS.
      const ready = context.state === 'suspended' ? context.resume() : Promise.resolve();
      const file = this.chooseFile(kind);
      const [buffer] = await Promise.all([this.bufferFor(file, context), ready]);
      // Slow loads, rapid scrubbing and mute must never replay an old action later.
      if (!buffer || !this.enabled || request !== this.request || this.now() - requestedAt > 600) return false;
      const source = context.createBufferSource();
      const volume = context.createGain();
      source.buffer = buffer;
      volume.gain.value = VOLUME[kind];
      source.connect(volume).connect(context.destination);
      if (volume.gain.setValueAtTime && volume.gain.linearRampToValueAtTime) {
        const at = context.currentTime;
        volume.gain.setValueAtTime(0, at);
        volume.gain.linearRampToValueAtTime(VOLUME[kind], at + 0.001);
      }
      this.volumes.set(source, volume);
      source.onended = () => {
        this.sources.delete(source);
        this.volumes.delete(source);
        source.disconnect(); volume.disconnect();
      };
      this.sources.add(source);
      source.start();
      return true;
    } catch { return false; } // Audio is optional and must never interrupt the game.
  }
}
