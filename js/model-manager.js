/**
 * Unified AI Model Manager (Phase 2)
 * - Fetches models externally (jsDelivr/GitHub for ArboTTS, Hugging Face for OmniVoice)
 * - Never stores weights inside the app repository
 * - Progress %, cancel, retry, resume, integrity check, storage inspection, and delete
 */

import { diskUsage, diskHasFiles, clearDisk } from '../workers/model-files.js';

export const HF_OMNIVOICE_BASE = 'https://huggingface.co/Gigsu/vocoloco-onnx/resolve/main';

export const MODEL_CATALOG = [
  {
    id: 'arbo-paradee-8m',
    engine: 'arbo',
    name: 'ArboTTS Paradee-8M (Fast)',
    badge: 'Direkomendasikan • Ringan',
    runtime: 'WASM SIMD (CPU)',
    sizeBytes: 9039345,
    sizeLabel: '~9.0 MB',
    languages: ['Indonesia', 'Inggris'],
    description:
      'Model TTS INT8 super ringan untuk Bahasa Indonesia & Inggris. Jalan cepat (<50 ms) di iPhone, Android, dan desktop tanpa perlu WebGPU.',
    license: 'Open Source (ArboTTS / Paradee-8M)',
    sourceLabel: 'jsDelivr / GitHub (ARBO-TEAM/arbotts-demo)',
    files: [
      {
        key: 'arbo_paradee_8m.onnx',
        expectedMinBytes: 8500000,
        urls: [
          'https://cdn.jsdelivr.net/gh/ARBO-TEAM/arbotts-demo@main/models/arbo_paradee_8m.onnx',
          'https://raw.githubusercontent.com/ARBO-TEAM/arbotts-demo/main/models/arbo_paradee_8m.onnx',
        ],
      },
      {
        key: 'arbo_vocab.json',
        expectedMinBytes: 500,
        urls: [
          'https://cdn.jsdelivr.net/gh/ARBO-TEAM/arbotts-demo@main/models/vocab.json',
          'https://raw.githubusercontent.com/ARBO-TEAM/arbotts-demo/main/models/vocab.json',
        ],
      },
    ],
  },
  {
    id: 'omnivoice-core',
    engine: 'omnivoice',
    name: 'OmniVoice Multilingual (Pro)',
    badge: 'WebGPU • 600+ Bahasa',
    runtime: 'WebGPU (f16) / ONNX Fallback',
    sizeBytes: 1255000000,
    sizeLabel: '~1.2 GB',
    languages: ['Indonesia', 'Inggris', 'Melayu', 'Jepang', 'Mandarin', 'Spanyol', 'Prancis', 'Hindi'],
    description:
      'Model neural diffusion multilingual dari Hugging Face (Gigsu/vocoloco-onnx). Mendukung gaya suara kustom dan zero-shot voice cloning.',
    license: 'CC BY-NC (Non-Komersial) + Boson Higgs Audio 2',
    sourceLabel: 'Hugging Face (Gigsu/vocoloco-onnx)',
    hfBase: HF_OMNIVOICE_BASE,
  },
];

// ─── IndexedDB Storage for ArboTTS ──────────────────────────────────────────

const IDB_NAME = 'AIVoiceStudio_Models_v1';
const IDB_STORE = 'files';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function idbPut(key, value) {
  const db = await openDb();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(value, key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('Gagal menulis ke IndexedDB'));
  });
}

async function idbDelete(key) {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

// ─── Active Downloads Registry (for Cancel) ─────────────────────────────────

const activeControllers = new Map();

export function cancelModelDownload(modelId) {
  const ctrl = activeControllers.get(modelId);
  if (ctrl) {
    ctrl.abort();
    activeControllers.delete(modelId);
    return true;
  }
  return false;
}

// ─── Fetch with Progress, Fallback Mirrors, & Retry ─────────────────────────

async function fetchWithMirrors(urls, { signal, onProgress, expectedMinBytes = 100 } = {}) {
  let lastErr = null;
  for (const url of urls) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const resp = await fetch(url, { signal, mode: 'cors' });
        if (!resp.ok) throw new Error(`HTTP ${resp.status} (${url})`);

        const contentLen = parseInt(resp.headers.get('Content-Length') || '0', 10);
        if (!resp.body) {
          const buf = await resp.arrayBuffer();
          if (buf.byteLength < expectedMinBytes) {
            throw new Error(`File terpotong (${buf.byteLength} bytes)`);
          }
          onProgress?.(buf.byteLength, contentLen || buf.byteLength);
          return buf;
        }

        const reader = resp.body.getReader();
        const chunks = [];
        let loaded = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          loaded += value.byteLength;
          onProgress?.(loaded, contentLen || loaded);
        }

        const out = new Uint8Array(loaded);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.byteLength;
        }

        if (out.byteLength < expectedMinBytes) {
          throw new Error(`Integritas file gagal: ukuran hanya ${out.byteLength} bytes`);
        }

        return out.buffer;
      } catch (err) {
        if (err.name === 'AbortError') throw err;
        lastErr = err;
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 900));
        }
      }
    }
  }
  throw lastErr || new Error('Gagal mengunduh model dari semua mirror');
}

// ─── Public Model Operations ────────────────────────────────────────────────

export async function getArboModelData() {
  const [onnx, vocabBytes] = await Promise.all([
    idbGet('arbo_paradee_8m.onnx'),
    idbGet('arbo_vocab.json'),
  ]);
  if (!onnx || !vocabBytes) return null;
  const vocab = JSON.parse(new TextDecoder().decode(vocabBytes));
  return { modelBuffer: onnx, vocab };
}

export async function downloadArboModel(onProgress) {
  const spec = MODEL_CATALOG.find((m) => m.id === 'arbo-paradee-8m');
  const controller = new AbortController();
  activeControllers.set(spec.id, controller);

  try {
    const totalExpected = spec.sizeBytes;
    let completedBase = 0;

    for (const file of spec.files) {
      const buf = await fetchWithMirrors(file.urls, {
        signal: controller.signal,
        expectedMinBytes: file.expectedMinBytes,
        onProgress: (loaded, total) => {
          const currentLoaded = completedBase + loaded;
          const denom = Math.max(totalExpected, completedBase + total);
          const pct = Math.min(99, Math.round((currentLoaded / denom) * 100));
          onProgress?.({
            loadedBytes: currentLoaded,
            totalBytes: denom,
            percent: pct,
            detail: `Mengunduh ${file.key}...`,
          });
        },
      });

      await idbPut(file.key, buf);
      completedBase += buf.byteLength;
    }

    onProgress?.({
      loadedBytes: completedBase,
      totalBytes: completedBase,
      percent: 100,
      detail: 'Model terverifikasi & tersimpan di browser',
    });

    return await getArboModelData();
  } finally {
    activeControllers.delete(spec.id);
  }
}

export async function inspectModels() {
  // 1. Check ArboTTS in IndexedDB
  const [arboOnnx, arboVocab] = await Promise.all([
    idbGet('arbo_paradee_8m.onnx'),
    idbGet('arbo_vocab.json'),
  ]);
  const arboInstalled = !!(arboOnnx && arboVocab && arboOnnx.byteLength > 8500000);
  const arboBytes = (arboOnnx?.byteLength || 0) + (arboVocab?.byteLength || 0);

  // 2. Check OmniVoice in OPFS + Cache API
  let omniBytes = await diskUsage().catch(() => 0);
  let omniHasDisk = await diskHasFiles().catch(() => false);
  let omniCacheBytes = 0;
  try {
    const cache = await caches.open('omnivoice-models-v1');
    const keys = await cache.keys();
    for (const req of keys) {
      const res = await cache.match(req);
      if (res) {
        const len = parseInt(res.headers.get('Content-Length') || '0', 10);
        omniCacheBytes += len;
      }
    }
  } catch { /* ignore */ }

  const totalOmniBytes = omniBytes + omniCacheBytes;
  // Consider OmniVoice installed if > 900 MB is stored on disk/cache
  const omniInstalled = totalOmniBytes > 900 * 1024 * 1024;
  const omniPartial = !omniInstalled && (omniHasDisk || totalOmniBytes > 0);

  return {
    'arbo-paradee-8m': {
      installed: arboInstalled,
      partial: false,
      cachedBytes: arboBytes,
      totalBytes: MODEL_CATALOG[0].sizeBytes,
    },
    'omnivoice-core': {
      installed: omniInstalled,
      partial: omniPartial,
      cachedBytes: totalOmniBytes,
      totalBytes: MODEL_CATALOG[1].sizeBytes,
    },
  };
}

export async function deleteModel(modelId) {
  cancelModelDownload(modelId);

  if (modelId === 'arbo-paradee-8m') {
    await Promise.all([
      idbDelete('arbo_paradee_8m.onnx'),
      idbDelete('arbo_vocab.json'),
    ]);
    return true;
  }

  if (modelId === 'omnivoice-core') {
    await clearDisk().catch(() => {});
    await caches.delete('omnivoice-models-v1').catch(() => {});
    await caches.delete('vocoloco-tokenizer-v1').catch(() => {});
    return true;
  }

  return false;
}
