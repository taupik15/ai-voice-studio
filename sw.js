/**
 * AI Voice Studio Service Worker (V2 — Phase 12 Offline PWA & Persistence)
 *
 * - Keeps all AI model weights strictly OUTSIDE the app shell cache.
 * - Precaches ALL local JS, workers, WebGPU engines, and vendor modules.
 * - Caches external onnxruntime-web scripts/WASM separately in `ai-voice-studio-runtime-v1`
 *   without ever intercepting Hugging Face weights.
 */

const SHELL_CACHE = 'ai-voice-studio-shell-v28';
const RUNTIME_CACHE = 'ai-voice-studio-runtime-v1';

const CORE_SHELL_ASSETS = new Set([
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './js/app.js',
  './js/engine-manager.js',
  './js/model-manager.js',
  './js/model-registry.js',
  './js/storage-db.js',
  './js/job-store.js',
]);

const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './js/app.js',
  './js/device.js',
  './js/model-registry.js',
  './js/model-manager.js',
  './js/engine-manager.js',
  './js/audio-utils.js',
  './js/storage-db.js',
  './js/job-store.js',
  './js/stream-player.js',
  './js/trim-editor.js',
  './js/ui-perf-modal.js',
  './js/ui-voices.js',
  './js/arbo/g2p.js',
  './js/arbo/en_dict.js',
  './js/arbo/dsp.js',
  './workers/sha256-stream.js',
  './workers/model-files.js',
  './workers/model-download-worker.js',
  './workers/arbo-worker.js',
  './workers/tts-worker.js',
  './workers/decoder-worker.js',
  './workers/encoder-worker.js',
  './workers/asr-worker.js',
  './workers/export-worker.js',
  './workers/shared-audio.js',
  './workers/gpu-postprocess.js',
  './workers/unmask-schedule.js',
  './workers/voice-pitch.js',
  './workers/engine/omnivoice-engine.js',
  './workers/engine/audio-decoder.js',
  './workers/engine/audio-encoder.js',
  './workers/engine/whisper-engine.js',
  './workers/engine/qwen2-tokenizer.js',
  './workers/engine/gelu.js',
  './vendor/lamejs.min.js',
  './vendor/text-chunker.js',
  './vendor/sentence-buffer.js',
  './vendor/duration-estimator.js',
  './vendor/audio-postprocess.js',
  './vendor/time-stretch.js',
];

function isOrtRuntimeAsset(url) {
  const hostOk = url.hostname === 'cdn.jsdelivr.net' || url.hostname === 'unpkg.com';
  return hostOk && url.pathname.includes('onnxruntime-web@') && /\.(mjs|js|wasm)$/i.test(url.pathname);
}

// F-15: Validate all core shell assets during install (never silently install a broken partial shell)
// and avoid mid-render version skew by waiting for idle SKIP_WAITING when existing tabs are active.
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const results = await Promise.allSettled(
      SHELL_ASSETS.map(async (asset) => {
        const resp = await fetch(new Request(asset, { cache: 'reload' }));
        if (!resp || !resp.ok || resp.status !== 200) {
          throw new Error(`HTTP ${resp?.status || 0} for ${asset}`);
        }
        await cache.put(asset, resp);
        return asset;
      })
    );
    const coreFailed = [];
    const optFailed = [];
    results.forEach((r, idx) => {
      if (r.status === 'rejected') {
        const asset = SHELL_ASSETS[idx];
        if (CORE_SHELL_ASSETS.has(asset)) coreFailed.push(`${asset} (${r.reason?.message || 'error'})`);
        else optFailed.push(asset);
      }
    });
    if (optFailed.length > 0) {
      console.warn('[sw] Optional assets failed precache:', optFailed.join(', '));
    }
    if (coreFailed.length > 0) {
      throw new Error(`[sw] Core shell precache failed: ${coreFailed.join('; ')}`);
    }
    const existingClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (existingClients.length === 0) {
      await self.skipWaiting();
    }
  })());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.startsWith('ai-voice-studio-shell-') && k !== SHELL_CACHE)
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  if (url.origin !== self.location.origin) {
    if (!isOrtRuntimeAsset(url)) return; // Never intercept Hugging Face or model weights
    event.respondWith(
      caches.open(RUNTIME_CACHE).then(async (cache) => {
        const hit = (await cache.match(req, { ignoreVary: true })) || (await cache.match(req.url, { ignoreVary: true }));
        if (hit && hit.ok && hit.status === 200 && hit.type !== 'opaque') return hit;
        const resp = await fetch(req);
        const ct = (resp?.headers?.get('content-type') || '').toLowerCase();
        if (resp && resp.ok && resp.status === 200 && resp.type !== 'opaque' && !ct.includes('text/html')) {
          cache.put(req.url, resp.clone()).catch(() => {});
        }
        return resp;
      })
    );
    return;
  }

  event.respondWith(
    fetch(req)
      .then((resp) => {
        if (resp && resp.status === 200) {
          const clone = resp.clone();
          caches.open(SHELL_CACHE).then((c) => c.put(req, clone)).catch(() => {});
        }
        return resp;
      })
      .catch(async () => {
        const shellCache = await caches.open(SHELL_CACHE);
        const cached = (await shellCache.match(req)) || (await caches.match(req));
        if (cached) return cached;
        if (req.mode === 'navigate') {
          return (await shellCache.match('./index.html')) || caches.match('./index.html');
        }
        throw new Error('Offline dan aset belum tersedia di cache');
      })
  );
});
