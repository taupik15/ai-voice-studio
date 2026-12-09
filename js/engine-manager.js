/**
 * Switchable Browser AI Engine Manager (Phase 3)
 * Coordinates:
 *  - ArboTTS Paradee-8M (WASM SIMD Worker + Acoustic DSP Personas)
 *  - OmniVoice Multilingual (WebGPU WGSL Worker / ONNX Fallback)
 * Handles memory unloading, chunked synthesis, cancellation, and safe error recovery.
 */

import { SPEAKERS, applyAcousticDsp, peakNormalize } from './arbo/dsp.js';
import { getArboModelData, downloadArboModel, HF_OMNIVOICE_BASE } from './model-manager.js';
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
  {
    id: 'omni-female-mid',
    name: 'Nadia (Natural)',
    gender: 'female',
    instruct: 'female, moderate pitch',
    desc: 'Suara wanita jernih dan natural untuk narasi, konten, dan presentasi.',
  },
  {
    id: 'omni-male-low',
    name: 'Raka (Bariton)',
    gender: 'male',
    instruct: 'male, low pitch',
    desc: 'Suara pria bariton tenang dan berwibawa untuk dokumenter & audiobook.',
  },
  {
    id: 'omni-female-high',
    name: 'Sora (Ceria)',
    gender: 'female',
    instruct: 'female, high pitch',
    desc: 'Suara wanita muda, cerah, dan ekspresif untuk video pendek & asisten.',
  },
  {
    id: 'omni-male-mid',
    name: 'Bima (Santai)',
    gender: 'male',
    instruct: 'male, moderate pitch',
    desc: 'Suara pria natural seperti percakapan sehari-hari dan podcast.',
  },
  {
    id: 'omni-female-low',
    name: 'Ayu (Hangat)',
    gender: 'female',
    instruct: 'female, low pitch',
    desc: 'Suara wanita lembut, dalam, dan menenangkan untuk storytelling.',
  },
  {
    id: 'omni-male-high',
    name: 'Dimas (Muda)',
    gender: 'male',
    instruct: 'male, high pitch',
    desc: 'Suara pria muda yang dinamis dan energik.',
  },
  {
    id: 'omni-custom',
    name: 'Kustom (Tag Gaya)',
    gender: 'neutral',
    instruct: '',
    desc: 'Gunakan tag OmniVoice: male / female, low pitch / moderate pitch / high pitch.',
  },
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
  constructor(capabilities) {
    this.capabilities = capabilities;
    this.arboWorker = null;
    this.arboReady = false;
    this.omniWorker = null;
    this.omniReady = false;
    this.omniBackend = null;
    this.encoderWorker = null;
    this.asrWorker = null;
    this.activeSynthesisAbort = false;
    this.jobSeq = 0;
  }

  /** Unload a specific engine or all workers to free RAM/GPU memory. */
  unload(engineId = 'all') {
    if ((engineId === 'all' || engineId === 'arbo') && this.arboWorker) {
      try { this.arboWorker.postMessage({ type: 'unload' }); } catch { /* ignore */ }
      this.arboWorker.terminate();
      this.arboWorker = null;
      this.arboReady = false;
    }
    if ((engineId === 'all' || engineId === 'omnivoice') && this.omniWorker) {
      this.omniWorker.terminate();
      this.omniWorker = null;
      this.omniReady = false;
      this.omniBackend = null;
    }
    if ((engineId === 'all' || engineId === 'encoder') && this.encoderWorker) {
      this.encoderWorker.terminate();
      this.encoderWorker = null;
    }
    if ((engineId === 'all' || engineId === 'asr') && this.asrWorker) {
      this.asrWorker.terminate();
      this.asrWorker = null;
    }
  }

  cancelSynthesis() {
    this.activeSynthesisAbort = true;
    if (this.omniWorker) {
      this.omniWorker.postMessage({ type: 'cancel' });
    }
  }

  // ─── ArboTTS (Paradee-8M WASM SIMD) ────────────────────────────────────────

  async ensureArboReady(onStatus) {
    if (this.arboReady && this.arboWorker) return { backend: 'wasm-simd' };

    // On low-memory phones, unload OmniVoice before loading ArboTTS
    if (this.capabilities.lowMemory && this.omniWorker) {
      this.unload('omnivoice');
    }

    let data = await getArboModelData();
    if (!data) {
      onStatus?.({ stage: 'downloading', percent: 0, detail: 'Mengunduh ArboTTS Paradee-8M (~9 MB)...' });
      data = await downloadArboModel((p) => {
        onStatus?.({ stage: 'downloading', percent: p.percent, detail: `${p.detail} (${p.percent}%)` });
      });
    }

    onStatus?.({ stage: 'loading', percent: 90, detail: 'Menyiapkan worker WebAssembly SIMD...' });

    return await new Promise((resolve, reject) => {
      if (this.arboWorker) this.arboWorker.terminate();
      const worker = new Worker('./workers/arbo-worker.js', { type: 'module' });
      this.arboWorker = worker;

      const onErr = (err) => {
        this.arboReady = false;
        reject(new Error(err?.message || 'ArboTTS worker error'));
      };
      worker.onerror = onErr;

      worker.onmessage = (e) => {
        const msg = e.data;
        if (msg.type === 'progress') {
          onStatus?.({ stage: 'loading', percent: 95, detail: msg.detail });
        } else if (msg.type === 'ready') {
          this.arboReady = true;
          worker.onerror = null;
          resolve({ backend: msg.backend });
        } else if (msg.type === 'error') {
          this.arboReady = false;
          reject(new Error(msg.message));
        }
      };

      // Pass a copy of the ArrayBuffer so cached reference stays intact
      const copy = data.modelBuffer.slice(0);
      worker.postMessage({ type: 'init', modelBuffer: copy, vocab: data.vocab }, [copy]);
    });
  }

  async synthesizeArbo({ text, lang = 'id', speakerId = 'arbo', customDsp = null, speed = 1.0, pauseMs = 300, onProgress }) {
    this.activeSynthesisAbort = false;
    await this.ensureArboReady(onProgress);

    const speaker = SPEAKERS[speakerId] || SPEAKERS.arbo;
    const dspRecipe = customDsp || speaker.dsp;

    // Split long text into clean sentence/paragraph chunks
    const rawChunks = splitArboText(text);
    const audioPieces = [];
    let totalLatencyMs = 0;
    let combinedIpa = [];

    for (let i = 0; i < rawChunks.length; i++) {
      if (this.activeSynthesisAbort) throw new Error('Dibatalkan oleh pengguna.');

      const chunk = rawChunks[i];
      onProgress?.({
        stage: 'generating',
        percent: Math.round(((i + 0.2) / rawChunks.length) * 100),
        detail: rawChunks.length > 1
          ? `Membuat audio bagian ${i + 1}/${rawChunks.length}...`
          : 'Menghasilkan audio (Paradee-8M)...',
      });

      const jobId = ++this.jobSeq;
      const result = await new Promise((resolve, reject) => {
        const handler = (e) => {
          const msg = e.data;
          if (msg.jobId !== jobId) return;
          this.arboWorker.removeEventListener('message', handler);
          if (msg.type === 'audio') resolve(msg);
          else reject(new Error(msg.message || 'Gagal sintesis'));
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

  // ─── OmniVoice (WebGPU Custom Engine + ONNX Fallback) ──────────────────────

  async ensureOmniVoiceReady({ forceCPU = false, onStatus } = {}) {
    if (this.omniReady && this.omniWorker) {
      return { backend: this.omniBackend };
    }

    if (!forceCPU && !this.capabilities.canRunOmniVoiceWebGPU && this.capabilities.lowMemory) {
      throw new Error(
        'Browser perangkat ini belum mendukung WebGPU 16-bit (shader-f16) yang dibutuhkan OmniVoice di HP. Gunakan ArboTTS Paradee-8M yang berjalan lancar di semua perangkat.'
      );
    }

    // Free ArboTTS memory before loading the ~1.2 GB OmniVoice model
    if (this.arboWorker) {
      this.unload('arbo');
    }

    return await new Promise((resolve, reject) => {
      if (this.omniWorker) this.omniWorker.terminate();
      const worker = new Worker('./workers/tts-worker.js', { type: 'module' });
      this.omniWorker = worker;

      worker.onerror = (err) => {
        this.omniReady = false;
        reject(new Error(err?.message || 'OmniVoice worker error'));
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
          reject(new Error('Memori GPU perangkat tidak mencukupi untuk OmniVoice (~1.2 GB). Gunakan ArboTTS Fast Engine.'));
          return;
        }
        if (msg.type === 'plan') {
          // User already initiated download explicitly from Model Manager or TTS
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
          resolve({ backend: msg.backend, encoderCached: msg.encoderCached });
          return;
        }
        if (msg.type === 'error') {
          worker.removeEventListener('message', onMsg);
          this.omniReady = false;
          reject(new Error(msg.message || 'Gagal menginisialisasi OmniVoice'));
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
      });
    });
  }

  async synthesizeOmniVoice({
    text,
    lang = null,
    instruct = 'female, moderate pitch',
    refTokens = null,
    refText = null,
    speed = 1.0,
    pauseMs = 350,
    numStep = 20,
    onProgress,
  }) {
    this.activeSynthesisAbort = false;
    await this.ensureOmniVoiceReady({ onStatus: onProgress });

    const chunks = chunkText(text, refTokens && refText ? { refText, refTokens: Math.floor(refTokens.length / 8) } : {});
    const items = chunks.length > 0 ? chunks : [{ text: text.trim(), pauseAfter: 0 }];
    const audioPieces = [];
    const t0 = performance.now();

    // If a saved neural cloned voice is passed, reuse its exact reference for every chunk
    let chainedTokens = refTokens ? new Int32Array(refTokens) : null;
    let chainedText = refTokens ? (refText || null) : null;
    let chainedRateTokens = null;

    for (let i = 0; i < items.length; i++) {
      if (this.activeSynthesisAbort) throw new Error('Dibatalkan oleh pengguna.');

      const chunk = items[i];
      const jobId = ++this.jobSeq;

      onProgress?.({
        stage: 'generating',
        percent: Math.round((i / items.length) * 100),
        detail: items.length > 1
          ? `OmniVoice: bagian ${i + 1}/${items.length}...`
          : 'OmniVoice sedang menghasilkan suara...',
      });

      const res = await new Promise((resolve, reject) => {
        const handler = (e) => {
          const msg = e.data;
          if (msg.type === 'progress') {
            let pct = Math.round((i / items.length) * 100);
            const totalSteps = msg.numStep || msg.totalSteps || numStep;
            if (msg.step && totalSteps) {
              const frac = (i + msg.step / totalSteps) / items.length;
              pct = Math.min(99, Math.round(frac * 100));
            }
            const stepLabel = msg.step && totalSteps
              ? `Langkah ${msg.step}/${totalSteps}`
              : (msg.detail || 'Memproses...');
            onProgress?.({
              stage: msg.stage || 'generating',
              percent: pct,
              detail: items.length > 1 ? `Bagian ${i + 1}/${items.length} • ${stepLabel}` : stepLabel,
            });
            return;
          }
          if (msg.jobId !== undefined && msg.jobId !== jobId) return;
          if (msg.type === 'audio') {
            this.omniWorker.removeEventListener('message', handler);
            resolve(msg);
          } else if (msg.type === 'cancelled') {
            this.omniWorker.removeEventListener('message', handler);
            reject(new Error('Dibatalkan oleh pengguna.'));
          } else if (msg.type === 'error') {
            this.omniWorker.removeEventListener('message', handler);
            reject(new Error(msg.message || 'OmniVoice synthesis gagal'));
          }
        };

        this.omniWorker.addEventListener('message', handler);
        const refCopy = chainedTokens ? new Int32Array(chainedTokens) : null;
        // OmniVoice natively detects language from text when lang is null (VocoLoco standard).
        this.omniWorker.postMessage({
          type: 'synthesize',
          jobId,
          text: chunk.text,
          lang: null,
          instruct: refCopy ? null : (instruct || null),
          refTokens: refCopy,
          refText: refCopy ? chainedText : null,
          refRateTokens: chainedRateTokens,
          denoise: !refCopy,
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

      audioPieces.push({
        pcm: res.pcm,
        pauseAfterMs: chunk.pauseAfter ? Math.round(chunk.pauseAfter * 1000) : pauseMs,
      });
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

  // ─── Phase 6: Isolated Neural Voice Encoder (HiggsAudioV2, ~622 MB) ────────

  async encodeVoiceReference(pcm24k, onProgress) {
    if (!this.capabilities.hasWebGPU) {
      throw new Error('Neural Voice Cloning (HiggsAudioV2) membutuhkan WebGPU. Gunakan mode Acoustic Clone (ArboTTS) di perangkat ini.');
    }

    // RAM safety for iPhone: unload TTS & ASR workers before loading the 622 MB encoder
    this.unload('all');

    const id = ++this.jobSeq;
    const worker = new Worker('./workers/encoder-worker.js', { type: 'module' });
    this.encoderWorker = worker;

    try {
      return await new Promise((resolve, reject) => {
        worker.onerror = (err) => reject(new Error(err?.message || 'Encoder worker error'));
        worker.onmessage = (e) => {
          const msg = e.data;
          if (msg.type === 'progress') {
            let pct = null;
            if (msg.totalBytes && msg.loadedBytes != null) {
              pct = Math.min(99, Math.round((msg.loadedBytes / msg.totalBytes) * 100));
            }
            onProgress?.({
              stage: msg.stage || 'encoding',
              percent: pct,
              detail: msg.detail || 'Mengekstrak embedding suara...',
            });
          } else if (msg.type === 'encoded' && msg.id === id) {
            resolve({
              tokens: msg.tokens, // Int32Array [C*T]
              tokenCount: msg.tokenCount,
              numCodebooks: msg.numCodebooks,
              duration: msg.duration,
            });
          } else if (msg.type === 'error') {
            reject(new Error(msg.message || 'Gagal mengekstrak voice embedding'));
          }
        };

        const copy = new Float32Array(pcm24k);
        worker.postMessage({ type: 'encode', id, pcm: copy, base: HF_OMNIVOICE_BASE }, [copy.buffer]);
      });
    } finally {
      // Immediately terminate worker so iOS/WebKit releases all 622 MB GPU memory
      this.unload('encoder');
    }
  }

  // ─── Phase 6: Optional Whisper Large-v3-Turbo ASR (~936 MB) ────────────────

  async transcribeReferenceAudio(pcm16k, onProgress) {
    if (!this.capabilities.canRunOmniVoiceWebGPU) {
      throw new Error('Whisper WebGPU membutuhkan dukungan shader-f16. Kamu tetap bisa mengetik transkrip referensi secara manual (hemat 936 MB!).');
    }

    // RAM safety for iPhone: unload TTS & Encoder workers before loading Whisper
    this.unload('all');

    const id = ++this.jobSeq;
    const worker = new Worker('./workers/asr-worker.js', { type: 'module' });
    this.asrWorker = worker;

    try {
      return await new Promise((resolve, reject) => {
        worker.onerror = (err) => reject(new Error(err?.message || 'Whisper ASR worker error'));
        worker.onmessage = (e) => {
          const msg = e.data;
          if (msg.type === 'progress') {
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
            reject(new Error(msg.message || 'Transkripsi Whisper gagal'));
          }
        };

        const copy = new Float32Array(pcm16k);
        worker.postMessage(
          {
            type: 'transcribe',
            id,
            pcm: copy,
            base: HF_OMNIVOICE_BASE,
            resident: !this.capabilities.lowMemory,
          },
          [copy.buffer]
        );
      });
    } finally {
      this.unload('asr');
    }
  }
}

/**
 * Split text for ArboTTS into sentence/paragraph chunks (~240 chars max)
 * while respecting [pause] or [pause 1.5s] tags and double newlines.
 */
function splitArboText(raw) {
  const cleaned = raw.trim();
  if (!cleaned) return [];

  const paragraphs = cleaned.split(/\n{2,}/);
  const chunks = [];

  for (let p = 0; p < paragraphs.length; p++) {
    const para = paragraphs[p].trim();
    if (!para) continue;

    // Split on [pause] or [pause 1.2s] tags
    const parts = para.split(/(\[pause(?:\s+[\d.]+s?)?\])/gi);
    for (let k = 0; k < parts.length; k++) {
      const part = parts[k].trim();
      if (!part) continue;

      const pauseMatch = part.match(/^\[pause(?:\s+([\d.]+)s?)?\]$/i);
      if (pauseMatch) {
        const sec = pauseMatch[1] ? parseFloat(pauseMatch[1]) : 0.8;
        if (chunks.length > 0) {
          chunks[chunks.length - 1].pauseMs = Math.round(sec * 1000);
        }
        continue;
      }

      // Split long blocks by sentence boundary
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
      if (buf.trim()) {
        chunks.push({ text: buf.trim(), pauseMs: null });
      }
    }

    if (p < paragraphs.length - 1 && chunks.length > 0 && chunks[chunks.length - 1].pauseMs === null) {
      chunks[chunks.length - 1].pauseMs = 550; // natural paragraph pause
    }
  }

  return chunks;
}
