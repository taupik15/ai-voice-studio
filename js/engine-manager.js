/**
 * Switchable Browser AI Engine & Runtime Manager V2 (Phases 2–6, 8–9, 11)
 *
 * Strictly enforces: Download != Install Runtime != Load Model != Generate Audio.
 */

import { SPEAKERS, applyAcousticDsp, peakNormalize } from './arbo/dsp.js';
import { getArboModelData, HF_OMNIVOICE_BASE } from './model-manager.js';
import { chunkText } from '../vendor/text-chunker.js';
import { concatPcmWithGaps } from './audio-utils.js';

export const OMNIVOICE_LANGUAGES = [
  { code: 'id', label: 'Indonesia', native: 'Bahasa Indonesia' },
  { code: 'en', label: 'Inggris', native: 'English' },
  { code: 'ms', label: 'Melayu', native: 'Bahasa Melayu' },
  { code: 'ja', label: 'Jepang', native: '日本語' },
  { code: 'zh', label: 'Mandarin', native: '中文' },
  { code: 'es', label: 'Spanyol', native: 'Español' },
  { code: 'fr', label: 'Prancis', native: 'Français' },
  { code: 'hi', label: 'Hindi', native: 'हिन्दी' },
  { code: '', label: 'Deteksi Otomatis', native: 'Auto-detect' },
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
    this.arboReady = false;
    this.omniWorker = null;
    this.omniReady = false;
    this.omniBackend = null;
    this.encoderWorker = null;
    this.asrWorker = null;

    this.runtimeStates = {
      'arbo-paradee-8m': null,
      'omnivoice-core': null,
      'higgs-audio-encoder': null,
      'whisper-large-v3-turbo': null,
    };

    this.activeSynthesisAbort = false;
    this.jobSeq = 0;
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

  unload(engineId = 'all') {
    if ((engineId === 'all' || engineId === 'arbo') && (this.arboWorker || this.runtimeStates['arbo-paradee-8m'])) {
      try { this.arboWorker?.postMessage({ type: 'unload' }); } catch { /* ignore */ }
      try { this.arboWorker?.terminate(); } catch { /* ignore */ }
      this.arboWorker = null;
      this.arboReady = false;
      this._setRuntime('arbo-paradee-8m', null);
    }
    if ((engineId === 'all' || engineId === 'omnivoice') && (this.omniWorker || this.runtimeStates['omnivoice-core'])) {
      try { this.omniWorker?.terminate(); } catch { /* ignore */ }
      this.omniWorker = null;
      this.omniReady = false;
      this.omniBackend = null;
      this._setRuntime('omnivoice-core', null);
    }
    if ((engineId === 'all' || engineId === 'encoder') && (this.encoderWorker || this.runtimeStates['higgs-audio-encoder'])) {
      try { this.encoderWorker?.postMessage({ type: 'unload' }); } catch { /* ignore */ }
      try { this.encoderWorker?.terminate(); } catch { /* ignore */ }
      this.encoderWorker = null;
      this._setRuntime('higgs-audio-encoder', null);
    }
    if ((engineId === 'all' || engineId === 'asr') && (this.asrWorker || this.runtimeStates['whisper-large-v3-turbo'])) {
      try { this.asrWorker?.postMessage({ type: 'unload' }); } catch { /* ignore */ }
      try { this.asrWorker?.terminate(); } catch { /* ignore */ }
      this.asrWorker = null;
      this._setRuntime('whisper-large-v3-turbo', null);
    }
  }

  cancelSynthesis() {
    this.activeSynthesisAbort = true;
    if (this.omniWorker) {
      this.omniWorker.postMessage({ type: 'cancel' });
    }
  }

  async ensureArboReady(onStatus) {
    if (this.arboReady && this.arboWorker) return { backend: 'wasm-simd' };

    if (this.capabilities.lowMemory && this.omniWorker) {
      this.unload('omnivoice');
    }

    const data = await getArboModelData();
    if (!data) {
      throw Object.assign(
        new Error('Model ArboTTS Fast belum diunduh atau belum lengkap. Unduh ArboTTS terlebih dahulu.'),
        { code: 'models-gone' }
      );
    }

    this._setRuntime('arbo-paradee-8m', 'loading');
    onStatus?.({ stage: 'loading', percent: 30, detail: 'Memuat ArboTTS ke runtime WebAssembly SIMD...' });

    try {
      const res = await new Promise((resolve, reject) => {
        if (this.arboWorker) this.arboWorker.terminate();
        const worker = new Worker('./workers/arbo-worker.js', { type: 'module' });
        this.arboWorker = worker;

        worker.onerror = (err) => {
          this.arboReady = false;
          reject(Object.assign(new Error(err?.message || 'ArboTTS worker error'), { code: 'worker-crashed' }));
        };

        worker.onmessage = (e) => {
          const msg = e.data;
          if (msg.type === 'progress') {
            onStatus?.({ stage: 'loading', percent: 75, detail: msg.detail });
          } else if (msg.type === 'ready') {
            this.arboReady = true;
            worker.onerror = null;
            resolve({ backend: msg.backend });
          } else if (msg.type === 'error') {
            this.arboReady = false;
            reject(Object.assign(new Error(msg.message), { code: msg.code || 'arbo-init-failed' }));
          }
        };

        const copy = data.modelBuffer.slice(0);
        worker.postMessage({ type: 'init', modelBuffer: copy, vocab: data.vocab }, [copy]);
      });

      this._setRuntime('arbo-paradee-8m', 'active');
      return res;
    } catch (err) {
      this.unload('arbo');
      throw err;
    }
  }

  async synthesizeArbo({ text, lang = 'id', speakerId = 'arbo', customDsp = null, speed = 1.0, pauseMs = 300, onProgress }) {
    this.activeSynthesisAbort = false;
    await this.ensureArboReady(onProgress);

    const speaker = SPEAKERS[speakerId] || SPEAKERS.arbo;
    const dspRecipe = customDsp || speaker.dsp;

    const rawChunks = splitArboText(text);
    const audioPieces = [];
    let totalLatencyMs = 0;
    const combinedIpa = [];

    for (let i = 0; i < rawChunks.length; i++) {
      if (this.activeSynthesisAbort) throw Object.assign(new Error('Dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });

      const chunk = rawChunks[i];
      onProgress?.({
        stage: 'generating',
        percent: Math.round(((i + 0.2) / rawChunks.length) * 100),
        detail: rawChunks.length > 1 ? `Membuat audio bagian ${i + 1}/${rawChunks.length}...` : 'Menghasilkan audio (Paradee-8M)...',
      });

      const jobId = ++this.jobSeq;
      const result = await new Promise((resolve, reject) => {
        const handler = (e) => {
          const msg = e.data;
          if (msg.jobId !== jobId) return;
          this.arboWorker.removeEventListener('message', handler);
          if (msg.type === 'audio') resolve(msg);
          else reject(Object.assign(new Error(msg.message || 'Gagal sintesis'), { code: msg.code }));
        };
        this.arboWorker.addEventListener('message', handler);
        this.arboWorker.postMessage({
          type: 'synthesize',
          jobId,
          text: chunk.text,
          lang: lang === 'en' ? 'en' : 'id',
          speed,
        });
      });

      totalLatencyMs += result.latencyMs || 0;
      if (result.ipa) combinedIpa.push(result.ipa);

      let processed = await applyAcousticDsp(result.pcm, 24000, dspRecipe);
      processed = peakNormalize(processed, 0.94);

      audioPieces.push({
        pcm: processed,
        pauseAfterMs: chunk.pauseMs ?? pauseMs,
      });
    }

    const finalPcm = concatPcmWithGaps(audioPieces, 24000, pauseMs);
    onProgress?.({ stage: 'done', percent: 100, detail: 'Audio selesai dibuat' });

    return {
      pcm: finalPcm,
      sampleRate: 24000,
      latencyMs: totalLatencyMs,
      ipa: combinedIpa.join(' '),
      engine: 'arbo',
      backend: 'wasm-simd',
    };
  }

  async ensureOmniVoiceReady({ forceCPU = false, localOnly = true, onStatus } = {}) {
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
    this.unload('encoder');
    this.unload('asr');

    this._setRuntime('omnivoice-core', 'loading');
    onStatus?.({ stage: 'loading', percent: 10, detail: 'Memuat OmniVoice Pro dari penyimpanan lokal...' });

    try {
      const res = await new Promise((resolve, reject) => {
        if (this.omniWorker) this.omniWorker.terminate();
        const worker = new Worker('./workers/tts-worker.js', { type: 'module' });
        this.omniWorker = worker;

        worker.onerror = (err) => {
          this.omniReady = false;
          reject(Object.assign(new Error(err?.message || 'OmniVoice worker error'), { code: 'worker-crashed' }));
        };

        const onMsg = (e) => {
          const msg = e.data;
          if (msg.type === 'memory-check' && msg.state === 'start') {
            worker.postMessage({ type: 'memory-check-go' });
            return;
          }
          if (msg.type === 'memory-check' && msg.ok === false) {
            worker.removeEventListener('message', onMsg);
            this.unload('omnivoice');
            reject(Object.assign(new Error('Memori GPU perangkat tidak mencukupi untuk OmniVoice (~1.2 GB). Gunakan ArboTTS Fast.'), { code: 'gpu-lost' }));
            return;
          }
          if (msg.type === 'plan') {
            if (localOnly && msg.filesToDownload > 0) {
              worker.removeEventListener('message', onMsg);
              this.unload('omnivoice');
              reject(Object.assign(new Error('OmniVoice Pro belum lengkap di penyimpanan lokal. Unduh terlebih dahulu di Model Manager.'), { code: 'models-gone' }));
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
            worker.removeEventListener('message', onMsg);
            worker.onerror = null;
            this.omniReady = true;
            this.omniBackend = msg.backend;
            worker.addEventListener('message', (ev) => {
              if (ev.data?.type === 'error' && ev.data?.code === 'gpu-lost') {
                this.unload('omnivoice');
              }
            });
            resolve({ backend: msg.backend, encoderCached: msg.encoderCached });
            return;
          }
          if (msg.type === 'error') {
            worker.removeEventListener('message', onMsg);
            this.omniReady = false;
            reject(Object.assign(new Error(msg.message || 'Gagal memuat OmniVoice'), { code: msg.code }));
          }
        };

        worker.addEventListener('message', onMsg);
        worker.postMessage({
          type: 'init',
          modelBaseUrl: HF_OMNIVOICE_BASE,
          forceCPU,
          confirmDownload: false,
          lowMemory: this.capabilities.lowMemory,
          probeBytes: 0,
          localOnly,
        });
      });

      this._setRuntime('omnivoice-core', 'active');
      return res;
    } catch (err) {
      this.unload('omnivoice');
      throw err;
    }
  }

  async synthesizeOmniVoice({
    text,
    lang = null,
    instruct = 'female, moderate pitch',
    refTokens = null,
    refText = null,
    refInfo = null,
    denoiseRef = false,
    speed = 1.0,
    pauseMs = 350,
    numStep = 20,
    onRefInfo = null,
    onProgress,
  }) {
    this.activeSynthesisAbort = false;
    await this.ensureOmniVoiceReady({ localOnly: true, onStatus: onProgress });

    // Phase 2 & 5: Calibrated mobile chunk budget (235 for Seimbang, 190 for Maksimal 32 steps)
    // with dynamic L+T VRAM guard when a long cloned reference (10-15s) is used.
    const refTokenFrames = refTokens ? Math.floor(refTokens.length / 8) : 0;
    const baseMobileBudget = numStep >= 28 ? 190 : 235;
    const vramSafeBudget = refTokenFrames > 260 ? Math.max(145, 580 - refTokenFrames) : baseMobileBudget;
    const mobileBudget = Math.min(baseMobileBudget, vramSafeBudget);

    const chunkOpts = {
      ...(refTokens && refText ? { refText, refTokens: refTokenFrames } : {}),
      ...(this.capabilities.lowMemory ? { budget: mobileBudget, minTail: 70, mergeStretch: 1.2 } : {}),
    };
    const chunks = chunkText(text, chunkOpts);
    const items = chunks.length > 0 ? chunks : [{ text: text.trim(), boundary: 'sentence', pauseAfter: 0 }];
    const audioPieces = [];
    const t0 = performance.now();

    let chainedTokens = refTokens ? new Int32Array(refTokens) : null;
    let chainedText = refTokens ? refText || null : null;
    let chainedRateTokens = null;
    let knownRefInfo = refInfo || null;

    for (let i = 0; i < items.length; i++) {
      if (this.activeSynthesisAbort) {
        throw Object.assign(new Error('Dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });
      }

      const chunk = items[i];
      const prevChunk = i > 0 ? items[i - 1] : null;
      const isContOut = chunk.boundary === 'continuation';
      const isContIn = prevChunk?.boundary === 'continuation';
      const jobId = ++this.jobSeq;

      onProgress?.({
        stage: 'generating',
        percent: Math.round((i / items.length) * 100),
        detail: items.length > 1 ? `OmniVoice: bagian ${i + 1}/${items.length}...` : 'OmniVoice sedang menghasilkan suara...',
      });

      const res = await new Promise((resolve, reject) => {
        const handler = (e) => {
          const msg = e.data;
          if (msg.type === 'ref-info') {
            knownRefInfo = { key: msg.key, pitch: msg.pitch };
            try { onRefInfo?.(knownRefInfo); } catch { /* ignore */ }
            return;
          }
          if (msg.type === 'progress') {
            let pct = Math.round((i / items.length) * 100);
            const totalSteps = msg.numStep || msg.totalSteps || numStep;
            if (msg.step && totalSteps) {
              const frac = (i + msg.step / totalSteps) / items.length;
              pct = Math.min(99, Math.round(frac * 100));
            }
            const stepLabel = msg.step && totalSteps ? `Langkah ${msg.step}/${totalSteps}` : msg.detail || 'Memproses...';
            onProgress?.({
              stage: msg.stage || 'generating',
              percent: pct,
              detail: items.length > 1 ? `Bagian ${i + 1}/${items.length} • ${stepLabel}` : stepLabel,
            });
            return;
          }
          if (msg.type === 'error' && msg.code === 'gpu-lost') {
            this.omniWorker?.removeEventListener('message', handler);
            reject(Object.assign(new Error(msg.message), { code: 'gpu-lost' }));
            return;
          }
          if (msg.jobId !== undefined && msg.jobId !== jobId) return;
          if (msg.type === 'audio') {
            this.omniWorker.removeEventListener('message', handler);
            resolve(msg);
          } else if (msg.type === 'cancelled') {
            this.omniWorker.removeEventListener('message', handler);
            reject(Object.assign(new Error('Dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' }));
          } else if (msg.type === 'error') {
            this.omniWorker.removeEventListener('message', handler);
            reject(Object.assign(new Error(msg.message || 'OmniVoice synthesis gagal'), { code: msg.code }));
          }
        };

        this.omniWorker.addEventListener('message', handler);
        const refCopy = chainedTokens ? new Int32Array(chainedTokens) : null;
        this.omniWorker.postMessage({
          type: 'synthesize',
          jobId,
          text: chunk.text,
          lang: null,
          instruct: refCopy ? null : instruct || null,
          refTokens: refCopy,
          refText: refCopy ? chainedText : null,
          refRateTokens: chainedRateTokens,
          refInfo: refTokens ? knownRefInfo : null,
          // Phase 1: Default denoise=false for Neural Clone (VocoLoco standard) so soft syllables never drop out;
          // users can opt in via denoiseRef for noisy room recordings.
          denoise: refTokens ? !!denoiseRef : !refCopy,
          leadMs: isContIn ? 45 : 120,
          trailMs: isContOut ? 55 : 180,
          isContinuation: isContOut,
          numStep,
          guidanceScale: 2.0,
          tShift: 0.1,
          speed: 1.0,
          tempo: speed,
          returnTokens: !refTokens && i === 0 && items.length > 1,
          normalize: true,
        });
      });

      if (!refTokens && i === 0 && res.tokens) {
        chainedTokens = res.tokens;
        chainedText = chunk.text;
        chainedRateTokens = res.rateTokens;
      }

      let gapMs = pauseMs;
      let crossfadeMs = 0;
      if (chunk.pauseAfter) {
        gapMs = Math.round(chunk.pauseAfter * 1000);
      } else if (chunk.boundary === 'continuation') {
        gapMs = 60;
        crossfadeMs = 14;
      } else if (chunk.boundary === 'paragraph') {
        gapMs = Math.max(pauseMs, 480);
      }

      audioPieces.push({
        pcm: res.pcm,
        pauseAfterMs: gapMs,
        crossfadeMs,
      });

      // Give iOS WebKit/Metal a brief cooldown between chunks on long texts to reclaim transient GPU allocations
      if (this.capabilities.lowMemory && i < items.length - 1) {
        await new Promise((r) => setTimeout(r, 120));
      }
    }

    const finalPcm = concatPcmWithGaps(audioPieces, 24000, pauseMs);
    onProgress?.({ stage: 'done', percent: 100, detail: 'Audio OmniVoice selesai dibuat' });

    return {
      pcm: finalPcm,
      sampleRate: 24000,
      latencyMs: Math.round(performance.now() - t0),
      ipa: '',
      engine: 'omnivoice',
      backend: this.omniBackend || 'webgpu',
    };
  }

  async encodeVoiceReference(pcm24k, onProgress, { localOnly = true } = {}) {
    if (!this.capabilities.canRunOmniVoiceWebGPU) {
      if (this.capabilities.lowMemory) {
        throw Object.assign(
          new Error('Neural Voice Cloning (HiggsAudioV2) di HP membutuhkan WebGPU shader-f16. Gunakan Acoustic Fast (ArboTTS).'),
          { code: 'encoder-unavailable' }
        );
      }
      await this.ensureOmniVoiceReady({ localOnly, onStatus: onProgress });
      const requestId = ++this.jobSeq;
      this._setRuntime('higgs-audio-encoder', 'active');
      try {
        return await new Promise((resolve, reject) => {
          const handler = (e) => {
            const msg = e.data;
            if (msg.type === 'progress') {
              onProgress?.({ stage: msg.stage || 'encoding', percent: null, detail: msg.detail || 'Mengekstrak embedding (ONNX)...' });
              return;
            }
            if (msg.requestId !== requestId) return;
            this.omniWorker.removeEventListener('message', handler);
            if (msg.type === 'encoded') {
              resolve({ tokens: msg.tokens, tokenCount: msg.tokenCount, numCodebooks: msg.numCodebooks, duration: msg.duration });
            } else if (msg.type === 'encode-error') {
              reject(Object.assign(new Error(msg.message), { code: msg.code }));
            }
          };
          this.omniWorker.addEventListener('message', handler);
          const copy = new Float32Array(pcm24k);
          this.omniWorker.postMessage({ type: 'encode-reference', requestId, refAudio: copy }, [copy.buffer]);
        });
      } finally {
        this._setRuntime('higgs-audio-encoder', null);
      }
    }

    this.unload('all');
    this._setRuntime('higgs-audio-encoder', 'loading');

    const id = ++this.jobSeq;
    const worker = new Worker('./workers/encoder-worker.js', { type: 'module' });
    this.encoderWorker = worker;

    try {
      return await new Promise((resolve, reject) => {
        worker.onerror = (err) =>
          reject(Object.assign(new Error(err?.message || 'Encoder worker error'), { code: 'worker-crashed' }));
        worker.onmessage = (e) => {
          const msg = e.data;
          if (msg.type === 'progress') {
            if (msg.stage === 'encoding') this._setRuntime('higgs-audio-encoder', 'active');
            let pct = null;
            if (msg.totalBytes && msg.loadedBytes != null) {
              pct = Math.min(99, Math.round((msg.loadedBytes / msg.totalBytes) * 100));
            }
            onProgress?.({ stage: msg.stage || 'encoding', percent: pct, detail: msg.detail || 'Mengekstrak embedding suara...' });
          } else if (msg.type === 'encoded' && msg.id === id) {
            resolve({ tokens: msg.tokens, tokenCount: msg.tokenCount, numCodebooks: msg.numCodebooks, duration: msg.duration });
          } else if (msg.type === 'error') {
            reject(Object.assign(new Error(msg.message || 'Gagal mengekstrak voice embedding'), { code: msg.code }));
          }
        };

        const copy = new Float32Array(pcm24k);
        worker.postMessage({ type: 'encode', id, pcm: copy, base: HF_OMNIVOICE_BASE, localOnly }, [copy.buffer]);
      });
    } finally {
      this.unload('encoder');
    }
  }

  async transcribeReferenceAudio(pcm16k, onProgress, { localOnly = true } = {}) {
    if (!this.capabilities.canRunOmniVoiceWebGPU) {
      throw Object.assign(
        new Error('Whisper WebGPU membutuhkan dukungan shader-f16. Kamu tetap bisa mengetik transkrip referensi secara manual.'),
        { code: 'no-webgpu' }
      );
    }

    this.unload('all');
    this._setRuntime('whisper-large-v3-turbo', 'loading');

    const id = ++this.jobSeq;
    const worker = new Worker('./workers/asr-worker.js', { type: 'module' });
    this.asrWorker = worker;

    try {
      return await new Promise((resolve, reject) => {
        worker.onerror = (err) =>
          reject(Object.assign(new Error(err?.message || 'Whisper ASR worker error'), { code: 'worker-crashed' }));
        worker.onmessage = (e) => {
          const msg = e.data;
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
            resolve({ text: msg.text || '', lang: msg.lang || null });
          } else if (msg.type === 'error') {
            reject(Object.assign(new Error(msg.message || 'Transkripsi Whisper gagal'), { code: msg.code }));
          }
        };

        const copy = new Float32Array(pcm16k);
        worker.postMessage(
          { type: 'transcribe', id, pcm: copy, base: HF_OMNIVOICE_BASE, resident: !this.capabilities.lowMemory, localOnly },
          [copy.buffer]
        );
      });
    } finally {
      this.unload('asr');
    }
  }
}

function splitArboText(raw) {
  const cleaned = raw.trim();
  if (!cleaned) return [];

  const paragraphs = cleaned.split(/\n{2,}/);
  const chunks = [];

  for (let p = 0; p < paragraphs.length; p++) {
    const para = paragraphs[p].trim();
    if (!para) continue;

    const parts = para.split(/(\[pause(?:\s+[\d.]+s?)?\])/gi);
    for (let k = 0; k < parts.length; k++) {
      const part = parts[k].trim();
      if (!part) continue;

      const pauseMatch = part.match(/^\[pause(?:\s+([\d.]+)s?)?\]$/i);
      if (pauseMatch) {
        const sec = pauseMatch[1] ? parseFloat(pauseMatch[1]) : 0.8;
        if (chunks.length > 0) chunks[chunks.length - 1].pauseMs = Math.round(sec * 1000);
        continue;
      }

      const sentences = part.match(/[^.!?]+[.!?]*\s*/g) || [part];
      let buf = '';
      for (const s of sentences) {
        if ((buf + s).length > 220 && buf.trim()) {
          chunks.push({ text: buf.trim(), pauseMs: null });
          buf = s;
        } else {
          buf += s;
        }
      }
      if (buf.trim()) chunks.push({ text: buf.trim(), pauseMs: null });
    }

    if (p < paragraphs.length - 1 && chunks.length > 0 && chunks[chunks.length - 1].pauseMs === null) {
      chunks[chunks.length - 1].pauseMs = 550;
    }
  }

  return chunks;
}
