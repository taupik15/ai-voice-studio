/**
 * Progressive Disk-Backed Streaming Audio Player, Media Session API & Notifier (V3.4)
 *
 * - BUG-04 Fix: Stores ONLY tiny chunk metadata (~64 bytes/chunk) instead of keeping
 *   100+ MB of Int16 PCM arrays in main-thread RAM during long 5,000-word renders.
 * - Lazily reads at most 2 upcoming chunks from OPFS/IndexedDB via `loadChunk` ONLY
 *   while the user is actively listening ("Putar Sambil Render"), keeping RAM < 2 MB.
 * - Wires Media Session API controls (Play, Pause, Seek ±10s, Lockscreen title).
 * - Provides optional gentle completion chime, vibration, and background tab-title badge.
 */

const MAX_INFLIGHT_SOURCES = 2;
const FALLBACK_MAX_INLINE_CHUNKS = 6;

export class StreamAudioPlayer {
  constructor({ sampleRate = 24000, loadChunk = null, onStateChange = null } = {}) {
    this.sampleRate = sampleRate;
    this.loadChunk = loadChunk;
    this.onStateChange = onStateChange;
    this.ctx = null;
    this.items = []; // [{ jobId, chunkIndex, storage, duration, pauseAfterMs, crossfadeMs, pcm16? }]
    this.nextIndexToSchedule = 0;
    this.lastCompletedIndex = -1;
    this.nextStartTime = 0;
    this._pendingIncomingXfSec = 0;
    this.activeSources = new Set();
    this.playing = false;
    this.finishedStream = false;
    this.totalBufferedSec = 0;
    this._scheduling = false;
    this._rescheduleWanted = false;
    this._sessionGen = 0;
    this.failedChunks = 0;
  }

  reset(sampleRate = 24000) {
    this.stop();
    this.sampleRate = sampleRate;
    this.items = [];
    this.nextIndexToSchedule = 0;
    this.lastCompletedIndex = -1;
    this.totalBufferedSec = 0;
    this.finishedStream = false;
    this.failedChunks = 0;
    this._rescheduleWanted = false;
    this._emit();
  }

  /**
   * Registers a completed disk-backed chunk WITHOUT holding its Int16Array in RAM!
   */
  pushChunkMeta({ jobId, chunkIndex, storage = null, duration = 0, pauseAfterMs = 200, crossfadeMs = 0 }) {
    const gapMs = Math.max(0, pauseAfterMs);
    const xfMs = gapMs === 0 && crossfadeMs > 0 ? Math.min(crossfadeMs, Math.max(0, duration * 250)) : 0;
    this.items.push({ jobId, chunkIndex, storage, duration, pauseAfterMs: gapMs, crossfadeMs: xfMs, pcm16: null });
    this.totalBufferedSec += Math.max(0, duration) + gapMs / 1000 - xfMs / 1000;
    if (this.playing) {
      this._scheduleAvailable();
    }
    this._emit();
  }

  /**
   * Legacy fallback if called directly with an Int16Array without `loadChunk`:
   * enforces a strict sliding window so RAM never grows unboundedly.
   */
  pushChunk(pcm16, pauseAfterMs = 200, crossfadeMs = 0) {
    if (!pcm16 || pcm16.length === 0) return;
    const duration = pcm16.length / this.sampleRate;
    const gapMs = Math.max(0, pauseAfterMs);
    const xfMs = gapMs === 0 && crossfadeMs > 0 ? Math.min(crossfadeMs, duration * 250) : 0;
    this.items.push({ jobId: null, chunkIndex: this.items.length, storage: null, duration, pauseAfterMs: gapMs, crossfadeMs: xfMs, pcm16 });
    this.totalBufferedSec += duration + gapMs / 1000 - xfMs / 1000;
    // Drop old inline PCM references beyond sliding window
    const pruneBefore = Math.max(0, Math.min(this.nextIndexToSchedule, this.items.length - FALLBACK_MAX_INLINE_CHUNKS));
    for (let i = 0; i < pruneBefore; i++) {
      if (this.items[i].pcm16) this.items[i].pcm16 = null;
    }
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
    if (this.items.length === 0) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    if (!this.ctx) {
      this.ctx = new AudioCtx({ sampleRate: this.sampleRate });
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => {});
    }

    if (this.nextIndexToSchedule >= this.items.length && this.activeSources.size === 0) {
      this.nextIndexToSchedule = 0;
      this.lastCompletedIndex = -1;
    }

    this.playing = true;
    this.nextStartTime = Math.max(this.nextStartTime, this.ctx.currentTime + 0.04);
    this._scheduleAvailable();
    this._emit();
  }

  pause() {
    this.playing = false;
    this._sessionGen++;
    this._pendingIncomingXfSec = 0;
    for (const src of this.activeSources) {
      try { src.onended = null; src.stop(); } catch { /* ignore */ }
    }
    this.activeSources.clear();
    this.nextIndexToSchedule = Math.max(0, this.lastCompletedIndex + 1);
    if (this.ctx && this.ctx.state === 'running') {
      this.ctx.suspend().catch(() => {});
    }
    this._emit();
  }

  stop() {
    this.playing = false;
    this._sessionGen++;
    for (const src of this.activeSources) {
      try { src.onended = null; src.stop(); } catch { /* ignore */ }
    }
    this.activeSources.clear();
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.nextIndexToSchedule = 0;
    this.lastCompletedIndex = -1;
    this.nextStartTime = 0;
    this._pendingIncomingXfSec = 0;
    this._emit();
  }

  async _scheduleAvailable() {
    if (!this.playing || !this.ctx) return;
    // F-20: If pause()->play() happened while a prior loadChunk await was still unwinding,
    // queue an immediate re-run in finally instead of silently dropping playback!
    if (this._scheduling) {
      this._rescheduleWanted = true;
      return;
    }
    this._scheduling = true;
    this._rescheduleWanted = false;
    const gen = this._sessionGen;

    try {
      while (
        this.playing &&
        this.ctx &&
        gen === this._sessionGen &&
        this.activeSources.size < MAX_INFLIGHT_SOURCES &&
        this.nextIndexToSchedule < this.items.length
      ) {
        const idx = this.nextIndexToSchedule++;
        const item = this.items[idx];
        let pcm16 = item.pcm16;
        if (!pcm16 && this.loadChunk && item.jobId != null) {
          pcm16 = await this.loadChunk(item.jobId, item.chunkIndex, item.storage).catch(() => null);
          if ((!pcm16 || pcm16.length === 0) && this.playing && gen === this._sessionGen) {
            await new Promise((r) => setTimeout(r, 60));
            if (this.playing && gen === this._sessionGen) {
              pcm16 = await this.loadChunk(item.jobId, item.chunkIndex, item.storage).catch(() => null);
            }
          }
        }
        // Release inline reference immediately once copied into AudioBuffer
        item.pcm16 = null;

        if (!this.playing || !this.ctx || gen !== this._sessionGen) break;
        if (!pcm16 || pcm16.length === 0) {
          this.failedChunks++;
          console.warn(`[StreamAudioPlayer] Chunk #${item.chunkIndex} gagal dimuat untuk live preview.`);
          this._emit();
          continue;
        }

        const buf = this.ctx.createBuffer(1, pcm16.length, this.sampleRate);
        const ch = buf.getChannelData(0);
        for (let i = 0; i < pcm16.length; i++) ch[i] = pcm16[i] / 32768;

        // QA-03: Smooth Web Audio gain envelope for continuation crossfades & anti-click joins
        const inXfSec = Math.min(this._pendingIncomingXfSec, buf.duration * 0.25);
        const gapSec = Math.max(0, item.pauseAfterMs) / 1000;
        const outXfSec = gapSec === 0 && (item.crossfadeMs || 0) > 0
          ? Math.min(item.crossfadeMs / 1000, buf.duration * 0.25)
          : 0;

        const now = this.ctx.currentTime;
        const canOverlap = inXfSec > 0 && this.nextStartTime > now + 0.02 + inXfSec;
        const startAt = canOverlap
          ? this.nextStartTime - inXfSec
          : Math.max(now + 0.02, this.nextStartTime);
        const endAt = startAt + buf.duration;

        const gainNode = this.ctx.createGain();
        const fadeIn = canOverlap ? inXfSec : (inXfSec > 0 ? Math.min(0.005, inXfSec) : 0);
        if (fadeIn > 0) {
          gainNode.gain.setValueAtTime(0, startAt);
          gainNode.gain.linearRampToValueAtTime(1, startAt + fadeIn);
        } else {
          gainNode.gain.setValueAtTime(1, startAt);
        }
        if (outXfSec > 0 && endAt - outXfSec > startAt + fadeIn) {
          gainNode.gain.setValueAtTime(1, endAt - outXfSec);
          gainNode.gain.linearRampToValueAtTime(0, endAt);
        }

        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.connect(gainNode);
        gainNode.connect(this.ctx.destination);

        src.start(startAt);
        this.nextStartTime = endAt + gapSec;
        this._pendingIncomingXfSec = outXfSec;

        this.activeSources.add(src);
        src.onended = () => {
          this.activeSources.delete(src);
          if (idx > this.lastCompletedIndex) this.lastCompletedIndex = idx;
          if (this.playing && gen === this._sessionGen) {
            if (this.nextIndexToSchedule < this.items.length) {
              this._scheduleAvailable();
            } else if (this.finishedStream && this.activeSources.size === 0) {
              this.playing = false;
              this._emit();
            }
          }
        };
      }
    } finally {
      this._scheduling = false;
      if (this._rescheduleWanted && this.playing && this.ctx) {
        this._rescheduleWanted = false;
        this._scheduleAvailable();
      }
    }
  }

  _emit() {
    try {
      this.onStateChange?.({
        playing: this.playing,
        bufferedChunks: this.items.length,
        bufferedSec: this.totalBufferedSec,
        finished: this.finishedStream,
        failedChunks: this.failedChunks,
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
