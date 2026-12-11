/**
 * Isolated HiggsAudioV2 Voice Encoder Worker (Phase 5 & 12)
 */

import { inspectFile, openDiskFile, openCacheSource, fetchAndCacheManifestJson } from './model-files.js';
import { httpSource } from './engine/omnivoice-engine.js';
import { AudioEncoder } from './engine/audio-encoder.js';

const FILES = 'engine/encoder-f32';
const CACHE_NAME = 'omnivoice-models-v1';
const HOP = 960;

async function resolveWeights(url, localOnly = false) {
  const diskLocal = await openDiskFile(url, { localOnly: true });
  if (diskLocal) return diskLocal;

  const cacheLocal = await openCacheSource(CACHE_NAME, url);
  if (cacheLocal) return cacheLocal;

  if (localOnly) {
    throw Object.assign(
      new Error('HiggsAudioV2 Voice Encoder belum terunduh atau file lokal hilang. Unduh Encoder terlebih dahulu.'),
      { code: 'models-gone' }
    );
  }

  const info = await inspectFile(await caches.open(CACHE_NAME), url, { allowNetwork: true });
  let loaded = info.cachedBytes;
  let lastPost = 0;
  const post = (force = false) => {
    const now = performance.now();
    if (!force && now - lastPost < 250) return;
    lastPost = now;
    const amount = info.size ? `${Math.min(100, Math.floor((loaded / info.size) * 100))}%` : `${(loaded / 1e6).toFixed(0)} MB`;
    postMessage({ type: 'progress', stage: 'encoder-download', loadedBytes: loaded, totalBytes: info.size || null, detail: `Mengunduh voice encoder ${amount}` });
  };
  if (!info.complete) post(true);
  const source = (await openDiskFile(url, { size: info.size, onBytes: (n) => { loaded += n; post(); } })) ?? httpSource(url);
  if (!info.complete) postMessage({ type: 'progress', stage: 'encoder-download', done: true, detail: 'Voice encoder siap' });
  return source;
}

let encoder = null;
let gpuDevice = null;

async function load(base, localOnly = false, resident = true) {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
  if (!adapter?.features.has('shader-f16')) {
    throw Object.assign(new Error('Voice encoder membutuhkan WebGPU dengan fitur shader-f16.'), { code: 'encoder-unavailable' });
  }
  const url = `${base}/${FILES}`;
  postMessage({ type: 'progress', stage: 'loading', detail: 'Memuat manifest HiggsAudioV2 Encoder...' });
  const manifest = await fetchAndCacheManifestJson(`${url}.json`, { localOnly });
  const source = await resolveWeights(`${url}.bin`, localOnly);

  postMessage({ type: 'progress', stage: 'loading', detail: 'Menyiapkan shader WebGPU Encoder...' });
  const lim = adapter.limits;
  gpuDevice = await adapter.requestDevice({
    requiredFeatures: ['shader-f16'],
    requiredLimits: { maxStorageBufferBindingSize: lim.maxStorageBufferBindingSize, maxBufferSize: lim.maxBufferSize },
  });
  const dev = gpuDevice;
  dev.lost.then((info) => {
    if (info.reason !== 'destroyed' && dev === gpuDevice) {
      encoder = null;
      gpuDevice = null;
      postMessage({ type: 'error', code: 'gpu-lost', message: `Perangkat GPU terputus saat menjalankan encoder (${info.message || 'device lost'})` });
    }
  });
  return AudioEncoder.load(gpuDevice, manifest, source, { resident: !!resident });
}

let queue = Promise.resolve();

self.onmessage = ({ data: msg }) => {
  if (!msg) return;
  if (msg.type === 'unload') {
    try { encoder?.destroy?.(); } catch { /* ignore */ }
    try { gpuDevice?.destroy?.(); } catch { /* ignore */ }
    encoder = null;
    gpuDevice = null;
    postMessage({ type: 'unloaded' });
    return;
  }
  if (msg.type !== 'encode') return;
  queue = queue.then(async () => {
    try {
      encoder ??= await load(msg.base, !!msg.localOnly, msg.resident !== false);
      postMessage({ type: 'progress', stage: 'encoding', detail: 'Mengekstrak voice tokens dari audio referensi...' });
      const pcm = msg.pcm.subarray(0, msg.pcm.length - (msg.pcm.length % HOP));
      const { codes, T } = await encoder.encode(pcm);
      postMessage({ type: 'encoded', id: msg.id, tokens: codes, tokenCount: T, numCodebooks: codes.length / T, duration: pcm.length / 24000 }, [codes.buffer]);
    } catch (err) {
      console.warn('[encoder]', err);
      postMessage({ type: 'error', id: msg.id, code: err.code || (err.name === 'NotFoundError' ? 'models-gone' : 'encode-failed'), message: err.message });
    }
  });
};
