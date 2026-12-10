/**
 * Progressive Streaming Audio Player, Media Session API & Completion Notifier (V3)
 *
 * - Lets users tap "Putar Sambil Render" as soon as Chunk 1 finishes (~4–6 s) while
 *   chunks 2..N continue generating in the background via scheduled Web Audio nodes.
 * - Wires iPhone/Android/Desktop Media Session controls (Play, Pause, Seek ±10s, Lockscreen title).
 * - Provides an optional gentle completion chime, vibration, and background tab-title badge
 *   (adapted from VideoPlayer mobile.js).
 */

export class StreamAudioPlayer {
  constructor({ sampleRate = 24000, onStateChange = null } = {}) {
    this.sampleRate = sampleRate;
    this.onStateChange = onStateChange;
    this.ctx = null;
    this.chunks = []; // [{ pcm16: Int16Array, pauseAfterMs: number }]
    this.nextIndexToSchedule = 0;
    this.nextStartTime = 0;
    this.activeSources = new Set();
    this.playing = false;
    this.finishedStream = false;
    this.playedDuration = 0;
    this.totalBufferedSec = 0;
  }

  reset(sampleRate = 24000) {
    this.stop();
    this.sampleRate = sampleRate;
    this.chunks = [];
    this.nextIndexToSchedule = 0;
    this.totalBufferedSec = 0;
    this.finishedStream = false;
    this._emit();
  }

  pushChunk(pcm16, pauseAfterMs = 200) {
    if (!pcm16 || pcm16.length === 0) return;
    // Keep a compact Int16 copy for live streaming (only active during live session, cleared on finish)
    this.chunks.push({ pcm16, pauseAfterMs });
    this.totalBufferedSec += pcm16.length / this.sampleRate + pauseAfterMs / 1000;
    if (this.playing) {
      this._scheduleAvailable();
    }
    this._emit();
  }

  markStreamComplete() {
    this.finishedStream = true;
    this._emit();
  }

  async play() {
    if (this.chunks.length === 0) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    if (!this.ctx) {
      this.ctx = new AudioCtx({ sampleRate: this.sampleRate });
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => {});
    }

    if (this.nextIndexToSchedule >= this.chunks.length && this.activeSources.size === 0) {
      // Restart from chunk 0 if playback already reached the end
      this.nextIndexToSchedule = 0;
    }

    this.playing = true;
    this.nextStartTime = Math.max(this.nextStartTime, this.ctx.currentTime + 0.04);
    this._scheduleAvailable();
    this._emit();
  }

  pause() {
    this.playing = false;
    for (const src of this.activeSources) {
      try { src.onended = null; src.stop(); } catch { /* ignore */ }
    }
    this.activeSources.clear();
    if (this.ctx && this.ctx.state === 'running') {
      this.ctx.suspend().catch(() => {});
    }
    this._emit();
  }

  stop() {
    this.playing = false;
    for (const src of this.activeSources) {
      try { src.onended = null; src.stop(); } catch { /* ignore */ }
    }
    this.activeSources.clear();
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.nextIndexToSchedule = 0;
    this.nextStartTime = 0;
    this._emit();
  }

  _scheduleAvailable() {
    if (!this.playing || !this.ctx) return;
    while (this.nextIndexToSchedule < this.chunks.length) {
      const idx = this.nextIndexToSchedule++;
      const { pcm16, pauseAfterMs } = this.chunks[idx];
      const buf = this.ctx.createBuffer(1, pcm16.length, this.sampleRate);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < pcm16.length; i++) ch[i] = pcm16[i] / 32768;

      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.ctx.destination);

      const startAt = Math.max(this.ctx.currentTime + 0.02, this.nextStartTime);
      src.start(startAt);
      this.nextStartTime = startAt + buf.duration + Math.max(0, pauseAfterMs) / 1000;

      this.activeSources.add(src);
      src.onended = () => {
        this.activeSources.delete(src);
        if (this.playing && this.nextIndexToSchedule < this.chunks.length) {
          this._scheduleAvailable();
        } else if (this.playing && this.finishedStream && this.activeSources.size === 0) {
          this.playing = false;
          this._emit();
        }
      };
    }
  }

  _emit() {
    try {
      this.onStateChange?.({
        playing: this.playing,
        bufferedChunks: this.chunks.length,
        bufferedSec: this.totalBufferedSec,
        finished: this.finishedStream,
      });
    } catch { /* ignore */ }
  }
}

// ─── Media Session API (Lockscreen Playback Controls) ───────────────────────

export function setupMediaSession(audioEl, getTitle) {
  const ms = typeof navigator !== 'undefined' ? navigator.mediaSession : null;
  if (!ms || !audioEl) return false;

  const updateMeta = () => {
    try {
      if (typeof MediaMetadata === 'function') {
        ms.metadata = new MediaMetadata({
          title: getTitle() || 'AI Voice Studio',
          artist: 'AI Voice Studio (Lokal)',
          album: 'Studio Produksi Audio',
        });
      }
    } catch { /* ignore */ }
  };

  const syncPosition = () => {
    try {
      if (typeof ms.setPositionState === 'function' && Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
        const pos = Math.max(0, Math.min(audioEl.duration, audioEl.currentTime || 0));
        const rate = Number.isFinite(audioEl.playbackRate) && audioEl.playbackRate > 0 ? audioEl.playbackRate : 1;
        ms.setPositionState({ duration: audioEl.duration, playbackRate: rate, position: pos });
      }
    } catch { /* ignore */ }
  };

  const setHandler = (name, fn) => {
    try { ms.setActionHandler(name, fn); } catch { /* ignore */ }
  };

  const seekBy = (delta) => {
    let t = (audioEl.currentTime || 0) + delta;
    if (Number.isFinite(audioEl.duration)) t = Math.min(audioEl.duration, t);
    audioEl.currentTime = Math.max(0, t);
    syncPosition();
  };

  setHandler('play', () => audioEl.play().catch(() => {}));
  setHandler('pause', () => audioEl.pause());
  setHandler('seekbackward', (d) => seekBy(-((d && d.seekOffset) || 10)));
  setHandler('seekforward', (d) => seekBy((d && d.seekOffset) || 10));
  setHandler('seekto', (d) => {
    if (d && Number.isFinite(d.seekTime)) {
      let t = Math.max(0, d.seekTime);
      if (Number.isFinite(audioEl.duration)) t = Math.min(audioEl.duration, t);
      audioEl.currentTime = t;
      syncPosition();
    }
  });

  audioEl.addEventListener('play', () => {
    updateMeta();
    try { ms.playbackState = 'playing'; } catch { /* ignore */ }
    syncPosition();
  });
  audioEl.addEventListener('pause', () => {
    try { ms.playbackState = 'paused'; } catch { /* ignore */ }
    syncPosition();
  });
  audioEl.addEventListener('ended', () => {
    try { ms.playbackState = 'none'; } catch { /* ignore */ }
  });
  audioEl.addEventListener('loadedmetadata', () => {
    updateMeta();
    syncPosition();
  });

  return true;
}

// ─── Completion Notifier (Tab Title + Optional Chime / Vibrate / Notification) ─

let savedDocTitle = null;

function playGentleChime(ok = true) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const freqs = ok ? [587.33, 880] : [330, 261.63];
    freqs.forEach((f, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = f;
      gain.gain.setValueAtTime(0.001, now + idx * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.08, now + idx * 0.14 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.14 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.14);
      osc.stop(now + idx * 0.14 + 0.3);
    });
    setTimeout(() => ctx.close().catch(() => {}), 800);
  } catch { /* ignore */ }
}

export function notifyRenderComplete({ ok = true, enabled = false, label = 'Render audio selesai!' } = {}) {
  if (typeof document !== 'undefined' && document.hidden) {
    if (savedDocTitle === null) savedDocTitle = document.title;
    document.title = `${ok ? '✓ Selesai' : '• Berhenti'} — ${savedDocTitle}`;
  }
  if (!enabled) return;
  try { if (navigator.vibrate) navigator.vibrate(ok ? [100, 60, 100] : 120); } catch { /* ignore */ }
  playGentleChime(ok);
  try {
    if (ok && typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) {
      new Notification('AI Voice Studio', { body: label });
    }
  } catch { /* ignore */ }
}

export function restoreDocumentTitle() {
  if (savedDocTitle !== null && typeof document !== 'undefined') {
    document.title = savedDocTitle;
    savedDocTitle = null;
  }
}
