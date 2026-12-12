/**
 * Switchable Browser AI Engine, Multi-Worker Pool & Long-Form Streaming Manager (V3)
 *
 * Strictly enforces: Download != Install Runtime != Load Model != Generate Audio.
 * V3 Upgrades:
 *  - Disk-Backed Int16 Chunk Architecture (`job-store.js`): keeps main-thread RAM < 30 MB
 *    even on 5,000–10,000 word scripts (zero iOS Safari refresh!).
 *  - Persistent Stop / Resume checkpoints across screen lock, cancel, or reload.
 *  - ArboTTS Multi-Worker Pool (2 workers mobile / up to 4 desktop) + 100% Off-Thread DSP.
 *  - OmniVoice Micro-Batch Decode (decodes Chunk 0 immediately for ~5s streaming playback,
 *    then batches 4 chunks per AudioDecoder load — cutting 85 MB OPFS/GPU reloads by 75–85%!).
 *  - Background Export Worker (`workers/export-worker.js`) for non-blocking WAV, MP3, & Split ZIP.
 */

import { SPEAKERS } from './arbo/dsp.js';
import { getArboModelData, releaseIdleDownloadWorker, HF_OMNIVOICE_BASE } from './model-manager.js';
import { chunkText, PAUSE_TAG, DEFAULT_PAUSE_S } from '../vendor/text-chunker.js';
import { SentenceBuffer } from '../vendor/sentence-buffer.js';
import {
  writeJobChunk,
  writeJobToken,
  readAllJobTokens,
  deleteJobToken,
  saveJobCheckpoint,
  mergeSummaryPeaks,
  computeLevelingGains,
  recordRunRtf,
  getMedianRtf,
  formatEta,
} from './job-store.js';

export const OMNIVOICE_LANGUAGES = [
  { code: 'id', label: 'Indonesia', native: 'Bahasa Indonesia', accent: 'Indonesian accent' },
  { code: 'en', label: 'Inggris', native: 'English', accent: '' },
  { code: 'ms', label: 'Melayu', native: 'Bahasa Melayu', accent: 'Malay accent' },
  { code: 'ja', label: 'Jepang', native: '日本語', accent: 'Japanese accent' },
  { code: 'zh', label: 'Mandarin', native: '中文', accent: 'Chinese accent' },
  { code: 'es', label: 'Spanyol', native: 'Español', accent: 'Spanish accent' },
  { code: 'fr', label: 'Prancis', native: 'Français', accent: 'French accent' },
  { code: 'hi', label: 'Hindi', native: 'हिन्दी', accent: 'Indian accent' },
  { code: '', label: 'Deteksi Otomatis', native: 'Auto-detect', accent: '' },
];

export const OMNIVOICE_VOICES = [
  { id: 'omni-female-mid', name: 'Nadia (Natural)', gender: 'female', instruct: 'female, moderate pitch', desc: 'Suara wanita jernih dan natural untuk narasi, konten, dan presentasi.' },
  { id: 'omni-male-low', name: 'Raka (Bariton)', gender: 'male', instruct: 'male, low pitch', desc: 'Suara pria bariton tenang dan berwibawa untuk dokumenter & audiobook.' },
  { id: 'omni-female-high', name: 'Sora (Ceria)', gender: 'female', instruct: 'female, high pitch', desc: 'Suara wanita muda, cerah, dan ekspresif untuk video pendek & asisten.' },
  { id: 'omni-male-mid', name: 'Bima (Santai)', gender: 'male', instruct: 'male, moderate pitch', desc: 'Suara pria natural seperti percakapan sehari-hari dan podcast.' },
  { id: 'omni-female-low', name: 'Ayu (Hangat)', gender: 'female', instruct: 'female, low pitch', desc: 'Suara wanita lembut, dalam, dan menenangkan untuk storytelling.' },
  { id: 'omni-male-high', name: 'Dimas (Muda)', gender: 'male', instruct: 'male, high pitch', desc: 'Suara pria muda yang dinamis dan energik.' },
  { id: 'omni-custom', name: 'Kustom (Tag Gaya)', gender: 'neutral', instruct: '', desc: 'Gunakan tag OmniVoice: male / female, low pitch / moderate pitch / high pitch.' },
];

export const ARBO_VOICES = Object.entries(SPEAKERS).map(([key, s]) => ({
  id: key,
  name: s.name,
  gender: s.gender,
  persona: s.persona,
  desc: s.description || s.persona,
  dsp: s.dsp,
}));

export class EngineManager {
  constructor(capabilities, { onRuntimeChange = null } = {}) {
    this.capabilities = capabilities;
    this.onRuntimeChange = onRuntimeChange;

    this.arboWorker = null;
    this.arboPool = []; // Additional ArboTTS workers for multi-chunk parallel rendering
    this._arboPoolIdleTimer = null;
    this._arboInitPromise = null; // F-21: mutex preventing duplicate concurrent ArboTTS spawns
    this.arboReady = false;
    this.omniWorker = null;
    this.omniReady = false;
    this.omniBackend = null;
    this.decoderWorker = null;
    this.encoderWorker = null;
    this.asrWorker = null;

    // Active Promise rejectors so terminating a worker on Cancel NEVER leaves awaiting UI deadlocked (BUG-01, BUG-02, QA-05)
    this._omniInitReject = null;
    this._omniActiveReject = null;
    this._omniReleaseResolve = null;
    this._decoderReject = null;
    this._encoderReject = null;
    this._asrReject = null;
    this._arboSpawning = new Set(); // { worker, cancel }
    this._arboPending = new Set();  // { worker, cancel }

    this.exportWorker = null;
    this.exportSeq = 0;
    this.exportPending = new Map();
    this._exportCancelling = false;
    this._exportCancelTimer = null;
    this._exportUnloadTimer = null;
    this._protectedTempWav = null; // P1-1: never delete OPFS WAV currently loaded in <audio> player
    this._encoderOnOmni = false;
    this._cloningAborted = false;

    this.runtimeStates = {
      'arbo-paradee-8m': null,
      'omnivoice-core': null,
      'higgs-audio-encoder': null,
      'whisper-large-v3-turbo': null,
    };

    this.activeSynthesisAbort = false;
    this.jobSeq = 0;
    this._activeWatchdogs = new Set(); // F-16: reset active stall timers when iOS wakes tab from suspend
    this._flushCheckpointFn = null;    // F-16: flush checkpoint on visibilitychange->hidden / pagehide
  }

  _setRuntime(modelId, state) {
    this.runtimeStates[modelId] = state;
    try { this.onRuntimeChange?.(modelId, state); } catch { /* ignore */ }
  }

  getRuntimeStates() {
    return { ...this.runtimeStates };
  }

  async loadModel(modelId, { onStatus = null, forceCPU = false } = {}) {
    if (modelId === 'arbo-paradee-8m') {
      return await this.ensureArboReady(onStatus);
    }
    if (modelId === 'omnivoice-core') {
      return await this.ensureOmniVoiceReady({ forceCPU, localOnly: true, onStatus });
    }
    throw new Error(`Model ${modelId} dimuat otomatis dalam worker terisolasi saat digunakan (untuk menghemat RAM/GPU).`);
  }

  unloadModel(modelId = 'all') {
    const map = {
      'arbo-paradee-8m': 'arbo',
      'omnivoice-core': 'omnivoice',
      'higgs-audio-encoder': 'encoder',
      'whisper-large-v3-turbo': 'asr',
      all: 'all',
    };
    this.unload(map[modelId] || modelId);
  }

  _releaseArboExtraPool() {
    if (this._arboPoolIdleTimer) {
      clearTimeout(this._arboPoolIdleTimer);
      this._arboPoolIdleTimer = null;
    }
    for (const w of this.arboPool) {
      try { w.postMessage({ type: 'unload' }); } catch { /* ignore */ }
      try { w.terminate(); } catch { /* ignore */ }
    }
    this.arboPool = [];
  }

  unload(engineId = 'all') {
    if (
      (engineId === 'all' || engineId === 'arbo') &&
      (this.arboWorker || this.arboPool.length > 0 || this._arboSpawning.size > 0 || this._arboPending.size > 0 || this.runtimeStates['arbo-paradee-8m'])
    ) {
      const spawning = [...this._arboSpawning];
      this._arboSpawning.clear();
      const pending = [...this._arboPending];
      this._arboPending.clear();

      this._releaseArboExtraPool();
      try { this.arboWorker?.postMessage({ type: 'unload' }); } catch { /* ignore */ }
      try { this.arboWorker?.terminate(); } catch { /* ignore */ }
      this.arboWorker = null;
      this.arboReady = false;
      this._setRuntime('arbo-paradee-8m', null);

      const abortErr = this._abortError('Proses ArboTTS dibatalkan oleh pengguna.');
      for (const entry of spawning) {
        try { entry.cancel(abortErr); } catch { /* ignore */ }
      }
      for (const entry of pending) {
        try { entry.cancel(abortErr); } catch { /* ignore */ }
      }
    }
    if (
      (engineId === 'all' || engineId === 'omnivoice') &&
      (this.omniWorker || this._omniInitReject || this._omniActiveReject || this._omniReleaseResolve || this.runtimeStates['omnivoice-core'])
    ) {
      const initRej = this._omniInitReject;
      const activeRej = this._omniActiveReject;
      const relRes = this._omniReleaseResolve;
      this._omniInitReject = null;
      this._omniActiveReject = null;
      this._omniReleaseResolve = null;
      try { this.omniWorker?.terminate(); } catch { /* ignore */ }
      this.omniWorker = null;
      this.omniReady = false;
      this.omniBackend = null;
      this._setRuntime('omnivoice-core', null);
      if (relRes) relRes();
      if (initRej) initRej(this._abortError('Pemuatan OmniVoice dibatalkan oleh pengguna.'));
      if (activeRej) activeRej(this._abortError('Sintesis OmniVoice dibatalkan oleh pengguna.'));
    }
    if ((engineId === 'all' || engineId === 'decoder') && (this.decoderWorker || this._decoderReject)) {
      const rej = this._decoderReject;
      this._decoderReject = null;
      try { this.decoderWorker?.postMessage({ type: 'unload' }); } catch { /* ignore */ }
      try { this.decoderWorker?.terminate(); } catch { /* ignore */ }
      this.decoderWorker = null;
      if (rej) rej(this._abortError('Decode audio dibatalkan oleh pengguna.'));
    }
    if ((engineId === 'all' || engineId === 'export') && this.exportWorker && this.exportPending.size === 0) {
      clearTimeout(this._exportCancelTimer);
      clearTimeout(this._exportUnloadTimer);
      this._exportCancelTimer = null;
      this._exportUnloadTimer = null;
      this._exportCancelling = false;
      try { this.exportWorker.terminate(); } catch { /* ignore */ }
      this.exportWorker = null;
    }
    if ((engineId === 'all' || engineId === 'encoder') && (this.encoderWorker || this._encoderReject || this.runtimeStates['higgs-audio-encoder'])) {
      const rej = this._encoderReject;
      this._encoderReject = null;
      try { this.encoderWorker?.postMessage({ type: 'unload' }); } catch { /* ignore */ }
      try { this.encoderWorker?.terminate(); } catch { /* ignore */ }
      this.encoderWorker = null;
      this._setRuntime('higgs-audio-encoder', null);
      if (rej) rej(this._abortError('Ekstraksi Voice Cloning dibatalkan oleh pengguna.'));
    }
    if ((engineId === 'all' || engineId === 'asr') && (this.asrWorker || this._asrReject || this.runtimeStates['whisper-large-v3-turbo'])) {
      const rej = this._asrReject;
      this._asrReject = null;
      try { this.asrWorker?.postMessage({ type: 'unload' }); } catch { /* ignore */ }
      try { this.asrWorker?.terminate(); } catch { /* ignore */ }
      this.asrWorker = null;
      this._setRuntime('whisper-large-v3-turbo', null);
      if (rej) rej(this._abortError('Auto-transkrip Whisper dibatalkan oleh pengguna.'));
    }
  }

  _abortError(message = 'Dibatalkan oleh pengguna.') {
    return Object.assign(new Error(message), { name: 'AbortError', code: 'aborted' });
  }

  /** F-16: Reset active stall watchdogs after browser tab wakes from background/sleep so iOS suspend never triggers false timeouts. */
  notifyPageVisibility(visible) {
    if (!visible) return;
    for (const resetFn of this._activeWatchdogs) {
      try { resetFn(); } catch { /* ignore */ }
    }
  }

  /** F-16: Best-effort flush of current job checkpoint before iOS suspends or hides the tab. */
  async flushActiveCheckpoint() {
    if (typeof this._flushCheckpointFn === 'function') {
      try { await this._flushCheckpointFn(); } catch { /* ignore */ }
    }
  }

  cancelSynthesis() {
    this.activeSynthesisAbort = true;
    // QA-05 Target 1: Immediately terminate & reject OmniVoice if still initializing
    if (this._omniInitReject) {
      this.unload('omnivoice');
    } else if (this.omniWorker) {
      try { this.omniWorker.postMessage({ type: 'cancel' }); } catch { /* ignore */ }
    }
    if (this.decoderWorker || this._decoderReject) {
      this.unload('decoder');
    }
    // QA-05 Target 2: Immediately abort active ArboTTS chunks/pool & reject pending Promises
    if (this._arboPending.size > 0 || this._arboSpawning.size > 0) {
      this.unload('arbo');
    }
    // v3.7.0 (P1-2): Abort WAV assembly cleanly with _exportCancelling window so lowMemory devices
    // do not prematurely terminate exportWorker while OPFS SyncAccessHandle is still closing.
    if (this.exportWorker && this.exportPending.size > 0) {
      const wavEntries = [...this.exportPending.entries()].filter(([, req]) => req.kind === 'assemble-wav');
      if (wavEntries.length > 0) {
        this._exportCancelling = true;
        clearTimeout(this._exportCancelTimer);
        clearTimeout(this._exportUnloadTimer);
        const abortErr = this._abortError('Penyusunan audio dibatalkan oleh pengguna.');
        for (const [reqId, req] of wavEntries) {
          try { this.exportWorker.postMessage({ type: 'cancel-export', targetRequestId: reqId }); } catch { /* ignore */ }
          this.exportPending.delete(reqId);
          req.reject(abortErr);
        }
        this._scheduleExportCancelCleanup(this.exportWorker, {
          preserveFiles: this._protectedTempWav ? [this._protectedTempWav] : null,
        });
      }
    }
  }

  cancelCloning() {
    this._cloningAborted = true;
    if (this._encoderOnOmni) {
      this._encoderOnOmni = false;
      this.unload('omnivoice');
    }
    if (this.encoderWorker || this._encoderReject) {
      this.unload('encoder');
    }
    if (this.asrWorker || this._asrReject) {
      this.unload('asr');
    }
  }

  // ─── Background Streaming Export Worker Bridge (V3) ────────────────────────

  _ensureExportWorker() {
    if (this.exportWorker) return this.exportWorker;
    // Classic Worker so importScripts('../vendor/lamejs.min.js') works natively
    const w = new Worker('./workers/export-worker.js');
    w.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;
      const req = this.exportPending.get(msg.requestId);
      if (!req) return;
      if (msg.type === 'progress') {
        req.onProgress?.(msg.percent, msg.detail);
      } else if (msg.type === 'result') {
        this.exportPending.delete(msg.requestId);
        req.resolve(msg);
      } else if (msg.type === 'error') {
        this.exportPending.delete(msg.requestId);
        const err = new Error(msg.message || 'Export worker gagal');
        if (msg.code) err.code = msg.code;
        if (msg.code === 'aborted') err.name = 'AbortError';
        req.reject(err);
      }
    };
    w.onerror = (err) => {
      const e = new Error(err?.message || 'Export worker terhenti');
      for (const [id, req] of this.exportPending.entries()) {
        this.exportPending.delete(id);
        req.reject(e);
      }
      try { w.terminate(); } catch { /* ignore */ }
      this.exportWorker = null;
    };
    this.exportWorker = w;
    return w;
  }

  async _callExportWorker(payload, { transfers = [], onProgress = null } = {}) {
    clearTimeout(this._exportCancelTimer);
    clearTimeout(this._exportUnloadTimer);
    this._exportCancelTimer = null;
    this._exportUnloadTimer = null;
    this._exportCancelling = false;

    const w = this._ensureExportWorker();
    const requestId = ++this.exportSeq;
    try {
      return await new Promise((resolve, reject) => {
        this.exportPending.set(requestId, { resolve, reject, onProgress, kind: payload.type || 'export' });
        w.postMessage({ ...payload, requestId }, transfers);
      });
    } finally {
      // On low-memory phones, release export-worker after completion, EXCEPT while cancelExport() is waiting
      // for the worker to close OPFS SyncAccessHandle & delete temp ZIP files (v3.6.4 race fix).
      if (this.capabilities.lowMemory && this.exportPending.size === 0 && !this._exportCancelling) {
        this.unload('export');
      }
    }
  }

  async assembleWavFromJob({ jobId, chunksMeta, expectedTotalChunks = null, sampleRate = 24000, onProgress = null }) {
    const gains = computeLevelingGains(chunksMeta);
    const res = await this._callExportWorker(
      { type: 'assemble-wav', jobId, chunksMeta, expectedTotalChunks, gains, sampleRate },
      { onProgress }
    );
    return { wavBlob: res.blob, totalSamples: res.totalSamples, tempWavFile: res.tempExportFile || null };
  }

  _assertContiguousChunks(chunksMeta, totalChunks) {
    const sorted = [...(chunksMeta || [])].sort((a, b) => (a?.index ?? -1) - (b?.index ?? -1));
    const unique = [];
    for (const c of sorted) {
      if (!c || typeof c.index !== 'number') continue;
      if (unique.length === 0 || unique[unique.length - 1].index !== c.index) {
        unique.push(c);
      }
    }
    if (unique.length !== totalChunks) {
      return { ok: false, unique, missingIndex: unique.findIndex((c, i) => c.index !== i) };
    }
    for (let i = 0; i < totalChunks; i++) {
      if (unique[i].index !== i) {
        return { ok: false, unique, missingIndex: i };
      }
    }
    return { ok: true, unique, missingIndex: -1 };
  }

  async exportMp3FromJob({ jobId, chunksMeta, sampleRate = 24000, meta = {}, onProgress = null }) {
    const gains = computeLevelingGains(chunksMeta);
    const res = await this._callExportWorker(
      { type: 'export-mp3-job', jobId, chunksMeta, gains, sampleRate, meta },
      { onProgress }
    );
    return res.blob;
  }

  async exportMp3FromAudio({ pcm16 = null, wavBlob = null, sampleRate = 24000, meta = {}, onProgress = null }) {
    const transfers = [];
    let copy16 = null;
    if (pcm16 instanceof Int16Array) {
      copy16 = new Int16Array(pcm16);
      transfers.push(copy16.buffer);
    }
    const res = await this._callExportWorker(
      { type: 'export-mp3-buffer', pcm16: copy16, wavBlob, sampleRate, meta },
      { transfers, onProgress }
    );
    return res.blob;
  }

  async exportSplitZipFromJob({
    jobId,
    chunksMeta,
    sampleRate = 24000,
    format = 'mp3',
    partMinutes = 5,
    splitMode = null,
    baseName = 'ai-voice',
    meta = {},
    onProgress = null,
  }) {
    const gains = computeLevelingGains(chunksMeta);
    const res = await this._callExportWorker(
      { type: 'export-zip-job', jobId, chunksMeta, gains, sampleRate, format, partMinutes, splitMode, baseName, meta },
      { onProgress }
    );
    return {
      blob: res.blob,
      tempExportFile: res.tempExportFile || null,
      usedOpfsStreaming: !!res.usedOpfsStreaming,
      partCount: res.partCount || 1,
    };
  }

  setProtectedTempWav(tempWavFile = null) {
    this._protectedTempWav = tempWavFile || null;
  }

  _scheduleExportCancelCleanup(w, { preserveFiles = null } = {}) {
    const keepList = Array.isArray(preserveFiles) && preserveFiles.length > 0
      ? preserveFiles.filter(Boolean)
      : this._protectedTempWav
      ? [this._protectedTempWav]
      : null;

    // Give worker a clean window to abort stream loop, close SyncAccessHandle, and delete OPFS temp file
    this._exportCancelTimer = setTimeout(() => {
      this._exportCancelTimer = null;
      if (this.exportWorker === w && this.exportPending.size === 0) {
        try {
          w.postMessage({ type: 'cleanup-export-temp', tempExportFile: null, preserveFiles: keepList });
        } catch { /* ignore */ }
        this._exportUnloadTimer = setTimeout(() => {
          this._exportUnloadTimer = null;
          this._exportCancelling = false;
          if (this.capabilities.lowMemory && this.exportWorker === w && this.exportPending.size === 0) {
            this.unload('export');
          }
          // Fallback direct OPFS cleanup in case worker terminated before processing cleanup message
          this.cleanupExportTemp(null, { preserveFiles: keepList }).catch(() => {});
        }, 350);
      } else {
        this._exportCancelling = false;
      }
    }, 250);
  }

  cancelExport({ preserveFiles = null } = {}) {
    if (!this.exportWorker || this.exportPending.size === 0) return false;
    this._exportCancelling = true;
    clearTimeout(this._exportCancelTimer);
    clearTimeout(this._exportUnloadTimer);

    const abortErr = this._abortError('Ekspor dibatalkan oleh pengguna.');
    for (const [reqId, req] of this.exportPending.entries()) {
      try {
        this.exportWorker.postMessage({ type: 'cancel-export', targetRequestId: reqId });
      } catch { /* ignore */ }
      this.exportPending.delete(reqId);
      req.reject(abortErr);
    }
    this._scheduleExportCancelCleanup(this.exportWorker, { preserveFiles });
    return true;
  }

  async cleanupExportTemp(tempExportFile = null, { preserveFiles = null } = {}) {
    const keepList = !tempExportFile && Array.isArray(preserveFiles) && preserveFiles.length > 0
      ? preserveFiles.filter(Boolean)
      : !tempExportFile && this._protectedTempWav
      ? [this._protectedTempWav]
      : null;

    if (this.exportWorker) {
      try {
        this.exportWorker.postMessage({ type: 'cleanup-export-temp', tempExportFile, preserveFiles: keepList });
        return;
      } catch { /* fallback to direct OPFS cleanup */ }
    }
    if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
      try {
        const root = await navigator.storage.getDirectory();
        if (tempExportFile) {
          const dir = await root.getDirectoryHandle('studio-exports', { create: false });
          await dir.removeEntry(tempExportFile);
        } else if (keepList && keepList.length > 0) {
          const keepSet = new Set(keepList);
          const dir = await root.getDirectoryHandle('studio-exports', { create: false });
          const toDelete = [];
          for await (const [name] of dir.entries()) {
            if (!keepSet.has(name)) toDelete.push(name);
          }
          for (const name of toDelete) {
            await dir.removeEntry(name, { recursive: true }).catch(() => {});
          }
        } else {
          await root.removeEntry('studio-exports', { recursive: true });
        }
      } catch { /* not present */ }
    }
  }

  // ─── ArboTTS (Paradee-8M WASM SIMD + Multi-Worker Pool V3) ─────────────────

  _spawnArboWorker(modelBuffer, vocab, onStatus = null) {
    return new Promise((resolve, reject) => {
      const worker = new Worker('./workers/arbo-worker.js', { type: 'module' });
      let settled = false;
      const cleanup = () => {
        worker.onerror = null;
        worker.onmessage = null;
        this._arboSpawning.delete(entry);
      };
      const finish = (fn, val, terminateWorker = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (terminateWorker) {
          try { worker.terminate(); } catch { /* ignore */ }
        }
        fn(val);
      };
      const entry = {
        worker,
        cancel: (err) => finish(reject, err || this._abortError('Pemuatan ArboTTS dibatalkan oleh pengguna.'), true),
      };
      this._arboSpawning.add(entry);

      worker.onerror = (err) => {
        finish(reject, Object.assign(new Error(err?.message || 'ArboTTS worker error'), { code: 'worker-crashed' }), true);
      };
      worker.onmessage = (e) => {
        if (settled) return;
        const msg = e.data;
        if (!msg) return;
        if (msg.type === 'progress') {
          onStatus?.({ stage: 'loading', percent: 75, detail: msg.detail });
        } else if (msg.type === 'ready') {
          finish(resolve, worker, false);
        } else if (msg.type === 'error') {
          finish(reject, Object.assign(new Error(msg.message), { code: msg.code || 'arbo-init-failed' }), true);
        }
      };
      const copy = modelBuffer.slice(0);
      worker.postMessage(
        { type: 'init', modelBuffer: copy, vocab, lowMemory: !!this.capabilities.lowMemory },
        [copy]
      );
    });
  }

  async ensureArboReady(onStatus, { abortOnCancel = false } = {}) {
    if (abortOnCancel && this.activeSynthesisAbort) {
      throw this._abortError('Pemuatan ArboTTS dibatalkan oleh pengguna.');
    }
    if (this._arboInitPromise) {
      await this._arboInitPromise;
      if (abortOnCancel && this.activeSynthesisAbort) {
        throw this._abortError('Pemuatan ArboTTS dibatalkan oleh pengguna.');
      }
      if (this.arboReady && this.arboWorker) return { backend: 'wasm-simd' };
    }

    const initTask = (async () => {
      // QA-05 Target 3: Safe OmniVoice -> ArboTTS GPU teardown before activating ArboTTS worker.
      // Zero delay if OmniVoice is already unloaded; 250ms Metal VRAM reclamation cooldown on lowMemory phones only when active.
      if (this.omniWorker || this.runtimeStates['omnivoice-core']) {
        const gpuCooldown = this.capabilities.lowMemory && this.omniWorker ? 250 : 0;
        await this.releaseOmniWorkerCleanly(gpuCooldown, { timeoutMs: 1200 });
      }
      if (this.decoderWorker || this._decoderReject) {
        this.unload('decoder');
      }

      if (abortOnCancel && this.activeSynthesisAbort) {
        throw this._abortError('Pemuatan ArboTTS dibatalkan oleh pengguna.');
      }
      if (this.arboReady && this.arboWorker) return { backend: 'wasm-simd' };

      const data = await getArboModelData();
    if (abortOnCancel && this.activeSynthesisAbort) {
      throw this._abortError('Pemuatan ArboTTS dibatalkan oleh pengguna.');
    }
    if (!data) {
      throw Object.assign(
        new Error('Model ArboTTS Fast belum diunduh atau belum lengkap. Unduh ArboTTS terlebih dahulu.'),
        { code: 'models-gone' }
      );
    }

    this._setRuntime('arbo-paradee-8m', 'loading');
    onStatus?.({ stage: 'loading', percent: 30, detail: 'Memuat ArboTTS ke runtime WebAssembly SIMD...' });

    let spawned = null;
    try {
      if (this.arboWorker) {
        try { this.arboWorker.terminate(); } catch { /* ignore */ }
        this.arboWorker = null;
        this.arboReady = false;
      }
      spawned = await this._spawnArboWorker(data.modelBuffer, data.vocab, onStatus);
      if (abortOnCancel && this.activeSynthesisAbort) {
        try { spawned.terminate(); } catch { /* ignore */ }
        throw this._abortError('Pemuatan ArboTTS dibatalkan oleh pengguna.');
      }
      this.arboWorker = spawned;
      this.arboReady = true;
      this._setRuntime('arbo-paradee-8m', 'active');
      return { backend: 'wasm-simd' };
    } catch (err) {
      if (spawned && spawned !== this.arboWorker) {
        try { spawned.terminate(); } catch { /* ignore */ }
      }
      this.unload('arbo');
      throw err;
    }
    })();

    this._arboInitPromise = initTask;
    try {
      return await initTask;
    } finally {
      if (this._arboInitPromise === initTask) this._arboInitPromise = null;
    }
  }

  _runArboChunk(worker, { text, lang, speed, dspRecipe, leadMs = 60, trailMs = 100 }) {
    const jobId = ++this.jobSeq;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const resetWatchdog = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          finish(reject, Object.assign(new Error('ArboTTS tidak merespons (timeout 60 dtk).'), { code: 'timeout' }));
        }, 60000);
      };
      const cleanup = () => {
        clearTimeout(timer);
        this._activeWatchdogs.delete(resetWatchdog);
        worker.removeEventListener('message', handler);
        worker.removeEventListener('error', onErr);
        this._arboPending.delete(entry);
      };
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(val);
      };
      const entry = {
        worker,
        cancel: (err) => finish(reject, err || this._abortError('Proses ArboTTS dibatalkan oleh pengguna.')),
      };
      this._arboPending.add(entry);
      this._activeWatchdogs.add(resetWatchdog);
      resetWatchdog();
      const onErr = (err) => {
        finish(reject, Object.assign(new Error(err?.message || 'ArboTTS worker terhenti'), { code: 'worker-crashed' }));
      };
      const handler = (e) => {
        const msg = e.data;
        if (!msg || msg.jobId !== jobId) return;
        if (msg.type === 'audio') finish(resolve, msg);
        else finish(reject, Object.assign(new Error(msg.message || 'Gagal sintesis ArboTTS'), { code: msg.code }));
      };

      worker.addEventListener('message', handler);
      worker.addEventListener('error', onErr);
      try {
        worker.postMessage({
          type: 'synthesize',
          jobId,
          text,
          lang: lang === 'en' ? 'en' : 'id',
          speed,
          dspRecipe,
          leadMs,
          trailMs,
          outputInt16: true,
        });
      } catch (postErr) {
        finish(reject, postErr);
      }
    });
  }

  async synthesizeArbo({
    jobId: externalJobId = null,
    title = 'ArboTTS',
    text,
    lang = 'id',
    speakerId = 'arbo',
    customDsp = null,
    speed = 1.0,
    pauseMs = 300,
    perfPrefs = null,
    resumeJob = null,
    onChunkReady = null,
    onProgress = null,
  }) {
    this.activeSynthesisAbort = false;
    await this.ensureArboReady(onProgress, { abortOnCancel: true });

    const speaker = SPEAKERS[speakerId] || SPEAKERS.arbo;
    const dspRecipe = customDsp || speaker.dsp;

    const rawChunks = resumeJob?.chunks || splitArboText(text);
    const jobId = resumeJob?.id || externalJobId || `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const completedChunks = resumeJob?.completedChunks ? [...resumeJob.completedChunks] : [];
    const startIdx = completedChunks.length;

    const totalChunks = rawChunks.length;
    const tStart = performance.now();
    let renderedAudioSec = 0;

    // Spin up Multi-Worker Pool respecting user's Pengaturan Lanjutan (arboWorkers: 0=auto, 1..4)
    const remaining = totalChunks - startIdx;
    const prefWorkers = parseInt(perfPrefs?.arboWorkers, 10) || 0;
    const autoWorkers = remaining >= 4
      ? (this.capabilities.lowMemory ? 2 : Math.min(4, Math.max(2, (this.capabilities.cores || 2) - 1)))
      : 1;
    const desiredWorkers = remaining <= 1
      ? 1
      : prefWorkers > 0
      ? Math.min(remaining, Math.max(1, Math.min(4, prefWorkers)))
      : autoWorkers;

    if (this._arboPoolIdleTimer) {
      clearTimeout(this._arboPoolIdleTimer);
      this._arboPoolIdleTimer = null;
    }
    const workers = [this.arboWorker];
    if (desiredWorkers > 1) {
      const data = await getArboModelData();
      if (data) {
        const needExtra = Math.max(0, desiredWorkers - 1 - this.arboPool.length);
        if (needExtra > 0) {
          onProgress?.({
            stage: 'loading',
            percent: Math.round((startIdx / Math.max(1, totalChunks)) * 100),
            detail: `Menyiapkan ${desiredWorkers} worker paralel ArboTTS untuk teks panjang...`,
          });
          // v3.8.0: Spawn extra ArboTTS workers concurrently via Promise.allSettled (3-4x faster startup)
          const spawned = await Promise.allSettled(
            Array.from({ length: needExtra }, () => this._spawnArboWorker(data.modelBuffer, data.vocab))
          );
          if (this.activeSynthesisAbort) {
            for (const r of spawned) {
              if (r.status === 'fulfilled' && r.value) {
                try { r.value.terminate(); } catch { /* ignore */ }
              }
            }
            this._releaseArboExtraPool();
            throw this._abortError('Proses ArboTTS dibatalkan oleh pengguna.');
          }
          for (const r of spawned) {
            if (r.status === 'fulfilled' && r.value) {
              this.arboPool.push(r.value);
            }
          }
        }
        workers.push(...this.arboPool.slice(0, desiredWorkers - 1));
      }
    }

    const checkpointBase = {
      id: jobId,
      engine: 'arbo',
      title,
      text: text.slice(0, 800),
      lang,
      speakerId,
      customDsp,
      speed,
      pauseMs,
      totalChunks,
      chunks: rawChunks,
      completedChunks,
      status: 'running',
    };

    const computeArboJoinMeta = (chunk) => {
      if (typeof chunk?.pauseMs === 'number' && Number.isFinite(chunk.pauseMs) && chunk.pauseMs >= 0) {
        return { gapMs: Math.round(chunk.pauseMs), crossfadeMs: 0 };
      }
      if (chunk?.boundary === 'continuation') {
        return { gapMs: 0, crossfadeMs: 14 };
      }
      if (chunk?.boundary === 'paragraph') {
        return { gapMs: Math.max(pauseMs, 550), crossfadeMs: 0 };
      }
      return { gapMs: Math.max(0, pauseMs), crossfadeMs: 0 };
    };

    // Parallel execution with ordered disk persistence & streaming delivery
    const pendingResults = new Map(); // idx -> { pcm16, pauseAfterMs, crossfadeMs, latencyMs, rms, peak, peaks }
    let nextToAssign = startIdx;
    let nextToCommit = startIdx;
    let totalLatencyMs = 0;
    let poolError = null;
    const cpInterval = totalChunks >= 24 ? 4 : 2;

    // Serialized ordered commit queue prevents concurrent multi-worker out-of-order writes & preserves completed chunks on cancel
    let flushChain = Promise.resolve();
    const _flushOrderedInner = async () => {
      while (pendingResults.has(nextToCommit)) {
        const curIdx = nextToCommit;
        const res = pendingResults.get(curIdx);
        pendingResults.delete(curIdx);

        const meta = await writeJobChunk(jobId, curIdx, res.pcm16, {
          sampleRate: 24000,
          pauseBeforeMs: curIdx === 0 ? Math.max(0, rawChunks[0]?.pauseBeforeMs || 0) : 0,
          pauseAfterMs: res.pauseAfterMs,
          crossfadeMs: res.crossfadeMs || 0,
          boundary: rawChunks[curIdx]?.boundary || 'sentence',
          rms: res.rms,
          peak: res.peak,
          peaks: res.peaks,
        });
        completedChunks.push(meta);
        renderedAudioSec += meta.duration;
        totalLatencyMs += res.latencyMs || 0;

        onChunkReady?.({
          jobId,
          chunkIndex: curIdx,
          totalChunks,
          pcm16: res.pcm16,
          pauseAfterMs: res.pauseAfterMs,
          crossfadeMs: res.crossfadeMs || 0,
          meta,
        });

        nextToCommit = curIdx + 1;

        const elapsedSec = (performance.now() - tStart) / 1000;
        const doneThisRun = nextToCommit - startIdx;
        const chunksLeft = totalChunks - nextToCommit;
        const etaSec = doneThisRun > 0 ? (elapsedSec / doneThisRun) * chunksLeft : 0;
        const speedX = elapsedSec > 0.1 && renderedAudioSec > 0 ? renderedAudioSec / elapsedSec : 0;
        const pct = Math.min(99, Math.round((nextToCommit / totalChunks) * 100));

        onProgress?.({
          stage: 'generating',
          percent: pct,
          doneChunks: nextToCommit,
          totalChunks,
          etaSec,
          speedX,
          detail:
            totalChunks > 1
              ? `ArboTTS (${workers.length}x worker): bagian ${nextToCommit}/${totalChunks}${etaSec > 1 ? ` • Sisa ${formatEta(etaSec)}` : ''}`
              : 'Menghasilkan audio (Paradee-8M)...',
        });

        // v3.8.0: Adaptive checkpoint cadence (every 4 chunks on 24+ chunk scripts) cuts IDB write amplification by 50%
        if (totalChunks >= 4 && (nextToCommit % cpInterval === 0 || nextToCommit === totalChunks)) {
          await saveJobCheckpoint({ ...checkpointBase, completedChunks: [...completedChunks], status: 'running' });
        }
      }
    };
    const flushOrdered = () => {
      const next = flushChain.then(_flushOrderedInner);
      flushChain = next.catch(() => {});
      return next;
    };

    const flushArboCheckpoint = async () => {
      if (completedChunks.length > 0 && completedChunks.length < totalChunks) {
        await saveJobCheckpoint({ ...checkpointBase, completedChunks: [...completedChunks], status: 'paused' }).catch(() => {});
      }
    };
    this._flushCheckpointFn = flushArboCheckpoint;

    try {
      const workerLoops = workers.map(async (w) => {
        while (!this.activeSynthesisAbort && !poolError) {
          const idx = nextToAssign++;
          if (idx >= totalChunks) break;
          const chunk = rawChunks[idx];
          const prevChunk = idx > 0 ? rawChunks[idx - 1] : null;
          const isContIn = prevChunk?.boundary === 'continuation';
          const isContOut = chunk?.boundary === 'continuation';
          const { gapMs, crossfadeMs } = computeArboJoinMeta(chunk);
          try {
            const res = await this._runArboChunk(w, {
              text: chunk.text,
              lang,
              speed,
              dspRecipe,
              leadMs: isContIn ? 30 : 60,
              trailMs: isContOut ? 35 : 100,
            });
            pendingResults.set(idx, {
              pcm16: res.pcm16,
              pauseAfterMs: gapMs,
              crossfadeMs,
              latencyMs: res.latencyMs || 0,
              rms: res.rms,
              peak: res.peak,
              peaks: res.peaks,
            });
            await flushOrdered();
          } catch (err) {
            if (!this.activeSynthesisAbort && err?.code !== 'aborted' && !poolError) {
              poolError = err;
            }
            break;
          }
        }
      });

      await Promise.all(workerLoops);
      await flushOrdered();

      if (this.activeSynthesisAbort) {
        // Discard any non-contiguous future chunks so resume starts cleanly from completedChunks.length
        pendingResults.clear();
        if (completedChunks.length > 0 && completedChunks.length < totalChunks) {
          await saveJobCheckpoint({ ...checkpointBase, completedChunks: [...completedChunks], status: 'paused' });
        }
        throw Object.assign(new Error('Dibatalkan oleh pengguna. Progres bagian yang sudah selesai disimpan dan bisa dilanjutkan.'), {
          name: 'AbortError',
          code: 'aborted',
          resumable: completedChunks.length > 0,
        });
      }
      if (poolError) {
        if (completedChunks.length > 0 && completedChunks.length < totalChunks) {
          await saveJobCheckpoint({ ...checkpointBase, completedChunks: [...completedChunks], status: 'paused' });
        }
        throw poolError;
      }

      if (this.activeSynthesisAbort) {
        throw this._abortError('Dibatalkan oleh pengguna.');
      }
      // F-01: Verify contiguous chunk completeness 0..totalChunks-1 before assembling final WAV
      const arboCheck = this._assertContiguousChunks(completedChunks, totalChunks);
      if (!arboCheck.ok) {
        if (arboCheck.unique.length > 0) {
          await saveJobCheckpoint({ ...checkpointBase, completedChunks: arboCheck.unique, status: 'paused' }).catch(() => {});
        }
        throw Object.assign(
          new Error(`Bagian audio belum lengkap (${arboCheck.unique.length}/${totalChunks}). Klik "Lanjutkan Render" untuk melengkapi bagian yang terlewat.`),
          { code: 'incomplete-chunks', resumable: arboCheck.unique.length > 0 }
        );
      }
      completedChunks.length = 0;
      completedChunks.push(...arboCheck.unique);

      // Assemble streaming WAV in export-worker (keeps main-thread RAM flat!)
      onProgress?.({ stage: 'assembling', percent: 99, detail: 'Menyusun file audio akhir (background worker)...' });
      const { wavBlob, totalSamples, tempWavFile } = await this.assembleWavFromJob({
        jobId,
        chunksMeta: completedChunks,
        expectedTotalChunks: totalChunks,
        sampleRate: 24000,
      });
      if (this.activeSynthesisAbort) {
        if (tempWavFile) this.cleanupExportTemp(tempWavFile).catch(() => {});
        throw this._abortError('Dibatalkan oleh pengguna.');
      }
      const duration = totalSamples / 24000;
      const peaks = mergeSummaryPeaks(completedChunks, 72);
      const wallMs = Math.round(performance.now() - tStart);
      if (renderedAudioSec > 0) {
        recordRunRtf({ engine: 'arbo', numStep: 0, audioSec: renderedAudioSec, wallMs });
      }

      await saveJobCheckpoint({ ...checkpointBase, completedChunks: [...completedChunks], status: 'done' });
      onProgress?.({ stage: 'done', percent: 100, detail: 'Audio selesai dibuat' });

      return {
        jobId,
        wavBlob,
        tempWavFile: tempWavFile || null,
        peaks,
        duration,
        sampleRate: 24000,
        chunksMeta: completedChunks,
        latencyMs: wallMs,
        engine: 'arbo',
        backend: workers.length > 1 ? `wasm-simd (${workers.length}x pool)` : 'wasm-simd',
      };
    } finally {
      if (this._flushCheckpointFn === flushArboCheckpoint) this._flushCheckpointFn = null;
      if (this.capabilities.lowMemory || this.activeSynthesisAbort) {
        this._releaseArboExtraPool();
      } else if (this.arboPool.length > 0) {
        this._arboPoolIdleTimer = setTimeout(() => this._releaseArboExtraPool(), 45000);
      }
    }
  }

  // ─── OmniVoice (WebGPU Custom Engine + Micro-Batch Decode + Disk Streaming V3) ─

  async ensureOmniVoiceReady({ forceCPU = false, localOnly = true, skipDecoder = null, abortOnCancel = false, onStatus } = {}) {
    if (abortOnCancel && this.activeSynthesisAbort) {
      throw this._abortError('Pemuatan OmniVoice dibatalkan oleh pengguna.');
    }
    if (this.omniReady && this.omniWorker) {
      return { backend: this.omniBackend };
    }

    if (!forceCPU && !this.capabilities.canRunOmniVoiceWebGPU && this.capabilities.lowMemory) {
      throw Object.assign(
        new Error('Browser perangkat ini belum mendukung WebGPU 16-bit (shader-f16) yang dibutuhkan OmniVoice di HP. Gunakan ArboTTS Fast (9 MB).'),
        { code: 'no-engine' }
      );
    }

    this.unload('arbo');
    this.unload('decoder');
    this.unload('encoder');
    this.unload('asr');
    if (this.capabilities.lowMemory) {
      this.unload('export');
      releaseIdleDownloadWorker();
    }

    if (abortOnCancel && this.activeSynthesisAbort) {
      throw this._abortError('Pemuatan OmniVoice dibatalkan oleh pengguna.');
    }

    this._setRuntime('omnivoice-core', 'loading');
    onStatus?.({ stage: 'loading', percent: 10, detail: 'Memuat OmniVoice Pro dari penyimpanan lokal...' });

    let worker = null;
    try {
      const res = await new Promise((resolve, reject) => {
        if (this.omniWorker || this._omniInitReject) {
          this.unload('omnivoice');
          this._setRuntime('omnivoice-core', 'loading');
        }
        worker = new Worker('./workers/tts-worker.js', { type: 'module' });
        this.omniWorker = worker;

        let settled = false;
        let cancelled = false;

        const cleanupInit = () => {
          worker.removeEventListener('message', onMsg);
          worker.onerror = null;
          if (this._omniInitReject === cancelInit) {
            this._omniInitReject = null;
          }
        };

        const settleResolve = (val) => {
          if (settled) return;
          settled = true;
          cleanupInit();
          resolve(val);
        };

        const settleReject = (err) => {
          if (settled) return;
          settled = true;
          cleanupInit();
          reject(err);
        };

        const cancelInit = (err) => {
          cancelled = true;
          settleReject(err || this._abortError('Pemuatan OmniVoice dibatalkan oleh pengguna.'));
        };
        this._omniInitReject = cancelInit;

        worker.onerror = (err) => {
          if (settled || cancelled || this.omniWorker !== worker) return;
          this.omniReady = false;
          settleReject(Object.assign(new Error(err?.message || 'OmniVoice worker error'), { code: 'worker-crashed' }));
        };

        const onMsg = (e) => {
          if (settled || cancelled || this.omniWorker !== worker) return;
          const msg = e.data;
          if (!msg) return;
          if (msg.type === 'plan') {
            if (localOnly && msg.filesToDownload > 0) {
              settleReject(Object.assign(new Error('OmniVoice Pro belum lengkap di penyimpanan lokal. Unduh terlebih dahulu di Model Manager.'), { code: 'models-gone' }));
              return;
            }
            worker.postMessage({ type: 'start-download' });
            return;
          }
          if (msg.type === 'progress') {
            let percent = null;
            if (msg.totalBytes && msg.loadedBytes != null) {
              percent = Math.min(99, Math.round((msg.loadedBytes / msg.totalBytes) * 100));
            }
            onStatus?.({
              stage: msg.stage || 'loading',
              percent,
              loadedBytes: msg.loadedBytes,
              totalBytes: msg.totalBytes,
              detail: msg.detail || 'Memuat OmniVoice...',
            });
            return;
          }
          if (msg.type === 'ready') {
            if (abortOnCancel && this.activeSynthesisAbort) {
              settleReject(this._abortError('Pemuatan OmniVoice dibatalkan oleh pengguna.'));
              return;
            }
            this.omniReady = true;
            this.omniBackend = msg.backend;
            worker.addEventListener('message', (ev) => {
              if (this.omniWorker === worker && ev.data?.type === 'error' && ev.data?.code === 'gpu-lost') {
                this.unload('omnivoice');
              }
            });
            settleResolve({ backend: msg.backend, encoderCached: msg.encoderCached });
            return;
          }
          if (msg.type === 'error') {
            this.omniReady = false;
            settleReject(Object.assign(new Error(msg.message || 'Gagal memuat OmniVoice'), { code: msg.code }));
          }
        };

        worker.addEventListener('message', onMsg);
        // V3.3: Respect explicit skipDecoder preference (defaults to ON on lowMemory WebGPU)
        const resolvedSkipDecoder = skipDecoder !== null
          ? !!(skipDecoder && this.capabilities.canRunOmniVoiceWebGPU && !forceCPU)
          : !!(this.capabilities.lowMemory && this.capabilities.canRunOmniVoiceWebGPU && !forceCPU);
        worker.postMessage({
          type: 'init',
          modelBaseUrl: HF_OMNIVOICE_BASE,
          forceCPU,
          confirmDownload: false,
          lowMemory: this.capabilities.lowMemory,
          localOnly,
          skipDecoder: resolvedSkipDecoder,
        });
      });

      // Guard race between 'ready' resolution and a same-tick cancel/unload
      if (this.omniWorker !== worker || !this.omniReady || (abortOnCancel && this.activeSynthesisAbort)) {
        throw this._abortError('Pemuatan OmniVoice dibatalkan oleh pengguna.');
      }

      this._setRuntime('omnivoice-core', 'active');
      return res;
    } catch (err) {
      if (!worker || this.omniWorker === worker || this.runtimeStates['omnivoice-core'] === 'loading') {
        this.unload('omnivoice');
      }
      throw err;
    }
  }

  _omniRunOneChunk(payload, { onStepProgress = null, onRefInfo = null } = {}) {
    const worker = this.omniWorker;
    if (!worker) {
      return Promise.reject(this._abortError('Worker OmniVoice tidak aktif.'));
    }
    return new Promise((resolve, reject) => {
      // Heartbeat-reset stall watchdog (90 s with zero step progress) prevents silent GPU hang (BUG-11)
      let settled = false;
      let stallTimer = null;
      const resetWatchdog = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          finish(
            reject,
            Object.assign(
              new Error('GPU/OmniVoice tidak merespons selama 90 detik (stalled). Coba ulangi atau pilih Mode Pacing Ketat di Pengaturan Lanjutan.'),
              { code: 'timeout' }
            )
          );
          if (this.omniWorker === worker) this.unload('omnivoice');
        }, 90000);
      };
      const cleanup = () => {
        clearTimeout(stallTimer);
        this._activeWatchdogs.delete(resetWatchdog);
        worker.removeEventListener('message', handler);
        if (this._omniActiveReject === cancelActive) {
          this._omniActiveReject = null;
        }
      };
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(val);
      };
      const cancelActive = (err) => finish(reject, err || this._abortError('Sintesis OmniVoice dibatalkan oleh pengguna.'));
      this._omniActiveReject = cancelActive;
      this._activeWatchdogs.add(resetWatchdog);

      const handler = (e) => {
        if (settled) return;
        const msg = e.data;
        if (!msg) return;
        resetWatchdog();
        if (msg.type === 'ref-info') {
          onRefInfo?.({ key: msg.key, pitch: msg.pitch });
          return;
        }
        if (msg.type === 'progress') {
          onStepProgress?.(msg);
          return;
        }
        if (msg.type === 'error' && msg.code === 'gpu-lost') {
          finish(reject, Object.assign(new Error(msg.message), { code: 'gpu-lost' }));
          return;
        }
        if (msg.jobId !== undefined && msg.jobId !== payload.jobId) return;
        if (msg.type === 'audio' || msg.type === 'tokens-ready') {
          finish(resolve, msg);
        } else if (msg.type === 'cancelled') {
          finish(reject, this._abortError('Dibatalkan oleh pengguna.'));
        } else if (msg.type === 'error') {
          finish(reject, Object.assign(new Error(msg.message || 'OmniVoice synthesis gagal'), { code: msg.code }));
        }
      };
      resetWatchdog();
      worker.addEventListener('message', handler);
      worker.postMessage(payload);
    });
  }

  /**
   * V3.1 Isolated Mobile AudioDecoder: runs in its own short-lived worker AFTER tts-worker
   * has terminated (0 MB main model VRAM), decodes all tokens in batch, then terminates cleanly!
   */
  async _decodeBatchIsolated(items, onStatus = null) {
    const batchId = ++this.jobSeq;
    this.unload('decoder');
    const worker = new Worker('./workers/decoder-worker.js', { type: 'module' });
    this.decoderWorker = worker;
    const payloadItems = items.map((it) => ({
      ...it,
      tokens: new Int32Array(it.tokens),
    }));
    const transfers = payloadItems.map((it) => it.tokens.buffer);
    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        let stallTimer = null;
        const resetWatchdog = () => {
          clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            finish(reject, Object.assign(new Error('AudioDecoder terisolasi tidak merespons (timeout 180 dtk).'), { code: 'timeout' }));
          }, 180000);
        };
        const finish = (fn, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(stallTimer);
          this._activeWatchdogs.delete(resetWatchdog);
          if (this._decoderReject === cancelRej) this._decoderReject = null;
          fn(val);
        };
        const cancelRej = (err) => finish(reject, err);
        this._decoderReject = cancelRej;
        this._activeWatchdogs.add(resetWatchdog);
        resetWatchdog();
        worker.onerror = (err) =>
          finish(reject, Object.assign(new Error(err?.message || 'Decoder worker error'), { code: 'worker-crashed' }));
        worker.onmessage = (e) => {
          const msg = e.data;
          resetWatchdog();
          if (msg.type === 'progress' && msg.stage === 'decoding') {
            onStatus?.(msg.detail);
            return;
          }
          if (msg.batchId === batchId && msg.type === 'batch-decoded') {
            finish(resolve, msg.items);
          } else if (msg.type === 'error') {
            finish(reject, Object.assign(new Error(msg.message || 'Decoder terisolasi gagal'), { code: msg.code }));
          }
        };
        worker.postMessage(
          {
            type: 'decode-batch',
            batchId,
            base: HF_OMNIVOICE_BASE,
            localOnly: true,
            window: 48,
            preferWreg: !!this.capabilities.lowMemory,
            items: payloadItems,
          },
          transfers
        );
      });
    } finally {
      this._decoderReject = null;
      this.unload('decoder');
    }
  }

  /**
   * Measures cloned reference pitch once inside isolated decoder-worker (only when profile has no cached refInfo).
   */
  /**
   * Gracefully destroys the GPUDevice & buffers INSIDE tts-worker BEFORE terminating it,
   * then waits 350 ms so iOS WebKit GPUProcess reclaims 100% of Metal VRAM cleanly.
   */
  async releaseOmniWorkerCleanly(cooldownMs = 350, { timeoutMs = 1500 } = {}) {
    const w = this.omniWorker;
    if (!w) {
      this.unload('omnivoice');
      return;
    }
    // If worker is still initializing, it cannot reply to 'release-model'; terminate immediately with zero timeout stall
    if (!this.omniReady || this._omniInitReject) {
      this.unload('omnivoice');
      if (cooldownMs > 0) {
        await new Promise((r) => setTimeout(r, cooldownMs));
      }
      return;
    }
    try {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          w.removeEventListener('message', onMsg);
          w.removeEventListener('error', onErr);
          if (this._omniReleaseResolve === finish) this._omniReleaseResolve = null;
          resolve();
        };
        this._omniReleaseResolve = finish;
        const onMsg = (e) => {
          if (e.data?.type === 'released') finish();
        };
        const onErr = () => finish();
        const timer = setTimeout(finish, Math.max(100, timeoutMs));
        w.addEventListener('message', onMsg);
        w.addEventListener('error', onErr);
        try {
          w.postMessage({ type: 'release-model' });
        } catch {
          finish();
        }
      });
    } catch { /* ignore */ }
    if (this.omniWorker === w) {
      this.unload('omnivoice');
    }
    if (cooldownMs > 0) {
      await new Promise((r) => setTimeout(r, cooldownMs));
    }
  }

  async _measureRefPitchIsolated(refTokens, C = 8) {
    const requestId = ++this.jobSeq;
    this.unload('decoder');
    const worker = new Worker('./workers/decoder-worker.js', { type: 'module' });
    this.decoderWorker = worker;
    const copy = new Int32Array(refTokens);
    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (this._decoderReject === cancelRej) this._decoderReject = null;
          fn(val);
        };
        const cancelRej = (err) => finish(reject, err || this._abortError('Analisis referensi dibatalkan oleh pengguna.'));
        this._decoderReject = cancelRej;
        const timer = setTimeout(() => finish(resolve, null), 60000);
        worker.onerror = () => finish(resolve, null);
        worker.onmessage = (e) => {
          const msg = e.data;
          if (!msg) return;
          if (msg.requestId === requestId && msg.type === 'pitch-measured') {
            finish(resolve, { key: msg.key, pitch: msg.pitch });
          } else if (msg.type === 'error') {
            finish(resolve, null);
          }
        };
        worker.postMessage(
          { type: 'measure-pitch', requestId, base: HF_OMNIVOICE_BASE, localOnly: true, tokens: copy, C },
          [copy.buffer]
        );
      });
    } finally {
      this._decoderReject = null;
      this.unload('decoder');
    }
  }

  async synthesizeOmniVoice({
    jobId: externalJobId = null,
    title = 'OmniVoice',
    text,
    lang = null,
    instruct = 'female, moderate pitch',
    refTokens = null,
    refText = null,
    refRateTokens = null,
    refInfo = null,
    denoiseRef = false,
    speed = 1.0,
    pauseMs = 350,
    numStep = 20,
    perfPrefs = null,
    resumeJob = null,
    onRefInfo = null,
    onChunkReady = null,
    onProgress = null,
  }) {
    this.activeSynthesisAbort = false;
    const resolvedLang = typeof lang === 'string' && lang.trim() ? lang.trim() : null;

    // F-02 (Opsi A): Devices with WebGPU shader-f16 download ONLY the webgpu-f16 package (~1.2 GB),
    // never the Desktop ONNX package (~2.4 GB). Never force CPU ONNX on WebGPU f16 devices (avoids models-gone).
    const forceCPU = !this.capabilities.canRunOmniVoiceWebGPU && !this.capabilities.lowMemory;
    const gpuPacing = perfPrefs?.gpuPacing || 'auto';
    const isoPref = perfPrefs?.isolatedDecoder || 'auto';
    const canIsolate = !forceCPU && !!this.capabilities.canRunOmniVoiceWebGPU;
    const useIsolatedMobile = canIsolate && (isoPref === 'on' || (isoPref === 'auto' && !!this.capabilities.lowMemory));

    if (useIsolatedMobile) {
      await this.releaseOmniWorkerCleanly(this.omniWorker ? 300 : 0);
      this.unload('all');
      releaseIdleDownloadWorker();
    }

    const refTokenFrames = refTokens ? Math.floor(refTokens.length / 8) : 0;
    const budgetMode = perfPrefs?.chunkBudgetMode || 'balanced';
    const useCompactBudget = this.capabilities.lowMemory || budgetMode !== 'balanced';
    let targetBudget;
    if (budgetMode === 'eco') {
      targetBudget = this.capabilities.lowMemory ? 150 : 260;
    } else if (budgetMode === 'fast') {
      targetBudget = this.capabilities.lowMemory ? 280 : 480;
    } else {
      targetBudget = this.capabilities.lowMemory ? (numStep >= 28 ? 190 : 235) : 450;
    }
    // F-10: Align chunk budget floor (120) with tts-worker maxTokens = Math.max(120, Math.min(260, 620 - refLen))
    // so long reference clips (> 470 frames) are split instead of silently clipped inside tts-worker.
    const vramSafeBudget = this.capabilities.lowMemory && refTokenFrames > 260
      ? Math.max(120, Math.min(targetBudget, 600 - refTokenFrames))
      : targetBudget;
    const resolvedBudget = Math.min(targetBudget, vramSafeBudget);

    let items;
    if (resumeJob?.chunks) {
      items = resumeJob.chunks;
    } else {
      const chunkOpts = {
        ...(refTokens && refText ? { refText, refTokens: refTokenFrames } : {}),
        ...(useCompactBudget ? { budget: resolvedBudget, minTail: 70, mergeStretch: 1.2 } : {}),
      };
      const chunks = chunkText(text, chunkOpts);
      items = chunks.length > 0 ? chunks : [{ text: text.trim(), boundary: 'sentence', pauseAfter: 0, estTokens: 60 }];
    }

    const jobId = resumeJob?.id || externalJobId || `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const completedChunks = resumeJob?.completedChunks ? [...resumeJob.completedChunks] : [];
    const completedChunkSet = new Set(completedChunks.map((c) => c.index));
    // BUG-08: Load O(1) per-chunk token checkpoints from dedicated `job_tokens` store (with legacy fallback)
    const completedTokens = resumeJob?.id ? await readAllJobTokens(resumeJob.id) : {};
    if (resumeJob?.completedTokens) {
      for (const [k, v] of Object.entries(resumeJob.completedTokens)) {
        if (v?.tokens && !completedTokens[k]) {
          completedTokens[k] = { ...v, tokens: new Int32Array(v.tokens) };
        }
      }
    }
    const totalChunks = items.length;
    const t0 = performance.now();

    let chainedTokens = resumeJob?.chainedTokens
      ? new Int32Array(resumeJob.chainedTokens)
      : refTokens
      ? new Int32Array(refTokens)
      : null;
    let chainedText = resumeJob?.chainedText || (refTokens ? refText || null : null);
    let chainedRateTokens = resumeJob?.chainedRateTokens ?? (refTokens ? refRateTokens : null);
    let anchorLocked = !!(refTokens || resumeJob?.anchorLocked || (chainedRateTokens && chainedRateTokens >= 75));
    let knownRefInfo = resumeJob?.knownRefInfo || refInfo || null;

    const histRtf = getMedianRtf('omnivoice', numStep);
    const totalEstAudioSec = items.reduce((s, c) => s + (c.estTokens || 100) / 25, 0);
    let renderedAudioSec = 0;

    // Measure cloned voice pitch ONCE in isolated decoder-worker BEFORE loading the 1.08 GB main model
    if (this.activeSynthesisAbort) {
      throw this._abortError('Dibatalkan oleh pengguna.');
    }

    if (useIsolatedMobile && refTokens && !knownRefInfo) {
      onProgress?.({ stage: 'loading', percent: 3, detail: 'Menganalisis pitch referensi suara (worker terisolasi)...' });
      const measured = await this._measureRefPitchIsolated(refTokens, 8).catch((e) => {
        if (e?.code === 'aborted' || this.activeSynthesisAbort) throw e;
        return null;
      });
      if (this.activeSynthesisAbort) {
        throw this._abortError('Dibatalkan oleh pengguna.');
      }
      if (measured) {
        knownRefInfo = measured;
        try { onRefInfo?.(measured); } catch { /* ignore */ }
      }
    }

    if (!useIsolatedMobile) {
      await this.ensureOmniVoiceReady({ forceCPU, localOnly: true, skipDecoder: false, abortOnCancel: true, onStatus: onProgress });
    }

    // V3.3: Configurable wave reset size (default 18, eco 8, fast 30)
    const prefWave = parseInt(perfPrefs?.waveSize, 10) || 18;
    const DIFFUSION_WAVE_SIZE = Math.max(4, Math.min(40, prefWave));
    const maxEstT = items.reduce((mx, c) => Math.max(mx, (c.estTokens || 100) + 20), 64);
    const planTmax = useIsolatedMobile ? Math.min(260, Math.ceil(maxEstT / 32) * 32) : 0;
    const maxChunkChars = items.reduce((mx, c) => Math.max(mx, (c.text || '').length), 0);
    const estRefChars = refTokens ? (refText || '').length : (totalChunks > 1 ? (items[0]?.text || '').length : 0);
    const estTextPromptTokens = Math.min(160, Math.ceil((estRefChars + maxChunkChars) * 0.65) + 32);
    const estRefFrames = refTokenFrames || (totalChunks > 1 ? Math.min(planTmax, (items[0]?.estTokens || planTmax) + 15) : 0);
    const planLmax = useIsolatedMobile ? Math.ceil((estRefFrames + estTextPromptTokens + planTmax) / 64) * 64 : 0;

    const saveCheckpoint = async (status = 'running') => {
      if (totalChunks < 2) return;
      // BUG-08: Store ONLY lightweight pending token indices in `job_runs` — payloads live O(1) in `job_tokens`!
      const pendingTokenIndices = Object.keys(completedTokens)
        .map(Number)
        .filter((idx) => !completedChunkSet.has(idx))
        .sort((a, b) => a - b);
      await saveJobCheckpoint({
        id: jobId,
        engine: 'omnivoice',
        title,
        text: text.slice(0, 800),
        lang: resolvedLang,
        instruct,
        refTokens: refTokens ? new Int32Array(refTokens) : null,
        refText,
        refRateTokens: refTokens ? refRateTokens : null,
        denoiseRef,
        speed,
        pauseMs,
        numStep,
        totalChunks,
        chunks: items,
        completedChunks: [...completedChunks].sort((a, b) => a.index - b.index),
        completedTokenIndices: pendingTokenIndices,
        chainedTokens: !refTokens && chainedTokens ? new Int32Array(chainedTokens) : null,
        chainedText: !refTokens ? chainedText : null,
        chainedRateTokens: !refTokens ? chainedRateTokens : null,
        anchorLocked,
        knownRefInfo,
        status,
      });
    };

    const computeJoinMeta = (chunk) => {
      // QA-03: Explicit custom pause always wins without crossfade (including explicit 0 ms).
      if (typeof chunk.pauseAfter === 'number' && Number.isFinite(chunk.pauseAfter) && chunk.pauseAfter >= 0) {
        return { gapMs: Math.round(chunk.pauseAfter * 1000), crossfadeMs: 0 };
      }
      // Continuation: seamless 14 ms raised-cosine crossfade with 0 ms artificial dead silence.
      if (chunk.boundary === 'continuation') {
        return { gapMs: 0, crossfadeMs: 14 };
      }
      // Paragraph: preserve paragraph break (>= 480 ms).
      if (chunk.boundary === 'paragraph') {
        return { gapMs: Math.max(pauseMs, 480), crossfadeMs: 0 };
      }
      // Sentence: preserve configured sentence pause.
      return { gapMs: Math.max(0, pauseMs), crossfadeMs: 0 };
    };

    const commitDecodedChunk = async (chunkIndex, pcm16, sampleRate = 24000, workerStats = null) => {
      const { gapMs, crossfadeMs } = computeJoinMeta(items[chunkIndex]);
      const meta = await writeJobChunk(jobId, chunkIndex, pcm16, {
        sampleRate,
        pauseBeforeMs: chunkIndex === 0 ? Math.max(0, Math.round((items[0]?.pauseBefore || 0) * 1000)) : 0,
        pauseAfterMs: gapMs,
        crossfadeMs,
        boundary: items[chunkIndex]?.boundary || 'sentence',
        ...(workerStats ? { rms: workerStats.rms, peak: workerStats.peak, peaks: workerStats.peaks } : {}),
      });
      if (!completedChunkSet.has(chunkIndex)) {
        completedChunks.push(meta);
        completedChunkSet.add(chunkIndex);
      }
      delete completedTokens[chunkIndex];
      await deleteJobToken(jobId, chunkIndex);
      renderedAudioSec += meta.duration;
      onChunkReady?.({
        jobId,
        chunkIndex,
        totalChunks,
        pcm16,
        pauseAfterMs: gapMs,
        crossfadeMs,
        meta,
      });
    };

    const decodePendingTokensIsolated = async () => {
      const pendingIndices = Object.keys(completedTokens)
        .map(Number)
        .filter((idx) => !completedChunkSet.has(idx))
        .sort((a, b) => a - b);
      if (pendingIndices.length === 0) return;

      // Step 1: Explicitly destroy GPUDevice & buffers INSIDE tts-worker, terminate, and wait 350 ms
      await this.releaseOmniWorkerCleanly(350);
      if (this.activeSynthesisAbort) {
        throw Object.assign(new Error('Dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });
      }

      // Step 2: Decode ALL pending chunks in ONE single isolated decoder-worker (~130 MB GPU total!)
      const batchToRun = pendingIndices.map((idx) => {
        const t = completedTokens[idx];
        return {
          jobId: ++this.jobSeq,
          chunkIndex: idx,
          tokens: t.tokens,
          tokenCount: t.tokenCount,
          tempo: speed,
          leadMs: t.leadMs,
          trailMs: t.trailMs,
          normalize: true,
        };
      });

      const decodedItems = await this._decodeBatchIsolated(batchToRun, (detail) => {
        const pct = Math.min(98, 88 + Math.round((completedChunks.length / Math.max(1, totalChunks)) * 10));
        onProgress?.({ stage: 'decoding', percent: pct, doneChunks: completedChunks.length, totalChunks, detail });
      });

      for (const dec of decodedItems) {
        await commitDecodedChunk(dec.chunkIndex, dec.pcm16, dec.sampleRate, {
          rms: dec.rms,
          peak: dec.peak,
          peaks: dec.peaks,
        });
      }
      await saveCheckpoint('running');
    };

    const flushOmniCheckpoint = async () => {
      const hasProgress = completedChunks.length > 0 || Object.keys(completedTokens).length > 0;
      if (hasProgress && completedChunks.length < totalChunks) {
        await saveCheckpoint('paused').catch(() => {});
      }
    };
    this._flushCheckpointFn = flushOmniCheckpoint;

    try {
      let diffusedThisWave = 0;
      let diffusedCountRun = 0;
      const omniCpInterval = totalChunks >= 20 ? 4 : 1;
      const initialDiffused = items.filter((_, idx) => completedChunkSet.has(idx) || !!completedTokens[idx]).length;

      for (let i = 0; i < totalChunks; i++) {
        if (this.activeSynthesisAbort) {
          throw Object.assign(new Error('Dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });
        }
        // F-01: Skip chunks already decoded, OR already diffused ONLY when pending tokens can be decoded cleanly
        if (completedChunkSet.has(i) || (canIsolate && completedTokens[i])) continue;

        const chunk = items[i];
        const prevChunk = i > 0 ? items[i - 1] : null;
        const isContOut = chunk.boundary === 'continuation';
        const isContIn = prevChunk?.boundary === 'continuation';
        const subJobId = ++this.jobSeq;

        if (!this.omniReady || !this.omniWorker) {
          await this.ensureOmniVoiceReady({ forceCPU, localOnly: true, skipDecoder: useIsolatedMobile, abortOnCancel: true, onStatus: onProgress });
        }
        if (this.activeSynthesisAbort) {
          throw this._abortError('Dibatalkan oleh pengguna.');
        }

        const elapsedSec = (performance.now() - t0) / 1000;
        const doneBefore = initialDiffused + diffusedCountRun;
        let etaSec = 0;
        if (diffusedCountRun > 0) {
          etaSec = (elapsedSec / diffusedCountRun) * (totalChunks - doneBefore);
        } else if (histRtf) {
          etaSec = histRtf * totalEstAudioSec;
        }

        const progressScale = useIsolatedMobile ? 88 : 98;
        onProgress?.({
          stage: 'generating',
          percent: Math.round((doneBefore / totalChunks) * progressScale),
          doneChunks: doneBefore,
          totalChunks,
          etaSec,
          detail:
            totalChunks > 1
              ? `OmniVoice: bagian ${i + 1}/${totalChunks}${etaSec > 2 ? ` • Sisa ${formatEta(etaSec)}` : ''}`
              : 'OmniVoice sedang menghasilkan suara...',
        });

        const refCopy = chainedTokens ? new Int32Array(chainedTokens) : null;
        const leadMs = isContIn ? 45 : 120;
        const trailMs = isContOut ? 55 : 180;

        const res = await this._omniRunOneChunk(
          {
            type: 'synthesize',
            jobId: subJobId,
            text: chunk.text,
            lang: resolvedLang,
            instruct: refCopy ? null : instruct || null,
            refTokens: refCopy,
            refText: refCopy ? chainedText : null,
            refRateTokens: chainedRateTokens,
            refInfo: refTokens ? knownRefInfo : null,
            denoise: refTokens ? !!denoiseRef : !refCopy,
            leadMs,
            trailMs,
            isContinuation: isContOut,
            numStep,
            gpuPacing,
            guidanceScale: 2.0,
            tShift: 0.1,
            speed: 1.0,
            tempo: speed,
            // v3.8.0: Keep requesting tokens until a strong >=3s anchor chunk is locked (prevents voice drift when chunk 0 is a short heading)
            returnTokens: !refTokens && (i === 0 || !anchorLocked),
            tokensOnly: useIsolatedMobile,
            keepPlan: useIsolatedMobile,
            planLmax,
            planTmax,
            outputInt16: true,
            normalize: true,
          },
          {
            onRefInfo: (info) => {
              knownRefInfo = info;
              try { onRefInfo?.(info); } catch { /* ignore */ }
            },
            onStepProgress: (msg) => {
              let pct = Math.round((doneBefore / totalChunks) * progressScale);
              const totalSteps = msg.numStep || msg.totalSteps || numStep;
              if (msg.step && totalSteps) {
                const frac = (doneBefore + msg.step / totalSteps) / totalChunks;
                pct = Math.min(progressScale, Math.round(frac * progressScale));
              }
              const stepLabel = msg.step && totalSteps ? `Langkah ${msg.step}/${totalSteps}` : msg.detail || 'Memproses...';
              onProgress?.({
                stage: msg.stage || 'generating',
                percent: pct,
                doneChunks: doneBefore,
                totalChunks,
                etaSec,
                detail: totalChunks > 1 ? `Bagian ${i + 1}/${totalChunks} • ${stepLabel}` : stepLabel,
              });
            },
          }
        );

        // v3.8.0 Smart Anchor: Lock chunk 0 immediately as fallback, then upgrade once to first >=75-token (~3s) chunk for stable timbre across 100+ chunks
        if (!refTokens && res.tokens) {
          const candRate = res.rateTokens || res.tokenCount || Math.floor(res.tokens.length / 8);
          if (i === 0 || (!anchorLocked && candRate >= 75 && candRate <= 220)) {
            chainedTokens = new Int32Array(res.tokens);
            chainedText = chunk.text;
            chainedRateTokens = candRate;
            if (candRate >= 75) anchorLocked = true;
          }
        }

        diffusedCountRun++;

        if (useIsolatedMobile) {
          const tokEntry = {
            tokens: new Int32Array(res.tokens),
            tokenCount: res.tokenCount,
            leadMs,
            trailMs,
          };
          completedTokens[i] = tokEntry;
          diffusedThisWave++;
          // BUG-08 + v3.8.0: O(1) token write every chunk; throttle full job_runs metadata writes on 20+ chunk scripts
          if (totalChunks >= 2) {
            await writeJobToken(jobId, i, tokEntry);
            if (diffusedCountRun % omniCpInterval === 0 || i === totalChunks - 1) {
              await saveCheckpoint('running');
            }
          }

          // v3.8.0 Fast First-Wave: Decode first 4 chunks early on long scripts (>6 chunks) so live preview starts in ~25-35s,
          // then batch subsequent waves at full DIFFUSION_WAVE_SIZE (18 chunks) for peak VRAM efficiency!
          const curWaveLimit = completedChunks.length === 0 && totalChunks > 6
            ? Math.min(4, DIFFUSION_WAVE_SIZE)
            : DIFFUSION_WAVE_SIZE;
          if (diffusedThisWave >= curWaveLimit) {
            await decodePendingTokensIsolated();
            diffusedThisWave = 0;
          }
        } else {
          await commitDecodedChunk(i, res.pcm16, res.sampleRate || 24000, {
            rms: res.rms,
            peak: res.peak,
            peaks: res.peaks,
          });
          if (diffusedCountRun % omniCpInterval === 0 || i === totalChunks - 1) {
            await saveCheckpoint('running');
          }
        }
      }

      // F-01: Always decode ANY pending saved tokens regardless of whether isolatedDecoder pref changed between runs!
      const hasPendingTokens = Object.keys(completedTokens).some((k) => !completedChunkSet.has(Number(k)));
      if (useIsolatedMobile || (canIsolate && hasPendingTokens)) {
        await decodePendingTokensIsolated();
        if (useIsolatedMobile) {
          await this.releaseOmniWorkerCleanly(0);
        }
        this.unload('decoder');
      }

      if (this.activeSynthesisAbort) {
        throw this._abortError('Dibatalkan oleh pengguna.');
      }

      // F-01: Strictly enforce contiguous chunk completeness 0..totalChunks-1 before assembling final WAV
      const omniCheck = this._assertContiguousChunks(completedChunks, totalChunks);
      if (!omniCheck.ok) {
        completedChunks.length = 0;
        completedChunks.push(...omniCheck.unique);
        await saveCheckpoint('paused').catch(() => {});
        throw Object.assign(
          new Error(`Bagian audio OmniVoice belum lengkap (${omniCheck.unique.length}/${totalChunks}). Klik "Lanjutkan Render" untuk melengkapi bagian yang terlewat.`),
          { code: 'incomplete-chunks', resumable: true }
        );
      }
      completedChunks.length = 0;
      completedChunks.push(...omniCheck.unique);

      onProgress?.({ stage: 'assembling', percent: 99, detail: 'Menyusun audio WAV akhir (background worker)...' });
      const { wavBlob, totalSamples, tempWavFile } = await this.assembleWavFromJob({
        jobId,
        chunksMeta: completedChunks,
        expectedTotalChunks: totalChunks,
        sampleRate: 24000,
      });
      if (this.activeSynthesisAbort) {
        if (tempWavFile) this.cleanupExportTemp(tempWavFile).catch(() => {});
        throw this._abortError('Dibatalkan oleh pengguna.');
      }
      const duration = totalSamples / 24000;
      const peaks = mergeSummaryPeaks(completedChunks, 72);
      const wallMs = Math.round(performance.now() - t0);
      if (renderedAudioSec > 0) {
        recordRunRtf({ engine: 'omnivoice', numStep, audioSec: renderedAudioSec, wallMs });
      }

      await saveCheckpoint('done');
      onProgress?.({ stage: 'done', percent: 100, detail: 'Audio OmniVoice selesai dibuat' });

      const voiceCapture = !refTokens && chainedTokens && chainedTokens.length >= 8 && chainedText
        ? {
            tokens: new Int32Array(chainedTokens),
            tokenCount: Math.floor(chainedTokens.length / 8),
            rateTokens: chainedRateTokens || Math.floor(chainedTokens.length / 8),
            refText: chainedText,
            duration: (chainedRateTokens || Math.floor(chainedTokens.length / 8)) / 25,
            baseTitle: title,
            lang: resolvedLang,
          }
        : null;

      return {
        jobId,
        wavBlob,
        tempWavFile: tempWavFile || null,
        peaks,
        duration,
        sampleRate: 24000,
        chunksMeta: completedChunks,
        latencyMs: wallMs,
        engine: 'omnivoice',
        backend: this.omniBackend || 'webgpu',
        voiceCapture,
      };
    } catch (err) {
      if (useIsolatedMobile) {
        await this.releaseOmniWorkerCleanly(250).catch(() => {});
        this.unload('decoder');
      }
      const hasProgress = completedChunks.length > 0 || Object.keys(completedTokens).length > 0;
      if (hasProgress && completedChunks.length < totalChunks) {
        await saveCheckpoint('paused').catch(() => {});
        err.resumable = true;
      }
      throw err;
    } finally {
      if (this._flushCheckpointFn === flushOmniCheckpoint) this._flushCheckpointFn = null;
    }
  }

  // ─── Phase 5: Isolated Neural Voice Encoder (HiggsAudioV2, ~622 MB) ────────

  async encodeVoiceReference(pcm24k, onProgress, { localOnly = true } = {}) {
    this._cloningAborted = false;
    if (!this.capabilities.canRunOmniVoiceWebGPU) {
      if (this.capabilities.lowMemory) {
        throw Object.assign(
          new Error('Neural Voice Cloning (HiggsAudioV2) di HP membutuhkan WebGPU shader-f16. Gunakan Acoustic Fast (ArboTTS).'),
          { code: 'encoder-unavailable' }
        );
      }
      this._encoderOnOmni = true;
      try {
        await this.ensureOmniVoiceReady({ localOnly, onStatus: onProgress });
        if (this._cloningAborted || !this.omniWorker) {
          throw this._abortError('Ekstraksi Voice Cloning dibatalkan oleh pengguna.');
        }
        const worker = this.omniWorker;
        const requestId = ++this.jobSeq;
        this._setRuntime('higgs-audio-encoder', 'active');
        return await new Promise((resolve, reject) => {
          let settled = false;
          let stallTimer = null;
          const cleanupListeners = () => {
            clearTimeout(stallTimer);
            worker.removeEventListener('message', handler);
            worker.removeEventListener('error', onErr);
          };
          const finish = (fn, val) => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            if (this._encoderReject === cancelRej) this._encoderReject = null;
            fn(val);
          };
          const cancelRej = (err) => finish(reject, err);
          this._encoderReject = cancelRej;
          const resetWatchdog = () => {
            clearTimeout(stallTimer);
            stallTimer = setTimeout(() => {
              finish(reject, Object.assign(new Error('Voice Encoder (ONNX) tidak merespons (timeout 240 dtk).'), { code: 'timeout' }));
            }, 240000);
          };
          resetWatchdog();
          const onErr = (err) =>
            finish(reject, Object.assign(new Error(err?.message || 'Worker ONNX Encoder terhenti'), { code: 'worker-crashed' }));
          const handler = (e) => {
            const msg = e.data;
            if (!msg) return;
            resetWatchdog();
            if (msg.type === 'progress') {
              onProgress?.({ stage: msg.stage || 'encoding', percent: null, detail: msg.detail || 'Mengekstrak embedding (ONNX)...' });
              return;
            }
            if (msg.requestId !== requestId) return;
            if (msg.type === 'encoded') {
              finish(resolve, { tokens: msg.tokens, tokenCount: msg.tokenCount, numCodebooks: msg.numCodebooks, duration: msg.duration });
            } else if (msg.type === 'encode-error') {
              finish(reject, Object.assign(new Error(msg.message), { code: msg.code }));
            }
          };
          worker.addEventListener('message', handler);
          worker.addEventListener('error', onErr);
          const copy = new Float32Array(pcm24k);
          worker.postMessage({ type: 'encode-reference', requestId, refAudio: copy }, [copy.buffer]);
        });
      } finally {
        this._encoderOnOmni = false;
        this._encoderReject = null;
        this._setRuntime('higgs-audio-encoder', null);
      }
    }

    // BUG-03: Clean GPU teardown + 300ms WebKit cooldown before loading Encoder, and stage-by-stage (resident:false) on mobile!
    await this.releaseOmniWorkerCleanly(this.omniWorker ? 300 : 0);
    this.unload('all');
    if (this.capabilities.lowMemory) releaseIdleDownloadWorker();
    this._setRuntime('higgs-audio-encoder', 'loading');

    const id = ++this.jobSeq;
    const worker = new Worker('./workers/encoder-worker.js', { type: 'module' });
    this.encoderWorker = worker;

    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        let stallTimer = null;
        const finish = (fn, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(stallTimer);
          if (this._encoderReject === cancelRej) this._encoderReject = null;
          fn(val);
        };
        const cancelRej = (err) => finish(reject, err);
        this._encoderReject = cancelRej;
        const resetWatchdog = () => {
          clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            finish(reject, Object.assign(new Error('Voice Encoder tidak merespons (timeout 240 dtk).'), { code: 'timeout' }));
          }, 240000);
        };
        resetWatchdog();
        worker.onerror = (err) =>
          finish(reject, Object.assign(new Error(err?.message || 'Encoder worker error'), { code: 'worker-crashed' }));
        worker.onmessage = (e) => {
          const msg = e.data;
          resetWatchdog();
          if (msg.type === 'progress') {
            if (msg.stage === 'encoding') this._setRuntime('higgs-audio-encoder', 'active');
            let pct = null;
            if (msg.totalBytes && msg.loadedBytes != null) {
              pct = Math.min(99, Math.round((msg.loadedBytes / msg.totalBytes) * 100));
            }
            onProgress?.({ stage: msg.stage || 'encoding', percent: pct, detail: msg.detail || 'Mengekstrak embedding suara...' });
          } else if (msg.type === 'encoded' && msg.id === id) {
            finish(resolve, { tokens: msg.tokens, tokenCount: msg.tokenCount, numCodebooks: msg.numCodebooks, duration: msg.duration });
          } else if (msg.type === 'error') {
            finish(reject, Object.assign(new Error(msg.message || 'Gagal mengekstrak voice embedding'), { code: msg.code }));
          }
        };

        const copy = new Float32Array(pcm24k);
        worker.postMessage(
          { type: 'encode', id, pcm: copy, base: HF_OMNIVOICE_BASE, resident: !this.capabilities.lowMemory, localOnly },
          [copy.buffer]
        );
      });
    } finally {
      this._encoderReject = null;
      this.unload('encoder');
    }
  }

  // ─── Phase 6: Optional Whisper Large-v3-Turbo ASR (~936 MB) ────────────────

  async transcribeReferenceAudio(pcm16k, onProgress, { localOnly = true } = {}) {
    if (!this.capabilities.canRunOmniVoiceWebGPU) {
      throw Object.assign(
        new Error('Whisper WebGPU membutuhkan dukungan shader-f16. Kamu tetap bisa mengetik transkrip referensi secara manual.'),
        { code: 'no-webgpu' }
      );
    }

    await this.releaseOmniWorkerCleanly(this.omniWorker ? 300 : 0);
    this.unload('all');
    if (this.capabilities.lowMemory) releaseIdleDownloadWorker();
    this._setRuntime('whisper-large-v3-turbo', 'loading');

    const id = ++this.jobSeq;
    const worker = new Worker('./workers/asr-worker.js', { type: 'module' });
    this.asrWorker = worker;

    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        let stallTimer = null;
        const finish = (fn, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(stallTimer);
          if (this._asrReject === cancelRej) this._asrReject = null;
          fn(val);
        };
        const cancelRej = (err) => finish(reject, err);
        this._asrReject = cancelRej;
        const resetWatchdog = () => {
          clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            finish(reject, Object.assign(new Error('Whisper ASR tidak merespons (timeout 240 dtk).'), { code: 'timeout' }));
          }, 240000);
        };
        resetWatchdog();
        worker.onerror = (err) =>
          finish(reject, Object.assign(new Error(err?.message || 'Whisper ASR worker error'), { code: 'worker-crashed' }));
        worker.onmessage = (e) => {
          const msg = e.data;
          resetWatchdog();
          if (msg.type === 'progress') {
            if (msg.phase === 'transcribe') this._setRuntime('whisper-large-v3-turbo', 'active');
            let pct = null;
            if (msg.totalBytes && msg.loadedBytes != null) {
              pct = Math.min(99, Math.round((msg.loadedBytes / msg.totalBytes) * 100));
            }
            const label =
              msg.phase === 'download'
                ? `Mengunduh Whisper (${pct ?? '...'}%)`
                : msg.phase === 'compile'
                ? 'Menyiapkan shader Whisper WebGPU...'
                : 'Mentranskrip rekaman suara...';
            onProgress?.({ stage: msg.phase || 'transcribe', percent: pct, detail: label });
          } else if (msg.type === 'result' && msg.id === id) {
            finish(resolve, { text: msg.text || '', lang: msg.lang || null });
          } else if (msg.type === 'error') {
            finish(reject, Object.assign(new Error(msg.message || 'Transkripsi Whisper gagal'), { code: msg.code }));
          }
        };

        const copy = new Float32Array(pcm16k);
        worker.postMessage(
          { type: 'transcribe', id, pcm: copy, base: HF_OMNIVOICE_BASE, resident: !this.capabilities.lowMemory, localOnly },
          [copy.buffer]
        );
      });
    } finally {
      this._asrReject = null;
      this.unload('asr');
    }
  }
}

/**
 * Split text for ArboTTS into sentence/paragraph chunks (~220 chars max)
 * while respecting [pause] or [pause 1.5s] tags and double newlines.
 */
function splitArboText(raw) {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return [];

  // F-09 + P2-F07: Use abbreviation/decimal-aware SentenceBuffer (respects "3.5", "Dr.", "dll.",
  // and breaks >220 char clauses without punctuation cleanly at commas/spaces) + leading [pause].
  const paragraphs = cleaned.split(/\r?\n\s*\r?\n+/);
  const chunks = [];
  let leadPauseMs = 0;

  for (let p = 0; p < paragraphs.length; p++) {
    const para = paragraphs[p].replace(/\s*[\r\n]+\s*/g, ' ').trim();
    if (!para) continue;

    const segs = [];
    let from = 0;
    for (const m of para.matchAll(PAUSE_TAG)) {
      const num = m[1];
      const unit = m[2];
      const sec = num
        ? Math.min(10, Math.max(0, parseFloat(num.replace(',', '.')) / (unit && unit.toLowerCase() === 'ms' ? 1000 : 1)))
        : DEFAULT_PAUSE_S;
      segs.push([para.slice(from, m.index).trim(), Math.round(sec * 1000)]);
      from = m.index + m[0].length;
    }
    segs.push([para.slice(from).trim(), null]);

    for (const [part, pauseAfterMs] of segs) {
      if (!part) {
        if (pauseAfterMs !== null) {
          if (chunks.length > 0) {
            chunks[chunks.length - 1].pauseMs = (chunks[chunks.length - 1].pauseMs || 0) + pauseAfterMs;
          } else {
            leadPauseMs += pauseAfterMs;
          }
        }
        continue;
      }

      const units = [];
      const sb = new SentenceBuffer({
        minChars: 12,
        maxChars: 210,
        onSentence: (text, meta) => {
          if (text) units.push({ text, boundary: meta?.isContinuation ? 'continuation' : 'sentence' });
        },
      });
      sb.addText(part + ' ');
      sb.flush();

      let buf = '';
      let bufBoundary = 'sentence';
      for (const u of units) {
        const candidate = buf ? `${buf} ${u.text}` : u.text;
        if (candidate.length > 220 && buf) {
          chunks.push({ text: buf.trim(), pauseMs: null, boundary: bufBoundary });
          buf = u.text;
          bufBoundary = u.boundary;
        } else {
          buf = candidate;
          bufBoundary = u.boundary;
        }
      }
      if (buf.trim()) chunks.push({ text: buf.trim(), pauseMs: null, boundary: bufBoundary });
      if (pauseAfterMs !== null && chunks.length > 0) {
        chunks[chunks.length - 1].pauseMs = pauseAfterMs;
      }
    }

    if (p < paragraphs.length - 1 && chunks.length > 0) {
      chunks[chunks.length - 1].boundary = 'paragraph';
      if (chunks[chunks.length - 1].pauseMs === null) {
        chunks[chunks.length - 1].pauseMs = 550;
      }
    }
  }

  if (chunks.length > 0 && leadPauseMs > 0) {
    chunks[0].pauseBeforeMs = leadPauseMs;
  }
  return chunks;
}
