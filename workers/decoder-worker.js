/**
 * Isolated WebGPU AudioDecoder Worker (V3.1 — iPhone Safari Anti-Crash Architecture)
 *
 * WebKit/Safari only returns a worker's Metal GPU memory to the OS when the worker
 * terminates. By running the 85 MB HiggsAudioV2 DAC AudioDecoder in its own short-lived
 * worker AFTER `tts-worker.js` (1.08 GB) has terminated, iPhone peak GPU usage stays
 * <= 1.18 GB during diffusion and <= 135 MB during decoding — completely preventing
 * WebKit GPUProcess Jetsam crashes on Seimbang (20 steps), Denoise, and Maksimal (32 steps)!
 *
 * In:
 *  - { type: 'decode-batch', batchId, base, localOnly, window, items: [{ jobId, chunkIndex, tokens, tokenCount, tempo, leadMs, trailMs, normalize }] }
 *  - { type: 'measure-pitch', requestId, base, localOnly, tokens, C }
 * Out:
 *  - { type: 'progress', stage: 'decoding', detail }
 *  - { type: 'batch-decoded', batchId, items: [{ jobId, chunkIndex, pcm16, peak, sampleRate }] }
 *  - { type: 'pitch-measured', requestId, key, pitch }
 *  - { type: 'error', batchId?, requestId?, code, message }
 */

import { fetchAndCacheManifestJson } from './model-files.js';
import { AudioDecoder } from './engine/audio-decoder.js';
import { timeStretch } from '../vendor/time-stretch.js';
import { voicePitch, refInfoKey } from './voice-pitch.js';
import { float32ToInt16, postProcessAudio, computeInt16StatsAndPeaks, resolveWorkerWeights } from './shared-audio.js';

const DECODER_FILES = 'engine/decoder-f32';
const CACHE_NAME = 'omnivoice-models-v1';

let gpuDevice = null;
let audioDecoder = null;
let loadedSampleRate = 24000;

const resolveDecoderSource = (url, localOnly = true) =>
  resolveWorkerWeights(url, {
    cacheName: CACHE_NAME,
    localOnly,
    missingMessage: 'Bobot AudioDecoder lokal tidak ditemukan. Verifikasi OmniVoice Pro di Model Manager.',
  });

async function ensureDecoder(base, { localOnly = true, windowSize = 48, preferWreg = false } = {}) {
  if (audioDecoder && gpuDevice) return audioDecoder;

  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
  if (!adapter) {
    throw Object.assign(new Error('WebGPU adapter tidak tersedia untuk AudioDecoder.'), { code: 'no-webgpu' });
  }

  const cfg = await fetchAndCacheManifestJson(`${base}/omnivoice-config.json`, { localOnly }).catch(() => null);
  if (cfg?.sampling_rate) loadedSampleRate = cfg.sampling_rate;

  const url = `${base}/${DECODER_FILES}`;
  const decMan = await fetchAndCacheManifestJson(`${url}.json`, { localOnly });
  const decSource = await resolveDecoderSource(`${url}.bin`, localOnly);

  const lim = adapter.limits;
  gpuDevice = await adapter.requestDevice({
    requiredFeatures: ['shader-f16'].filter((f) => adapter.features.has(f)),
    requiredLimits: {
      maxStorageBufferBindingSize: lim.maxStorageBufferBindingSize,
      maxBufferSize: lim.maxBufferSize,
      maxComputeWorkgroupStorageSize: lim.maxComputeWorkgroupStorageSize,
      maxComputeInvocationsPerWorkgroup: lim.maxComputeInvocationsPerWorkgroup,
    },
  });

  const dev = gpuDevice;
  dev.lost.then((info) => {
    if (info.reason !== 'destroyed' && dev === gpuDevice) {
      audioDecoder = null;
      gpuDevice = null;
      postMessage({ type: 'error', code: 'gpu-lost', message: `GPU terputus saat decode audio (${info.message || 'device lost'})` });
    }
  });

  audioDecoder = await AudioDecoder.load(gpuDevice, decMan, decSource, {
    resident: true,
    window: windowSize,
    preferWreg,
  });
  return audioDecoder;
}

function cleanup() {
  try { audioDecoder?.destroy?.(); } catch { /* ignore */ }
  try { gpuDevice?.destroy?.(); } catch { /* ignore */ }
  audioDecoder = null;
  gpuDevice = null;
}

let queue = Promise.resolve();

self.onmessage = (e) => {
  const msg = e.data;
  if (!msg) return;

  if (msg.type === 'unload') {
    cleanup();
    postMessage({ type: 'unloaded' });
    return;
  }

  queue = queue.then(async () => {
    if (msg.type === 'decode-batch') {
      const { batchId, base, localOnly = true, window: win = 48, preferWreg = false, items = [] } = msg;
      try {
        postMessage({ type: 'progress', stage: 'decoding', detail: `Menyiapkan decoder terisolasi (${items.length} bagian)...` });
        const dec = await ensureDecoder(base, { localOnly, windowSize: win, preferWreg });
        postMessage({ type: 'progress', stage: 'decoding', detail: `Mendekode ${items.length} bagian audio...` });

        // P2-P05: Convert each decoded Float32Array immediately to compact Int16Array via onItem callback
        // so 18-30 Float32Array chunks never accumulate in worker RAM simultaneously!
        const outItems = [];
        const transfers = [];
        await dec.decodeBatch(
          items.map((it) => ({ codes: it.tokens, T: it.tokenCount })),
          (i, rawPcm) => {
            const it = items[i];
            const stretched = timeStretch(rawPcm, loadedSampleRate, it.tempo ?? 1.0);
            const { pcm, peak } = postProcessAudio(stretched, loadedSampleRate, it.normalize ?? true, {
              leadMs: it.leadMs ?? 120,
              trailMs: it.trailMs ?? 180,
            });
            const pcm16 = float32ToInt16(pcm);
            const stats = computeInt16StatsAndPeaks(pcm16, loadedSampleRate, 16);
            outItems.push({
              jobId: it.jobId,
              chunkIndex: it.chunkIndex,
              pcm16,
              peak: stats.peak || peak,
              rms: stats.rms,
              peaks: stats.peaks,
              sampleRate: loadedSampleRate,
            });
            transfers.push(pcm16.buffer);
            // P2-1: Emit per-chunk heartbeat so 180s watchdog resets even on waveSize=30 mobile batches
            postMessage({
              type: 'progress',
              stage: 'decoding',
              detail: `Mendekode bagian ${i + 1}/${items.length}...`,
            });
          },
          { retainResults: false }
        );

        cleanup();
        postMessage({ type: 'batch-decoded', batchId, items: outItems }, transfers);
      } catch (err) {
        cleanup();
        postMessage({
          type: 'error',
          batchId,
          code: err?.code || (err?.name === 'NotFoundError' ? 'models-gone' : 'decode-failed'),
          message: `Decode audio gagal: ${err?.message || err}`,
        });
      }
    } else if (msg.type === 'measure-pitch') {
      const { requestId, base, localOnly = true, tokens, C = 8 } = msg;
      try {
        const dec = await ensureDecoder(base, { localOnly, windowSize: 48 });
        const T = Math.floor(tokens.length / C);
        const key = refInfoKey(tokens, C);
        const pcm = await dec.decode(tokens, T);
        const pitch = voicePitch(pcm, loadedSampleRate);
        cleanup();
        postMessage({ type: 'pitch-measured', requestId, key, pitch });
      } catch (err) {
        cleanup();
        postMessage({
          type: 'error',
          requestId,
          code: err?.code || 'pitch-failed',
          message: err?.message || String(err),
        });
      }
    }
  });
};
