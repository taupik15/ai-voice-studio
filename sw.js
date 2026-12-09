/**
 * AI Voice Studio Service Worker
 * Network-first for app shell so updates on GitHub Pages arrive immediately,
 * with automatic offline cache fallback. External model downloads are never
 * intercepted here (handled directly by IndexedDB & OPFS Model Manager).
 */

const SHELL_CACHE = 'ai-voice-studio-shell-v3';
const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './icons/icon.svg',
  './js/app.js',
  './js/device.js',
  './js/model-manager.js',
  './js/engine-manager.js',
  './js/audio-utils.js',
  './js/storage-db.js',
  './js/trim-editor.js',
  './js/arbo/g2p.js',
  './js/arbo/en_dict.js',
  './js/arbo/dsp.js',
  './workers/arbo-worker.js',
  './workers/tts-worker.js',
  './workers/encoder-worker.js',
  './workers/asr-worker.js',
  './vendor/lamejs.min.js',
  './vendor/text-chunker.js',
  './vendor/sentence-buffer.js',
  './vendor/duration-estimator.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith('ai-voice-studio-shell-') && k !== SHELL_CACHE)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp && resp.status === 200) {
          const clone = resp.clone();
          caches.open(SHELL_CACHE).then((c) => c.put(event.request, clone)).catch(() => {});
        }
        return resp;
      })
      .catch(() => caches.match(event.request))
  );
});
