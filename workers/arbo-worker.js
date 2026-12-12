/**
 * ArboTTS / Paradee-8M Web Worker (V3 — Off-Thread DSP + Int16 Compact Transfer)
 * - Supports Multi-Worker Pool execution for 2.5x–3.5x faster long-form rendering.
 * - Executes SOLA pitch shifting & RBJ biquad EQ entirely inside the worker (zero UI lag).
 * - Uses mobile-safe ORT session config (inspired by VideoPlayer worker.js) to prevent RAM spikes.
 */

import { textToParadeeTokens } from '../js/arbo/g2p.js';
import { applyAcousticDsp, peakNormalize } from '../js/arbo/dsp.js';
import { trimAndFade } from '../vendor/audio-postprocess.js';

const ORT_VERSION = '1.20.1';
const ORT_RUNTIME_CACHE = 'ai-voice-studio-runtime-v1';
const ORT_ENTRY_FILE = 'ort.wasm.min.mjs';
const ORT_REQUIRED_FILES = [
  'ort.wasm.min.mjs',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
];
const ORT_CDNS = [
  `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`,
  `https://unpkg.com/onnxruntime-web@${ORT_VERSION}/dist/`,
];

let ort = null;
let ortBase = null;
let session = null;
let vocabConfig = null;

async function inspectArboRuntimeCache() {
  const ordered = [];
  const partial = [];
  let bestMissing = [...ORT_REQUIRED_FILES];

  if (typeof caches === 'undefined') {
    return { orderedCdns: [...ORT_CDNS], completeCdn: null, missingFiles: bestMissing };
  }

  try {
    const cache = await caches.open(ORT_RUNTIME_CACHE);
    for (const base of ORT_CDNS) {
      const missing = [];
      for (const fname of ORT_REQUIRED_FILES) {
        const url = `${base}${fname}`;
        const hit = (await cache.match(url, { ignoreVary: true })) || (await cache.match(url));
        if (!hit || !hit.ok || hit.status !== 200 || hit.type === 'opaque') {
          missing.push(fname);
        }
      }
      if (missing.length === 0) {
        ordered.push(base);
      } else {
        partial.push(base);
        if (missing.length < bestMissing.length) bestMissing = missing;
      }
    }
  } catch {
    return { orderedCdns: [...ORT_CDNS], completeCdn: null, missingFiles: bestMissing };
  }

  return {
    orderedCdns: [...ordered, ...partial],
    completeCdn: ordered[0] || null,
    missingFiles: ordered.length > 0 ? [] : bestMissing,
  };
}

async function loadOrtFromBase(base, lowMemory = false) {
  if (ort && ortBase === base) return ort;
  const mod = await import(`${base}${ORT_ENTRY_FILE}`);
  mod.env.wasm.wasmPaths = base;
  mod.env.wasm.simd = true;
  mod.env.wasm.proxy = false;
  const maxT = lowMemory ? 2 : 4;
  mod.env.wasm.numThreads = self.crossOriginIsolated
    ? Math.min(navigator.hardwareConcurrency || 2, maxT)
    : 1;
  ort = mod;
  ortBase = base;
  return ort;
}

async function createArboSessionWithFallback(modelBytes, lowMem) {
  const cacheStatus = await inspectArboRuntimeCache();
  const candidates = ort && ortBase
    ? [ortBase, ...cacheStatus.orderedCdns.filter((b) => b !== ortBase)]
    : cacheStatus.orderedCdns;

  const sessOpts = lowMem
    ? { executionProviders: ['wasm'], graphOptimizationLevel: 'extended', enableCpuMemArena: false, enableMemPattern: false }
    : { executionProviders: ['wasm'], graphOptimizationLevel: 'all', enableCpuMemArena: true };

  let lastErr = null;
  for (const base of candidates) {
    try {
      await loadOrtFromBase(base, lowMem);
      try {
        return await ort.InferenceSession.create(modelBytes, sessOpts);
      } catch {
        return await ort.InferenceSession.create(modelBytes, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'basic',
        });
      }
    } catch (err) {
      lastErr = err;
      // Reset cached module reference so fallback CDN can be attempted cleanly
      ort = null;
      ortBase = null;
    }
  }

  const afterCache = await inspectArboRuntimeCache();
  const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  if (isOffline || afterCache.missingFiles.length > 0) {
    const missingList = afterCache.missingFiles.length > 0
      ? afterCache.missingFiles.join(', ')
      : ORT_REQUIRED_FILES.join(', ');
    throw new Error(
      `Runtime ONNX WebAssembly v${ORT_VERSION} belum lengkap untuk mode offline. Aset yang hilang di cache: ${missingList}. Sambungkan ke internet lalu klik "Verifikasi" pada ArboTTS Fast di Model Manager. (${lastErr?.message || ''})`
    );
  }
  throw new Error(`Runtime ONNX WebAssembly v${ORT_VERSION} gagal dimuat dari semua CDN: ${lastErr?.message || ''}`);
}

function f32ToI16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

function computeInt16StatsAndPeaks(pcm16, sampleRate = 24000, buckets = 16) {
  const len = pcm16?.length || 0;
  const peaks = new Array(buckets).fill(0);
  if (len === 0) return { rms: 0, peak: 0, peaks };
  const frame = Math.max(1, Math.round(sampleRate * 0.02));
  const minSq = 10 ** (-45 / 10);
  let activeSum = 0;
  let activeCount = 0;
  let maxAbs = 0;
  const inv = 1 / 32768;
  for (let i = 0; i < len; i += frame) {
    const end = Math.min(len, i + frame);
    let fSum = 0;
    for (let j = i; j < end; j++) {
      const v = pcm16[j] * inv;
      const a = v < 0 ? -v : v;
      if (a > maxAbs) maxAbs = a;
      fSum += v * v;
    }
    const meanSq = fSum / Math.max(1, end - i);
    if (meanSq >= minSq) {
      activeSum += meanSq;
      activeCount++;
    }
  }
  const step = Math.max(1, Math.floor(len / buckets));
  for (let b = 0; b < buckets; b++) {
    let pk = 0;
    const s = b * step;
    const e = Math.min(len, s + step);
    for (let i = s; i < e; i++) {
      const a = Math.abs(pcm16[i]) * inv;
      if (a > pk) pk = a;
    }
    peaks[b] = pk;
  }
  return { rms: activeCount > 0 ? Math.sqrt(activeSum / activeCount) : 0, peak: maxAbs, peaks };
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (!msg) return;

  if (msg.type === 'init') {
    try {
      const lowMem = !!msg.lowMemory;
      postMessage({ type: 'progress', stage: 'loading', detail: 'Memuat runtime WebAssembly SIMD & Paradee-8M (INT8)...' });

      vocabConfig = msg.vocab;
      if (session) {
        try { await session.release(); } catch { /* ignore */ }
        session = null;
      }

      const modelBytes = new Uint8Array(msg.modelBuffer);
      session = await createArboSessionWithFallback(modelBytes, lowMem);

      postMessage({ type: 'ready', backend: 'wasm-simd' });
    } catch (err) {
      postMessage({
        type: 'error',
        code: 'arbo-init-failed',
        message: `Gagal memuat ArboTTS: ${err.message}`,
      });
    }
    return;
  }

  if (msg.type === 'synthesize') {
    const {
      jobId,
      text,
      lang = 'id',
      speed = 1.0,
      dspRecipe = null,
      outputInt16 = true,
      leadMs = 60,
      trailMs = 100,
    } = msg;
    try {
      if (!session || !vocabConfig) throw new Error('Model ArboTTS belum dimuat.');

      const t0 = performance.now();
      const { ipa, inputIds, tokens } = textToParadeeTokens(text, vocabConfig, lang);
      if (!tokens || tokens.length === 0) {
        throw new Error('Teks tidak mengandung karakter yang bisa disuarakan.');
      }

      const inputIdsTensor = new ort.Tensor('int64', inputIds, [1, inputIds.length]);
      const speedTensor = new ort.Tensor('float32', new Float32Array([speed]), [1]);

      const results = await session.run({ input_ids: inputIdsTensor, speed: speedTensor });
      const waveform = results.waveform.data;
      let pcm = new Float32Array(waveform.length);
      pcm.set(waveform);
      try { inputIdsTensor.dispose?.(); speedTensor.dispose?.(); results.waveform?.dispose?.(); } catch { /* ignore */ }

      // Execute full acoustic DSP (pitch shift + RBJ biquad EQ + normalization) right inside worker!
      if (dspRecipe && Object.keys(dspRecipe).length > 0) {
        pcm = await applyAcousticDsp(pcm, 24000, dspRecipe);
      } else {
        pcm = peakNormalize(pcm, 0.94);
      }

      // v3.8.0: Smart outer-edge silence trim & 5 ms anti-click fade so multi-chunk joins are seamless
      pcm = trimAndFade(pcm, 24000, { smartTrim: true, minRunMs: 35, leadMs, trailMs, fadeMs: 5 }).pcm;

      const latencyMs = Math.round(performance.now() - t0);
      if (outputInt16) {
        const pcm16 = f32ToI16(pcm);
        const stats = computeInt16StatsAndPeaks(pcm16, 24000, 16);
        postMessage(
          {
            type: 'audio',
            jobId,
            pcm16,
            sampleRate: 24000,
            ipa,
            latencyMs,
            rms: stats.rms,
            peak: stats.peak,
            peaks: stats.peaks,
          },
          [pcm16.buffer]
        );
      } else {
        postMessage({ type: 'audio', jobId, pcm, sampleRate: 24000, ipa, latencyMs }, [pcm.buffer]);
      }
    } catch (err) {
      postMessage({
        type: 'error',
        jobId,
        code: 'arbo-synth-failed',
        message: `Sintesis ArboTTS gagal: ${err.message}`,
      });
    }
    return;
  }

  if (msg.type === 'unload') {
    if (session) {
      try { await session.release(); } catch { /* ignore */ }
      session = null;
    }
    vocabConfig = null;
    postMessage({ type: 'unloaded' });
  }
};
