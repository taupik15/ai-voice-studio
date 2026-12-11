/**
 * Shared Worker Audio & Weight Resolution Helpers (v3.5 — P3 Deduplication)
 * Single source of truth for float32ToInt16, postProcessAudio, and local-first weight loading
 * shared across tts-worker, decoder-worker, encoder-worker, and asr-worker.
 */

import { inspectFile, openDiskFile, openCacheSource } from './model-files.js';
import { httpSource } from './engine/omnivoice-engine.js';
import { trimAndFade, peakAbs } from '../vendor/audio-postprocess.js';

export function float32ToInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

export function postProcessAudio(pcm, sr, normalize = true, edges = {}) {
  const out = trimAndFade(pcm, sr, { smartTrim: true, minRunMs: 40, ...edges }).pcm;
  let peak = peakAbs(out);
  if (normalize && peak > 1e-6) {
    const s = 0.5 / peak;
    for (let i = 0; i < out.length; i++) out[i] *= s;
    peak = 0.5;
  }
  return { pcm: out, peak };
}

export async function resolveWorkerWeights(
  url,
  {
    cacheName,
    localOnly = true,
    missingMessage = 'File model lokal tidak ditemukan.',
    onProgress = null,
    onDone = null,
  } = {}
) {
  const diskLocal = await openDiskFile(url, { localOnly: true });
  if (diskLocal) return diskLocal;

  const cacheLocal = await openCacheSource(cacheName, url);
  if (cacheLocal) return cacheLocal;

  if (localOnly) {
    throw Object.assign(new Error(missingMessage), { code: 'models-gone' });
  }

  const info = await inspectFile(await caches.open(cacheName), url, { allowNetwork: true });
  let loaded = info.cachedBytes;
  let lastPost = 0;
  const emit = (force = false) => {
    if (!onProgress) return;
    const now = performance.now();
    if (!force && now - lastPost < 250) return;
    lastPost = now;
    onProgress(loaded, info.size || 0);
  };
  if (!info.complete) emit(true);
  const source =
    (await openDiskFile(url, {
      size: info.size,
      onBytes: (n) => {
        loaded += n;
        emit();
      },
    })) ?? httpSource(url);
  if (!info.complete) onDone?.();
  return source;
}
