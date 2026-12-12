/**
 * Optional Whisper Large-v3-Turbo ASR Worker (Phase 6 & 12)
 */

import { fetchAndCacheManifestJson } from './model-files.js';
import { WhisperEngine } from './engine/whisper-engine.js';
import { resolveWorkerWeights } from './shared-audio.js';

const FILES = 'engine/whisper-i8';
const CACHE_NAME = 'vocoloco-asr-v2';
const OLD_CACHE = 'vocoloco-asr-v1';

const progress = { loaded: 0, total: 0, lastPost: 0 };
function postProgress(phase, force = false) {
  const now = performance.now();
  if (!force && now - progress.lastPost < 250) return;
  progress.lastPost = now;
  postMessage({ type: 'progress', phase, loadedBytes: progress.loaded, totalBytes: progress.total || null });
}

const resolveWeights = (url, localOnly = false) =>
  resolveWorkerWeights(url, {
    cacheName: CACHE_NAME,
    localOnly,
    missingMessage: 'Whisper Large-v3-Turbo belum terunduh atau file lokal hilang. Unduh Whisper di Model Manager atau gunakan transkrip manual.',
    onProgress: (loaded, total) => {
      progress.loaded = loaded;
      progress.total = total;
      postProgress('download', true);
    },
  });

let engine = null;
let gpuDevice = null;
let loading = null;

function load(base, resident, localOnly = false) {
  loading ??= (async () => {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
    if (!adapter?.features.has('shader-f16')) {
      throw Object.assign(new Error('Auto-transkrip Whisper membutuhkan WebGPU dengan fitur shader-f16.'), { code: 'no-webgpu' });
    }
    const url = `${base}/${FILES}`;
    const manifest = await fetchAndCacheManifestJson(`${url}.json`, { localOnly });
    const source = await resolveWeights(`${url}.bin`, localOnly);
    postProgress('compile', true);
    const lim = adapter.limits;
    gpuDevice = await adapter.requestDevice({
      requiredFeatures: ['shader-f16'],
      requiredLimits: { maxStorageBufferBindingSize: lim.maxStorageBufferBindingSize, maxBufferSize: lim.maxBufferSize },
    });
    const dev = gpuDevice;
    dev.lost.then((info) => {
      if (info.reason !== 'destroyed' && dev === gpuDevice) {
        console.warn('[asr] GPU device lost:', info.message);
        engine = null;
        gpuDevice = null;
        loading = null;
        postMessage({ type: 'error', code: 'gpu-lost', message: `Perangkat GPU terputus saat menjalankan Whisper (${info.message || 'device lost'})` });
      }
    });
    engine = await WhisperEngine.load(gpuDevice, manifest, source, { resident });
    await caches.delete(OLD_CACHE).catch(() => {});
  })();
  loading.catch(() => { loading = null; });
  return loading;
}

let queue = Promise.resolve();

self.onmessage = (e) => {
  const msg = e.data;
  if (!msg) return;
  if (msg.type === 'unload') {
    try { engine?.destroy?.(); } catch { /* ignore */ }
    try { gpuDevice?.destroy?.(); } catch { /* ignore */ }
    engine = null;
    gpuDevice = null;
    loading = null;
    postMessage({ type: 'unloaded' });
    return;
  }
  queue = queue.then(async () => {
    try {
      await load(msg.base, msg.resident, !!msg.localOnly);
      if (msg.type === 'load') {
        postMessage({ type: 'ready' });
      } else if (msg.type === 'transcribe') {
        postMessage({ type: 'progress', phase: 'transcribe' });
        const { text, lang } = await engine.transcribe(msg.pcm);
        postMessage({ type: 'result', id: msg.id, text, lang });
      }
    } catch (err) {
      console.warn('[asr]', err);
      postMessage({ type: 'error', id: msg.id ?? null, code: err.code || (err.name === 'NotFoundError' ? 'models-gone' : 'failed'), message: err.message });
    }
  });
};
