/**
 * ArboTTS / Paradee-8M Web Worker (ES Module)
 * Supports CDN fallback + Service Worker runtime cache for offline execution.
 */

import { textToParadeeTokens } from '../js/arbo/g2p.js';

const ORT_CDNS = [
  'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/',
  'https://unpkg.com/onnxruntime-web@1.20.1/dist/',
];

let ort = null;
let session = null;
let vocabConfig = null;

async function ensureOrt() {
  if (ort) return ort;
  let lastErr = null;
  for (const base of ORT_CDNS) {
    try {
      const mod = await import(`${base}ort.wasm.min.mjs`);
      mod.env.wasm.wasmPaths = base;
      mod.env.wasm.simd = true;
      mod.env.wasm.numThreads = self.crossOriginIsolated
        ? Math.min(navigator.hardwareConcurrency || 2, 4)
        : 1;
      ort = mod;
      return ort;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Runtime ONNX WebAssembly gagal dimuat (pastikan pernah membuka aplikasi saat online agar runtime tersimpan di cache PWA): ${lastErr?.message || ''}`
  );
}

self.onmessage = async (e) => {
  const msg = e.data;

  if (msg.type === 'init') {
    try {
      postMessage({ type: 'progress', stage: 'loading', detail: 'Memuat runtime WebAssembly SIMD...' });
      await ensureOrt();

      vocabConfig = msg.vocab;
      postMessage({ type: 'progress', stage: 'loading', detail: 'Menginisialisasi model Paradee-8M (INT8)...' });

      if (session) {
        try { await session.release(); } catch { /* ignore */ }
        session = null;
      }

      const modelBytes = new Uint8Array(msg.modelBuffer);
      session = await ort.InferenceSession.create(modelBytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });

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
    const { jobId, text, lang = 'id', speed = 1.0 } = msg;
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
      const pcm = new Float32Array(waveform.length);
      pcm.set(waveform);

      const latencyMs = Math.round(performance.now() - t0);
      postMessage({ type: 'audio', jobId, pcm, sampleRate: 24000, ipa, latencyMs }, [pcm.buffer]);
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
