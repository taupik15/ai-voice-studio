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

/** v3.8.0: Off-thread active RMS, peak, and 16-bucket waveform summary (eliminates main-thread PCM scanning). */
export function computeInt16StatsAndPeaks(pcm16, sampleRate = 24000, buckets = 16) {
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

  const rms = activeCount > 0 ? Math.sqrt(activeSum / activeCount) : 0;
  return { rms, peak: maxAbs, peaks };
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
