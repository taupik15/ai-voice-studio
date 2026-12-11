/**
 * Unified AI Model Manager V2 (Phases 1–6, 10–13)
 *
 * Architecture:
 *   Download != Install Runtime != Load Model != Generate Audio
 *
 * Operations:
 *   - downloadModel(modelId, opts)    — Pure download-only (NO GPU/ONNX init, NO inference)
 *   - inspectModel(modelId, opts)     — Per-file chunk & manifest inspection
 *   - inspectModels(opts)             — Inspect all 4 registered components
 *   - verifyModel(modelId, opts)      — Deep read/parse/chunk integrity verification
 *   - cancelModelDownload(modelId)    — Immediate abort + queue removal
 *   - deleteModel(modelId)            — Independent per-file deletion (never touches other models)
 *   - migrateLegacyStorage(caps)      — Preserves v1 IndexedDB/OPFS/Cache models safely
 *   - classifyModelError(err)         — Structured Phase 13 error diagnosis & recovery actions
 */

import {
  HF_OMNIVOICE_BASE,
  MODEL_CATALOG,
  MODEL_STATUS,
  STATUS_META,
  IDB_MODEL_DB,
  IDB_FILE_STORE,
  IDB_META_STORE,
  getModelSpec,
  resolveComponentBackend,
} from './model-registry.js';
import { validateJsonStructure, computeSha256Hex } from '../workers/model-files.js';

export { HF_OMNIVOICE_BASE, MODEL_CATALOG, MODEL_STATUS, STATUS_META, getModelSpec, resolveComponentBackend };

const IDB_VERSION = 2;
const ARBO_PART_BYTES = 1024 * 1024; // 1 MB resumable chunks for ArboTTS ONNX

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_MODEL_DB, IDB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(IDB_FILE_STORE)) {
        db.createObjectStore(IDB_FILE_STORE);
      }
      if (!db.objectStoreNames.contains(IDB_META_STORE)) {
        db.createObjectStore(IDB_META_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('Gagal membuka IndexedDB model'));
    };
  });
  return dbPromise;
}

async function idbGet(storeName, key) {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function idbPut(storeName, key, value) {
  const db = await openDb();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(value, key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => {
      const err = tx.error || new Error('Gagal menulis ke IndexedDB');
      if (err.name === 'QuotaExceededError') err.code = 'disk-full';
      reject(err);
    };
  });
}

async function idbDelete(storeName, key) {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

async function idbKeys(storeName) {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

async function getModelMeta(modelId) {
  return (await idbGet(IDB_META_STORE, modelId)) || null;
}

async function saveModelMeta(modelId, partial) {
  const prev = (await getModelMeta(modelId)) || { modelId };
  const next = { ...prev, ...partial, modelId, updatedAt: Date.now() };
  await idbPut(IDB_META_STORE, modelId, next).catch(() => {});
  return next;
}

async function deleteModelMeta(modelId) {
  await idbDelete(IDB_META_STORE, modelId);
}

// ─── Dedicated Download-Only Worker Bridge ──────────────────────────────────

let dlWorker = null;
let dlSeq = 0;
const pendingWorkerReqs = new Map();

function ensureDownloadWorker() {
  if (dlWorker) return dlWorker;
  dlWorker = new Worker('./workers/model-download-worker.js', { type: 'module' });
  dlWorker.onmessage = (e) => {
    const msg = e.data;
    if (!msg) return;
    if (msg.type === 'progress') {
      const req = pendingWorkerReqs.get(msg.requestId);
      req?.onProgress?.(msg);
      return;
    }
    if (msg.requestId && pendingWorkerReqs.has(msg.requestId)) {
      const req = pendingWorkerReqs.get(msg.requestId);
      pendingWorkerReqs.delete(msg.requestId);
      if (msg.type === 'error') {
        const err = new Error(msg.message || 'Download worker error');
        err.code = msg.code || 'download-failed';
        err.status = msg.status || null;
        err.serverSizes = msg.serverSizes || null;
        if (err.code === 'aborted') err.name = 'AbortError';
        req.reject(err);
      } else {
        req.resolve(msg);
      }
    }
  };
  dlWorker.onerror = (err) => {
    const wrapped = Object.assign(
      new Error(`Download worker berhenti tak terduga: ${err?.message || 'Worker error'}`),
      { code: 'worker-crashed' }
    );
    for (const [id, req] of pendingWorkerReqs.entries()) {
      pendingWorkerReqs.delete(id);
      req.reject(wrapped);
    }
    try { dlWorker?.terminate(); } catch { /* ignore */ }
    dlWorker = null;
  };
  return dlWorker;
}

function callDownloadWorker(payload, { onProgress = null } = {}) {
  const worker = ensureDownloadWorker();
  const requestId = ++dlSeq;
  return new Promise((resolve, reject) => {
    pendingWorkerReqs.set(requestId, { resolve, reject, onProgress, modelId: payload.modelId });
    worker.postMessage({ ...payload, requestId });
  });
}

// ─── Phase 13: Error Classification & Recovery Guidance ─────────────────────

export function classifyModelError(err) {
  const msg = String(err?.message || err || 'Terjadi kesalahan tidak dikenal');
  const code = err?.code || '';
  const status = err?.status || (msg.match(/HTTP\s+(\d{3})/) ? parseInt(msg.match(/HTTP\s+(\d{3})/)[1], 10) : null);

  if (err?.name === 'AbortError' || code === 'aborted') {
    return {
      code: 'aborted',
      title: 'Unduhan Dibatalkan',
      message: 'Proses unduhan dihentikan. Bagian yang sudah tersimpan tetap aman.',
      recovery: 'Klik "Lanjutkan" kapan saja untuk meneruskan unduhan dari posisi terakhir.',
    };
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      code: 'offline',
      title: 'Koneksi Terputus (Offline)',
      message: 'Perangkat sedang offline sehingga file dari internet tidak dapat diunduh.',
      recovery: 'Sambungkan kembali internet lalu klik "Lanjutkan", atau gunakan model yang sudah berstatus Siap Digunakan.',
    };
  }
  if (code === 'disk-full' || err?.name === 'QuotaExceededError' || /quota|space|disk-full|penuh/i.test(msg)) {
    return {
      code: 'disk-full',
      title: 'Penyimpanan Browser Penuh',
      message: 'Ruang penyimpanan browser tidak mencukupi untuk menulis sisa file model.',
      recovery: 'Hapus model besar yang tidak dipakai (misal Whisper atau Encoder) atau kosongkan ruang perangkat, lalu coba lagi.',
    };
  }
  if (status === 403) {
    return {
      code: 'http-403',
      title: 'Akses Ditolak (HTTP 403)',
      message: 'Sumber model menolak permintaan (HTTP 403).',
      recovery: 'Periksa koneksi/VPN atau coba ulangi beberapa saat lagi.',
    };
  }
  if (status === 404) {
    return {
      code: 'http-404',
      title: 'File Model Tidak Ditemukan (HTTP 404)',
      message: 'Salah satu file model tidak ditemukan di server sumber (HTTP 404).',
      recovery: 'Coba lagi nanti atau periksa apakah sumber Hugging Face/CDN sedang diperbarui.',
    };
  }
  if (status === 429) {
    return {
      code: 'http-429',
      title: 'Batas Permintaan Tercapai (HTTP 429)',
      message: 'Server Hugging Face/CDN sedang membatasi permintaan sementara (HTTP 429).',
      recovery: 'Tunggu 30–60 detik lalu klik "Lanjutkan". Bagian yang sudah terunduh tidak hilang.',
    };
  }
  if (status && status >= 500) {
    return {
      code: 'http-5xx',
      title: `Gangguan Server Sumber (HTTP ${status})`,
      message: `Server model mengalami gangguan sementara (HTTP ${status}).`,
      recovery: 'Coba klik "Lanjutkan" beberapa saat lagi.',
    };
  }
  if (/timed out|timeout/i.test(msg)) {
    return {
      code: 'timeout',
      title: 'Koneksi ke Server Lambat / Timeout',
      message: 'Respon dari Hugging Face/CDN terlalu lama.',
      recovery: 'Gunakan koneksi Wi-Fi stabil lalu klik "Lanjutkan" untuk melanjutkan dari chunk terakhir.',
    };
  }
  if (code === 'models-gone' || err?.name === 'NotFoundError') {
    return {
      code: 'models-gone',
      title: 'File Model Hilang / Terhapus oleh Browser',
      message: 'Sebagian atau seluruh file model di penyimpanan browser sudah dibersihkan oleh sistem/iOS.',
      recovery: 'Klik "Verifikasi" atau "Unduh Ulang" di Model Manager untuk memulihkan file yang hilang.',
    };
  }
  if (code === 'gpu-lost' || /device lost|GPU stopped/i.test(msg)) {
    return {
      code: 'gpu-lost',
      title: 'Perangkat GPU Terputus (WebGPU Device Lost)',
      message: 'Sistem mengambil kembali memori GPU (umum terjadi di HP saat memori penuh).',
      recovery: 'Klik "Unload RAM", tutup tab lain, lalu muat ulang model. File di storage tidak terhapus.',
    };
  }
  if (code === 'no-engine' || code === 'no-webgpu' || code === 'encoder-unavailable' || /shader-f16/i.test(msg)) {
    return {
      code: 'incompatible',
      title: 'Fitur WebGPU shader-f16 Tidak Didukung',
      message: msg,
      recovery: 'Gunakan ArboTTS Fast (9 MB) dan Acoustic Fast Cloning yang berjalan lancar di semua perangkat.',
    };
  }
  if (code === 'worker-crashed') {
    return {
      code: 'worker-crashed',
      title: 'Worker Terhenti',
      message: msg,
      recovery: 'Muat ulang halaman atau coba ulangi proses; unduhan parsial akan dilanjutkan otomatis.',
    };
  }
  if (code === 'verify-failed' || /integritas|rusak|corrupt|short read|terpotong/i.test(msg)) {
    return {
      code: 'verify-failed',
      title: 'Verifikasi Integritas Gagal',
      message: msg,
      recovery: 'Klik "Unduh Ulang" atau "Lanjutkan" untuk memperbaiki chunk/file yang rusak.',
    };
  }
  if (code === 'storage-unavailable' || /IndexedDB|Cache API|OPFS/i.test(msg)) {
    return {
      code: 'storage-error',
      title: 'Penyimpanan Browser Tidak Tersedia',
      message: msg,
      recovery: 'Pastikan browser tidak dalam mode Private/Incognito yang memblokir penyimpanan permanen.',
    };
  }
  if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) {
    return {
      code: 'network-error',
      title: 'Koneksi Jaringan Bermasalah',
      message: 'Gagal terhubung ke server model (CDN / Hugging Face).',
      recovery: 'Periksa koneksi internet Anda lalu klik "Lanjutkan".',
    };
  }

  return {
    code: code || 'unknown',
    title: 'Proses Gagal',
    message: msg,
    recovery: 'Coba ulangi kembali atau periksa Diagnostik Perangkat di menu Models & Settings.',
  };
}

// ─── Active Downloads & Controlled Download Queue (Phase 2 & 11) ────────────

const activeArboControllers = new Map();
const activeDownloads = new Map();
const lastReports = new Map();
const downloadQueue = [];
let isQueueProcessing = false;
const stateListeners = new Set();

export function onModelStateChange(fn) {
  stateListeners.add(fn);
  return () => stateListeners.delete(fn);
}

function notifyStateChange(modelId, patch = {}) {
  for (const fn of stateListeners) {
    try { fn(modelId, patch); } catch { /* ignore */ }
  }
}

export function getDownloadQueueState() {
  return {
    active: [...activeDownloads.entries()].map(([id, info]) => ({ modelId: id, ...info })),
    queued: downloadQueue.filter((q) => !q.cancelled).map((q) => q.modelId),
  };
}

export function isModelDownloading(modelId) {
  return activeDownloads.has(modelId) || downloadQueue.some((q) => !q.cancelled && q.modelId === modelId);
}

/**
 * Terminates the idle model-download-worker on low-memory phones before heavy WebGPU TTS
 * runs so zero unnecessary background workers consume WebKit memory. Transparently
 * respawned on demand whenever Models & Settings or downloads are used.
 */
export function releaseIdleDownloadWorker() {
  if (!dlWorker) return false;
  if (activeDownloads.size > 0 || downloadQueue.some((q) => !q.cancelled) || pendingWorkerReqs.size > 0) {
    return false;
  }
  try { dlWorker.terminate(); } catch { /* ignore */ }
  dlWorker = null;
  return true;
}

export function cancelModelDownload(modelId) {
  let cancelled = false;

  for (const item of downloadQueue) {
    if (item.modelId === modelId && !item.cancelled) {
      item.cancelled = true;
      item.reject(Object.assign(new Error('Unduhan dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' }));
      cancelled = true;
    }
  }

  const arboCtrl = activeArboControllers.get(modelId);
  if (arboCtrl) {
    arboCtrl.abort();
    activeArboControllers.delete(modelId);
    cancelled = true;
  }

  if (dlWorker && activeDownloads.has(modelId) && modelId !== 'arbo-paradee-8m') {
    dlWorker.postMessage({ type: 'cancel', modelId });
    cancelled = true;
  }

  if (cancelled) {
    activeDownloads.delete(modelId);
    notifyStateChange(modelId, { status: MODEL_STATUS.PARTIAL });
  }
  return cancelled;
}

// ─── Phase 3: Independent ArboTTS Download with Chunked Resume & Validation ─

const arboPartKey = (fileId, idx) => `${fileId}::part::${idx}`;
const arboPartialMetaKey = (fileId) => `${fileId}::partial-meta`;

async function cleanupArboPartials(fileId) {
  const keys = await idbKeys(IDB_FILE_STORE);
  const prefix = `${fileId}::part::`;
  for (const k of keys) {
    if (typeof k === 'string' && (k.startsWith(prefix) || k === arboPartialMetaKey(fileId))) {
      await idbDelete(IDB_FILE_STORE, k);
    }
  }
}

async function inspectArboPartialBytes(fileId) {
  const pmeta = await idbGet(IDB_FILE_STORE, arboPartialMetaKey(fileId));
  if (!pmeta || !pmeta.totalBytes || !pmeta.partCount) {
    return { partialBytes: 0, totalBytes: 0, doneParts: 0, totalParts: 0 };
  }
  let doneParts = 0;
  let partialBytes = 0;
  for (let i = 0; i < pmeta.partCount; i++) {
    const chunk = await idbGet(IDB_FILE_STORE, arboPartKey(fileId, i));
    if (chunk && chunk.byteLength > 0) {
      doneParts++;
      partialBytes += chunk.byteLength;
    }
  }
  return { partialBytes, totalBytes: pmeta.totalBytes, doneParts, totalParts: pmeta.partCount };
}

async function downloadArboFileResumable(file, { signal, onProgress }) {
  const existing = await idbGet(IDB_FILE_STORE, file.id);
  if (existing && existing.byteLength >= (file.expectedMinBytes || 100)) {
    if (file.kind === 'json') {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(existing));
        if (validateJsonStructure(parsed, file.jsonType).ok) {
          onProgress?.(existing.byteLength, existing.byteLength);
          return existing;
        }
      } catch { /* re-download */ }
    } else {
      onProgress?.(existing.byteLength, existing.byteLength);
      return existing;
    }
  }

  let lastErr = null;
  for (const url of file.urls) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (signal?.aborted) {
        throw Object.assign(new Error('Unduhan dibatalkan.'), { name: 'AbortError', code: 'aborted' });
      }
      try {
        if (file.kind === 'onnx') {
          let totalSize = 0;
          const headResp = await fetch(url, { method: 'HEAD', signal, mode: 'cors' }).catch(() => null);
          if (headResp?.ok) {
            totalSize = parseInt(headResp.headers.get('Content-Length') || '0', 10);
          }

          if (totalSize >= file.expectedMinBytes) {
            const numParts = Math.ceil(totalSize / ARBO_PART_BYTES);
            const pmeta = await idbGet(IDB_FILE_STORE, arboPartialMetaKey(file.id));
            if (!pmeta || pmeta.totalBytes !== totalSize || pmeta.partCount !== numParts) {
              await cleanupArboPartials(file.id);
              await idbPut(IDB_FILE_STORE, arboPartialMetaKey(file.id), { totalBytes: totalSize, partCount: numParts });
            }

            let loadedBase = 0;
            const existingParts = new Array(numParts).fill(null);
            for (let i = 0; i < numParts; i++) {
              const part = await idbGet(IDB_FILE_STORE, arboPartKey(file.id, i));
              const expectedPartLen = Math.min(ARBO_PART_BYTES, totalSize - i * ARBO_PART_BYTES);
              if (part && part.byteLength === expectedPartLen) {
                existingParts[i] = part;
                loadedBase += part.byteLength;
              }
            }
            onProgress?.(loadedBase, totalSize);

            let rangeSupported = true;
            for (let i = 0; i < numParts; i++) {
              if (existingParts[i]) continue;
              const start = i * ARBO_PART_BYTES;
              const expectedLen = Math.min(ARBO_PART_BYTES, totalSize - start);
              const end = start + expectedLen - 1;
              const resp = await fetch(url, {
                signal,
                mode: 'cors',
                headers: { Range: `bytes=${start}-${end}` },
              });
              if (resp.status === 200) {
                rangeSupported = false;
                const fullBuf = await streamFullResponse(resp, totalSize, signal, (got, tot) => onProgress?.(got, tot));
                if (fullBuf.byteLength < file.expectedMinBytes) {
                  throw new Error(`File terpotong (${fullBuf.byteLength} bytes)`);
                }
                await idbPut(IDB_FILE_STORE, file.id, fullBuf);
                await cleanupArboPartials(file.id);
                return fullBuf;
              }
              if (resp.status !== 206) {
                const err = new Error(`HTTP ${resp.status} (${url})`);
                err.status = resp.status;
                throw err;
              }
              const partBuf = await streamFullResponse(resp, expectedLen, signal, (got) => {
                onProgress?.(loadedBase + got, totalSize);
              });
              if (partBuf.byteLength !== expectedLen) {
                throw new Error(`Chunk ${i + 1}/${numParts} terpotong (${partBuf.byteLength}/${expectedLen})`);
              }
              await idbPut(IDB_FILE_STORE, arboPartKey(file.id, i), partBuf);
              existingParts[i] = partBuf;
              loadedBase += partBuf.byteLength;
              onProgress?.(loadedBase, totalSize);
            }

            if (rangeSupported) {
              const out = new Uint8Array(totalSize);
              let off = 0;
              for (let i = 0; i < numParts; i++) {
                const u8 = new Uint8Array(existingParts[i]);
                out.set(u8, off);
                off += u8.byteLength;
              }
              await idbPut(IDB_FILE_STORE, file.id, out.buffer);
              await cleanupArboPartials(file.id);
              return out.buffer;
            }
          }
        }

        const resp = await fetch(url, { signal, mode: 'cors' });
        if (!resp.ok) {
          const err = new Error(`HTTP ${resp.status} (${url})`);
          err.status = resp.status;
          throw err;
        }
        const contentLen = parseInt(resp.headers.get('Content-Length') || '0', 10);
        const buf = await streamFullResponse(resp, contentLen, signal, (got, tot) => onProgress?.(got, tot));
        if (buf.byteLength < (file.expectedMinBytes || 100)) {
          throw new Error(`Integritas file gagal: ukuran hanya ${buf.byteLength} bytes`);
        }
        if (file.kind === 'json') {
          const parsed = JSON.parse(new TextDecoder().decode(buf));
          const check = validateJsonStructure(parsed, file.jsonType);
          if (!check.ok) throw new Error(check.reason);
        }
        await idbPut(IDB_FILE_STORE, file.id, buf);
        return buf;
      } catch (err) {
        if (err.name === 'AbortError' || err.code === 'aborted' || err.code === 'disk-full') throw err;
        lastErr = err;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 900));
      }
    }
  }
  throw lastErr || new Error(`Gagal mengunduh ${file.name} dari semua mirror`);
}

async function streamFullResponse(resp, knownTotal, signal, onProgress) {
  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    onProgress?.(ab.byteLength, knownTotal || ab.byteLength);
    return ab;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let loaded = 0;
  while (true) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => {});
      throw Object.assign(new Error('Unduhan dibatalkan.'), { name: 'AbortError', code: 'aborted' });
    }
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress?.(loaded, knownTotal || loaded);
  }
  const out = new Uint8Array(loaded);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out.buffer;
}

export async function getArboModelData() {
  const [onnx, vocabBytes] = await Promise.all([
    idbGet(IDB_FILE_STORE, 'arbo_paradee_8m.onnx'),
    idbGet(IDB_FILE_STORE, 'arbo_vocab.json'),
  ]);
  if (!onnx || !vocabBytes) return null;
  if (onnx.byteLength < 8500000) return null;
  try {
    const vocab = JSON.parse(new TextDecoder().decode(vocabBytes));
    if (!validateJsonStructure(vocab, 'arbo-vocab').ok) return null;
    return { modelBuffer: onnx, vocab };
  } catch {
    return null;
  }
}

const ARBO_ORT_RUNTIME_CACHE = 'ai-voice-studio-runtime-v1';
const ARBO_ORT_CDNS = [
  'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/',
  'https://unpkg.com/onnxruntime-web@1.20.1/dist/',
];
const ARBO_ORT_FILES = [
  'ort.wasm.min.mjs',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
];

/**
 * Pre-warms onnxruntime-web@1.20.1 WASM runtime assets in Cache Storage (`ai-voice-studio-runtime-v1`)
 * right when ArboTTS is downloaded or verified while online, so ArboTTS works 100% offline even on first run (BUG-09).
 */
export async function warmArboOrtRuntimeCache(signal = null) {
  if (typeof caches === 'undefined' || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return false;
  }
  try {
    const cache = await caches.open(ARBO_ORT_RUNTIME_CACHE);
    for (const base of ARBO_ORT_CDNS) {
      let allOk = true;
      for (const fname of ARBO_ORT_FILES) {
        if (signal?.aborted) return false;
        const url = `${base}${fname}`;
        const hit = await cache.match(url);
        if (hit) continue;
        try {
          const resp = await fetch(url, { mode: 'cors', signal });
          if (resp && resp.status === 200) {
            await cache.put(url, resp.clone());
          } else {
            allOk = false;
            break;
          }
        } catch (err) {
          if (err?.name === 'AbortError') return false;
          allOk = false;
          break;
        }
      }
      if (allOk) return true;
    }
  } catch { /* non-fatal */ }
  return false;
}

async function runArboDownloadOnly(onProgress) {
  const spec = getModelSpec('arbo-paradee-8m');
  const controller = new AbortController();
  activeArboControllers.set(spec.id, controller);

  try {
    const totalExpected = spec.estimatedBytes;
    const fileSizes = {};
    let completedBase = 0;

    for (const file of spec.files) {
      const buf = await downloadArboFileResumable(file, {
        signal: controller.signal,
        onProgress: (loaded, total) => {
          const currentLoaded = completedBase + loaded;
          const denom = Math.max(totalExpected, completedBase + total);
          const pct = Math.min(99, Math.round((currentLoaded / denom) * 100));
          const payload = {
            modelId: spec.id,
            stage: 'downloading',
            loadedBytes: currentLoaded,
            totalBytes: denom,
            percent: pct,
            detail: `Mengunduh ${file.name}...`,
          };
          activeDownloads.set(spec.id, payload);
          onProgress?.(payload);
        },
      });
      fileSizes[file.id] = buf.byteLength;
      completedBase += buf.byteLength;
    }

    onProgress?.({
      modelId: spec.id,
      stage: 'verifying',
      loadedBytes: completedBase,
      totalBytes: completedBase,
      percent: 99,
      detail: 'Memverifikasi ONNX & vocabulary ArboTTS...',
    });

    const verified = await verifyArboLocal();
    if (!verified.verified) {
      throw Object.assign(new Error(verified.reason || 'Verifikasi ArboTTS gagal'), { code: 'verify-failed' });
    }

    // BUG-09: Pre-warm ORT WASM runtime into PWA cache so ArboTTS works 100% offline on first run!
    onProgress?.({
      modelId: spec.id,
      stage: 'verifying',
      loadedBytes: completedBase,
      totalBytes: completedBase,
      percent: 99,
      detail: 'Menyimpan runtime WebAssembly untuk mode offline...',
    });
    await warmArboOrtRuntimeCache(controller.signal).catch(() => {});

    await saveModelMeta(spec.id, {
      packageKey: 'idb',
      modelVersion: spec.version,
      serverSizes: fileSizes,
      verifiedAt: Date.now(),
      lastError: null,
    });

    onProgress?.({
      modelId: spec.id,
      stage: 'done',
      loadedBytes: completedBase,
      totalBytes: completedBase,
      percent: 100,
      detail: 'ArboTTS terverifikasi & siap digunakan',
    });

    return verified;
  } finally {
    activeArboControllers.delete(spec.id);
  }
}

export async function downloadArboModel(onProgress) {
  await downloadModel('arbo-paradee-8m', { onProgress });
  return await getArboModelData();
}

async function inspectArboLocal({ deepVerify = false } = {}) {
  const spec = getModelSpec('arbo-paradee-8m');
  const meta = await getModelMeta(spec.id);
  const fileReports = [];
  let totalExpected = 0;
  let totalVerified = 0;
  let completeFiles = 0;
  let anyStored = false;
  let anyCorrupted = false;
  let firstReason = null;

  for (const f of spec.files) {
    const buf = await idbGet(IDB_FILE_STORE, f.id);
    const exp = meta?.serverSizes?.[f.id] || meta?.fileSizes?.[f.id] || f.expectedBytes || f.expectedMinBytes;
    totalExpected += exp;

    if (buf && buf.byteLength >= (f.expectedMinBytes || 100)) {
      let ok = true;
      let reason = null;
      let sha256 = null;
      if (deepVerify) {
        if (f.kind === 'json') {
          try {
            const parsed = JSON.parse(new TextDecoder().decode(buf));
            const check = validateJsonStructure(parsed, f.jsonType);
            if (!check.ok) {
              ok = false;
              reason = check.reason;
            }
          } catch {
            ok = false;
            reason = 'File vocab.json rusak / tidak bisa diparse';
          }
        } else if (f.kind === 'onnx') {
          const view = new Uint8Array(buf, 0, Math.min(32, buf.byteLength));
          if (view.every((b) => b === 0)) {
            ok = false;
            reason = 'Header file ONNX kosong / rusak';
          }
        }
        if (ok) {
          sha256 = await computeSha256Hex(buf);
          if (f.sha256 && sha256 && sha256.toLowerCase() !== f.sha256.toLowerCase()) {
            ok = false;
            reason = 'Checksum SHA-256 file tidak cocok';
          }
        }
      }

      if (ok) {
        completeFiles++;
        totalVerified += buf.byteLength;
        anyStored = true;
      } else {
        anyCorrupted = true;
        anyStored = true;
        if (!firstReason) firstReason = reason;
      }

      fileReports.push({
        id: f.id,
        name: f.name,
        storage: 'indexeddb',
        expectedBytes: buf.byteLength,
        actualBytes: buf.byteLength,
        verifiedBytes: ok ? buf.byteLength : 0,
        totalParts: 1,
        doneParts: ok ? 1 : 0,
        missingParts: ok ? 0 : 1,
        complete: ok,
        verified: ok,
        corrupted: !ok,
        sha256,
        reason,
      });
    } else if (f.kind === 'onnx') {
      const partInfo = await inspectArboPartialBytes(f.id);
      const hasPart = partInfo.partialBytes > 0;
      if (hasPart) anyStored = true;
      totalVerified += partInfo.partialBytes;
      const totParts = partInfo.totalParts || Math.ceil(exp / ARBO_PART_BYTES);
      fileReports.push({
        id: f.id,
        name: f.name,
        storage: hasPart ? 'indexeddb' : 'none',
        expectedBytes: partInfo.totalBytes || exp,
        actualBytes: partInfo.partialBytes,
        verifiedBytes: partInfo.partialBytes,
        totalParts: totParts,
        doneParts: partInfo.doneParts,
        missingParts: totParts - partInfo.doneParts,
        complete: false,
        verified: false,
        corrupted: !!(buf && buf.byteLength > 0 && buf.byteLength < f.expectedMinBytes),
        reason: hasPart ? `Unduhan parsial (${partInfo.doneParts}/${totParts} bagian)` : null,
      });
    } else {
      fileReports.push({
        id: f.id,
        name: f.name,
        storage: 'none',
        expectedBytes: exp,
        actualBytes: 0,
        verifiedBytes: 0,
        totalParts: 1,
        doneParts: 0,
        missingParts: 1,
        complete: false,
        verified: false,
        corrupted: false,
        reason: null,
      });
    }
  }

  const allComplete = completeFiles === spec.files.length;
  return {
    modelId: spec.id,
    packageKey: 'idb',
    allComplete,
    verified: deepVerify ? allComplete && !anyCorrupted : allComplete && !!meta?.verifiedAt,
    anyStored,
    anyCorrupted,
    expectedBytes: totalExpected,
    verifiedBytes: totalVerified,
    fileCount: spec.files.length,
    completeFiles,
    storages: anyStored ? ['indexeddb'] : [],
    files: fileReports,
    reason: firstReason,
  };
}

async function verifyArboLocal() {
  return inspectArboLocal({ deepVerify: true });
}

// ─── Unified Public Model Operations (Phase 2) ──────────────────────────────

export function downloadModel(modelId, { capabilities = null, onProgress = null } = {}) {
  const spec = getModelSpec(modelId);
  if (!spec) return Promise.reject(new Error(`Model tidak dikenal: ${modelId}`));

  const compat = resolveComponentBackend(modelId, capabilities);
  if (!compat.compatible) {
    return Promise.reject(Object.assign(new Error(compat.reason || 'Perangkat tidak kompatibel'), { code: 'incompatible' }));
  }

  if (isModelDownloading(modelId)) {
    return Promise.reject(new Error(`${spec.shortName} sudah sedang dalam proses/antrean unduhan.`));
  }

  return new Promise((resolve, reject) => {
    downloadQueue.push({
      modelId,
      capabilities,
      packageKey: compat.packageKey,
      onProgress,
      resolve,
      reject,
      cancelled: false,
    });
    notifyStateChange(modelId, { queued: true });
    processDownloadQueue();
  });
}

async function processDownloadQueue() {
  if (isQueueProcessing) return;
  isQueueProcessing = true;

  try {
    while (downloadQueue.length > 0) {
      const task = downloadQueue.shift();
      if (!task || task.cancelled) continue;

      const { modelId, capabilities, packageKey, onProgress, resolve, reject } = task;
      const spec = getModelSpec(modelId);

      await saveModelMeta(modelId, { lastError: null });
      const prevRep = lastReports.get(modelId);
      const initLoaded = prevRep?.verifiedBytes || 0;
      const initTotal = prevRep?.expectedBytes || spec.estimatedBytes;
      const initPct = initTotal > 0 ? Math.min(99, Math.floor((initLoaded / initTotal) * 100)) : 0;
      activeDownloads.set(modelId, {
        stage: 'preparing',
        percent: initPct,
        loadedBytes: initLoaded,
        totalBytes: initTotal,
        detail: initLoaded > 0 ? 'Melanjutkan unduhan dari posisi tersimpan...' : 'Menyiapkan unduhan...',
      });
      notifyStateChange(modelId, { status: MODEL_STATUS.DOWNLOADING });

      try {
        if (modelId === 'arbo-paradee-8m') {
          const report = await runArboDownloadOnly((p) => {
            activeDownloads.set(modelId, p);
            onProgress?.(p);
          });
          activeDownloads.delete(modelId);
          notifyStateChange(modelId, { status: MODEL_STATUS.READY });
          resolve(report);
        } else {
          const storedMeta = await getModelMeta(modelId);
          const res = await callDownloadWorker(
            {
              type: 'download-component',
              modelId,
              packageKey,
              lowMemory: !!capabilities?.lowMemory,
              storedMeta,
            },
            {
              onProgress: (p) => {
                activeDownloads.set(modelId, p);
                onProgress?.(p);
              },
            }
          );

          await saveModelMeta(modelId, {
            packageKey: res.packageKey,
            modelVersion: spec.version,
            onnxShards: res.onnxShards || [],
            serverSizes: res.serverSizes || {},
            verifiedAt: Date.now(),
            lastError: null,
          });
          if (res.report) lastReports.set(modelId, res.report);

          activeDownloads.delete(modelId);
          notifyStateChange(modelId, { status: MODEL_STATUS.READY });
          resolve(res.report);
        }
      } catch (err) {
        activeDownloads.delete(modelId);
        const classified = classifyModelError(err);
        const metaPatch = {};
        if (err?.serverSizes && Object.keys(err.serverSizes).length > 0) {
          const prevMeta = (await getModelMeta(modelId)) || {};
          metaPatch.serverSizes = { ...(prevMeta.serverSizes || {}), ...err.serverSizes };
        }
        if (classified.code !== 'aborted') {
          metaPatch.lastError = classified;
        }
        if (Object.keys(metaPatch).length > 0) {
          await saveModelMeta(modelId, metaPatch);
        }
        notifyStateChange(modelId, {
          status: classified.code === 'aborted' ? MODEL_STATUS.PARTIAL : MODEL_STATUS.FAILED,
          error: classified,
        });
        reject(err);
      }
    }
  } finally {
    isQueueProcessing = false;
  }
}

export async function inspectModel(modelId, { capabilities = null, runtimeState = null } = {}) {
  const spec = getModelSpec(modelId);
  if (!spec) return null;

  const compat = resolveComponentBackend(modelId, capabilities);
  const meta = await getModelMeta(modelId);
  const activeDl = activeDownloads.get(modelId);
  const isQueued = downloadQueue.some((q) => !q.cancelled && q.modelId === modelId);

  let report;
  if (modelId === 'arbo-paradee-8m') {
    report = await inspectArboLocal({ deepVerify: false });
  } else if (activeDl) {
    // While OPFS SyncAccessHandle is exclusively locked for downloading on WebKit/Safari,
    // use the last cached snapshot + live byte counter instead of opening locked OPFS files.
    const prev = lastReports.get(modelId);
    report = prev
      ? {
          ...prev,
          verifiedBytes: Math.max(prev.verifiedBytes || 0, activeDl.loadedBytes || 0),
          expectedBytes: activeDl.totalBytes || prev.expectedBytes || spec.estimatedBytes,
        }
      : {
          modelId,
          packageKey: compat.packageKey,
          allComplete: false,
          verified: false,
          anyStored: (activeDl.loadedBytes || 0) > 0,
          anyCorrupted: false,
          expectedBytes: activeDl.totalBytes || spec.estimatedBytes,
          verifiedBytes: activeDl.loadedBytes || 0,
          fileCount: 0,
          completeFiles: 0,
          storages: [],
          files: [],
          reason: null,
        };
  } else {
    try {
      const res = await callDownloadWorker({
        type: 'inspect-component',
        modelId,
        packageKey: compat.packageKey,
        storedMeta: meta,
      });
      report = res.report;
      if (report) lastReports.set(modelId, report);
    } catch {
      report = {
        modelId,
        packageKey: compat.packageKey,
        allComplete: false,
        verified: false,
        anyStored: false,
        anyCorrupted: false,
        expectedBytes: spec.estimatedBytes,
        verifiedBytes: 0,
        fileCount: 0,
        completeFiles: 0,
        storages: [],
        files: [],
        reason: null,
      };
    }
  }

  let status = MODEL_STATUS.NOT_DOWNLOADED;
  if (!compat.compatible) {
    status = MODEL_STATUS.INCOMPATIBLE;
  } else if (activeDl?.stage === 'verifying') {
    status = MODEL_STATUS.VERIFYING;
  } else if (activeDl || isQueued) {
    status = MODEL_STATUS.DOWNLOADING;
  } else if (runtimeState === 'loading') {
    status = MODEL_STATUS.LOADING;
  } else if (runtimeState === 'active') {
    status = MODEL_STATUS.ACTIVE;
  } else if (report.allComplete && !report.anyCorrupted) {
    status = meta?.verifiedAt || report.verified ? MODEL_STATUS.READY : MODEL_STATUS.STORED;
  } else if (report.anyCorrupted) {
    status = MODEL_STATUS.INCOMPLETE;
  } else if (report.anyStored) {
    // If previously verified and files vanished -> INCOMPLETE; otherwise interrupted partial download -> PARTIAL
    status = meta?.verifiedAt ? MODEL_STATUS.INCOMPLETE : MODEL_STATUS.PARTIAL;
  } else if (meta?.lastError && meta.lastError.code !== 'aborted') {
    status = MODEL_STATUS.FAILED;
  }

  const totalBytes = report.expectedBytes > 0 ? report.expectedBytes : spec.estimatedBytes;

  return {
    id: modelId,
    status,
    statusMeta: STATUS_META[status],
    compatible: compat.compatible,
    compatReason: compat.reason,
    backend: compat.backend,
    backendLabel: compat.backendLabel,
    packageKey: compat.packageKey,
    installed:
      status === MODEL_STATUS.READY ||
      status === MODEL_STATUS.ACTIVE ||
      status === MODEL_STATUS.LOADING ||
      status === MODEL_STATUS.STORED,
    verified: status === MODEL_STATUS.READY || status === MODEL_STATUS.ACTIVE || status === MODEL_STATUS.LOADING,
    partial: status === MODEL_STATUS.PARTIAL || status === MODEL_STATUS.INCOMPLETE,
    downloading: status === MODEL_STATUS.DOWNLOADING,
    queued: isQueued,
    downloadProgress: activeDl || null,
    cachedBytes: report.verifiedBytes || 0,
    totalBytes,
    storages: report.storages || [],
    files: report.files || [],
    fileCount: report.fileCount || 0,
    completeFiles: report.completeFiles || 0,
    installedVersion: meta?.modelVersion || (report.allComplete ? spec.version : null),
    catalogVersion: spec.version,
    updateAvailable: !!(report.allComplete && meta?.modelVersion && meta.modelVersion !== spec.version),
    verifiedAt: meta?.verifiedAt || null,
    lastError: meta?.lastError || (report.reason ? { message: report.reason } : null),
  };
}

export async function inspectModels({ capabilities = null, runtimeStates = {} } = {}) {
  const results = await Promise.all(
    MODEL_CATALOG.map((m) =>
      inspectModel(m.id, {
        capabilities,
        runtimeState: runtimeStates[m.id] || null,
      })
    )
  );
  const map = {};
  for (const r of results) {
    if (r) map[r.id] = r;
  }
  return map;
}

export async function verifyModel(modelId, { capabilities = null } = {}) {
  const spec = getModelSpec(modelId);
  if (!spec) throw new Error(`Model tidak dikenal: ${modelId}`);

  const compat = resolveComponentBackend(modelId, capabilities);
  const storedMeta = await getModelMeta(modelId);

  notifyStateChange(modelId, { status: MODEL_STATUS.VERIFYING });

  let report;
  if (modelId === 'arbo-paradee-8m') {
    report = await verifyArboLocal();
    if (report.verified) warmArboOrtRuntimeCache().catch(() => {});
  } else {
    const res = await callDownloadWorker({
      type: 'verify-component',
      modelId,
      packageKey: compat.packageKey,
      storedMeta,
    });
    report = res.report;
  }

  if (report) lastReports.set(modelId, report);
  if (report.verified) {
    const serverSizes = { ...(storedMeta?.serverSizes || {}) };
    for (const f of report.files || []) {
      if (f.actualBytes > 0) serverSizes[f.id] = f.actualBytes;
    }
    await saveModelMeta(modelId, {
      packageKey: report.packageKey,
      modelVersion: spec.version,
      onnxShards: report.onnxShards || storedMeta?.onnxShards || [],
      serverSizes,
      verifiedAt: Date.now(),
      lastError: null,
    });
  } else {
    await saveModelMeta(modelId, {
      verifiedAt: null,
      lastError: report.reason ? { code: 'verify-failed', message: report.reason } : null,
    });
  }

  const nextState = await inspectModel(modelId, { capabilities });
  notifyStateChange(modelId, { status: nextState.status });
  return { report, state: nextState };
}

export async function deleteModel(modelId) {
  cancelModelDownload(modelId);

  if (modelId === 'arbo-paradee-8m') {
    await Promise.all([
      idbDelete(IDB_FILE_STORE, 'arbo_paradee_8m.onnx'),
      idbDelete(IDB_FILE_STORE, 'arbo_vocab.json'),
      cleanupArboPartials('arbo_paradee_8m.onnx'),
      deleteModelMeta(modelId),
    ]);
    notifyStateChange(modelId, { status: MODEL_STATUS.NOT_DOWNLOADED });
    return true;
  }

  const storedMeta = await getModelMeta(modelId);
  await callDownloadWorker({
    type: 'delete-component',
    modelId,
    storedMeta,
  });
  lastReports.delete(modelId);
  await deleteModelMeta(modelId);
  notifyStateChange(modelId, { status: MODEL_STATUS.NOT_DOWNLOADED });
  return true;
}

export async function migrateLegacyStorage(capabilities) {
  const migrationKey = 'migration_v2_1_done';
  const already = await idbGet(IDB_META_STORE, migrationKey);
  if (already?.version === 21) return false;

  try {
    const arboRep = await verifyArboLocal();
    if (arboRep.verified) {
      const serverSizes = {};
      for (const f of arboRep.files) serverSizes[f.id] = f.verifiedBytes;
      await saveModelMeta('arbo-paradee-8m', {
        packageKey: 'idb',
        serverSizes,
        verifiedAt: Date.now(),
        lastError: null,
        migratedAt: Date.now(),
      });
    }

    // Re-verify OPFS/Cache models cleanly without legacy manifest-derived fileSizes constraints
    // so valid padded files (e.g. decoder-f32.bin 89,344,256 bytes) recover immediately!
    for (const id of ['omnivoice-core', 'higgs-audio-encoder', 'whisper-large-v3-turbo']) {
      const compat = resolveComponentBackend(id, capabilities);
      const prevMeta = await getModelMeta(id);
      const cleanMeta = prevMeta ? { ...prevMeta, fileSizes: undefined, serverSizes: {}, lastError: null } : null;
      const res = await callDownloadWorker({
        type: 'verify-component',
        modelId: id,
        packageKey: compat.packageKey,
        storedMeta: cleanMeta,
      }).catch(() => null);

      if (res?.report?.anyStored) {
        const serverSizes = {};
        for (const f of res.report.files || []) {
          if (f.complete && f.actualBytes > 0) serverSizes[f.id] = f.actualBytes;
        }
        lastReports.set(id, res.report);
        await saveModelMeta(id, {
          packageKey: compat.packageKey,
          onnxShards: res.report.onnxShards || prevMeta?.onnxShards || [],
          fileSizes: undefined,
          serverSizes,
          verifiedAt: res.report.verified ? Date.now() : null,
          lastError: null,
          migratedAt: Date.now(),
        });
      } else if (prevMeta) {
        await saveModelMeta(id, {
          fileSizes: undefined,
          serverSizes: {},
          lastError: null,
        });
      }
    }

    await idbPut(IDB_META_STORE, migrationKey, { version: 21, migratedAt: Date.now() });
    return true;
  } catch (err) {
    console.warn('[model-manager] migration warning:', err);
    return false;
  }
}
