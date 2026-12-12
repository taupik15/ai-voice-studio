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
import { validateJsonStructure, evaluateSha256Integrity, MAX_SHA256_BYTES } from '../workers/model-files.js';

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
    let settled = false;
    const fail = (fallbackMsg) => {
      if (settled) return;
      settled = true;
      const err = tx.error || Object.assign(new Error(fallbackMsg), { name: 'QuotaExceededError' });
      if (err.name === 'QuotaExceededError') err.code = 'disk-full';
      reject(err);
    };
    tx.objectStore(storeName).put(value, key);
    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      resolve(true);
    };
    tx.onerror = () => fail('Gagal menulis ke IndexedDB');
    tx.onabort = () => fail('Transaksi IndexedDB dibatalkan (kuota penyimpanan penuh)');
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
        err.fileIntegrity = msg.fileIntegrity || null;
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
const activeUpdates = new Map(); // modelId -> { stage, percent, detail, targetVersion, installedVersion }
const updateNotices = new Map(); // modelId -> { state: 'updated'|'failed'|'cancelled', message, recovery?, ts }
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
  const active = [
    ...[...activeDownloads.entries()].map(([id, info]) => ({ modelId: id, ...info })),
    ...[...activeUpdates.entries()].map(([id, info]) => ({ modelId: id, ...info })),
  ];
  return {
    active,
    queued: downloadQueue.filter((q) => !q.cancelled).map((q) => q.modelId),
  };
}

export function isModelDownloading(modelId) {
  return (
    activeDownloads.has(modelId) ||
    activeUpdates.has(modelId) ||
    downloadQueue.some((q) => !q.cancelled && q.modelId === modelId)
  );
}

export function isModelUpdating(modelId) {
  return activeUpdates.has(modelId);
}

export function releaseIdleDownloadWorker() {
  if (!dlWorker) return false;
  if (activeDownloads.size > 0 || activeUpdates.size > 0 || downloadQueue.some((q) => !q.cancelled) || pendingWorkerReqs.size > 0) {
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

  const wasUpdating = activeUpdates.has(modelId);
  if (dlWorker && (activeDownloads.has(modelId) || wasUpdating) && modelId !== 'arbo-paradee-8m') {
    dlWorker.postMessage({ type: 'cancel', modelId });
    cancelled = true;
  }

  if (cancelled) {
    activeDownloads.delete(modelId);
    if (!wasUpdating) {
      notifyStateChange(modelId, { status: MODEL_STATUS.PARTIAL });
    }
  }
  return cancelled;
}

// ─── Phase 3: Independent ArboTTS Download with Chunked Resume & Validation ─

const arboPartKey = (fileId, idx) => `${fileId}::part::${idx}`;
const arboPartialMetaKey = (fileId) => `${fileId}::partial-meta`;
const arboStagingKey = (fileId) => `arbo_staging::${fileId}`;

async function cleanupArboStaging() {
  const keys = await idbKeys(IDB_FILE_STORE);
  for (const k of keys) {
    if (typeof k === 'string' && k.startsWith('arbo_staging::')) {
      await idbDelete(IDB_FILE_STORE, k);
    }
  }
}

async function downloadArboFileToBufferFresh(file, { signal, onProgress }) {
  let lastErr = null;
  for (const url of file.urls) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (signal?.aborted) {
        throw Object.assign(new Error('Update dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });
      }
      try {
        const resp = await fetch(url, { signal, mode: 'cors', cache: 'no-store' });
        if (!resp.ok) {
          const err = new Error(`HTTP ${resp.status} (${url})`);
          err.status = resp.status;
          throw err;
        }
        const contentLen = parseInt(resp.headers.get('Content-Length') || '0', 10);
        const buf = await streamFullResponse(resp, contentLen, signal, (got, tot) => onProgress?.(got, tot));
        if (contentLen > 0 && buf.byteLength !== contentLen) {
          throw new Error(`File pembaruan terpotong (${buf.byteLength}/${contentLen} bytes)`);
        }
        if (buf.byteLength < (file.expectedMinBytes || 100)) {
          throw new Error(`Integritas file pembaruan gagal: ukuran hanya ${buf.byteLength} bytes`);
        }
        return buf;
      } catch (err) {
        if (err.name === 'AbortError' || err.code === 'aborted' || err.code === 'disk-full') throw err;
        lastErr = err;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 900));
      }
    }
  }
  throw lastErr || new Error(`Gagal mengunduh pembaruan ${file.name} dari semua mirror`);
}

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
            // F-22: Never mix resumed chunks across different CDN mirrors (jsDelivr vs raw.githubusercontent)
            if (!pmeta || pmeta.totalBytes !== totalSize || pmeta.partCount !== numParts || (pmeta.sourceUrl && pmeta.sourceUrl !== url)) {
              await cleanupArboPartials(file.id);
              await idbPut(IDB_FILE_STORE, arboPartialMetaKey(file.id), { totalBytes: totalSize, partCount: numParts, sourceUrl: url });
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
                if ((totalSize > 0 && fullBuf.byteLength !== totalSize) || fullBuf.byteLength < file.expectedMinBytes) {
                  throw new Error(`File terpotong (${fullBuf.byteLength}/${totalSize || file.expectedMinBytes} bytes)`);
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
        if (contentLen > 0 && buf.byteLength !== contentLen) {
          throw new Error(`File terpotong (${buf.byteLength}/${contentLen} bytes)`);
        }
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

const ORT_RUNTIME_CACHE = 'ai-voice-studio-runtime-v1';

// Version separation is intentional (QA-04):
// - ArboTTS Fast uses onnxruntime-web@1.20.1 WASM-only bundle (lightweight, zero WebGPU/JSEP bloat).
// - OmniVoice Desktop ONNX fallback uses onnxruntime-web@1.30.0 (native WebGPU EP + externalData shards),
//   and is NEVER downloaded or cached on mobile or WebGPU shader-f16 Desktops.
const ARBO_ORT_SPEC = {
  id: 'arbo-ort',
  version: '1.20.1',
  entryFile: 'ort.wasm.min.mjs',
  defaultMjs: ['ort-wasm-simd-threaded.mjs'],
  defaultWasm: ['ort-wasm-simd-threaded.wasm'],
  cdns: [
    'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/',
    'https://unpkg.com/onnxruntime-web@1.20.1/dist/',
  ],
};

const OMNI_ORT_SPEC = {
  id: 'omni-ort',
  version: '1.30.0',
  entryFile: 'ort.webgpu.min.mjs',
  // Companions are discovered dynamically from the actual ort.webgpu.min.mjs bundle bytes
  // (e.g. .jsep.mjs/.wasm or .asyncify.mjs/.wasm) so we never guess filenames across ORT builds.
  defaultMjs: [],
  defaultWasm: [],
  cdns: [
    'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/',
    'https://unpkg.com/onnxruntime-web@1.30.0/dist/',
  ],
};

function ortAssetContentType(fname) {
  return fname.endsWith('.wasm') ? 'application/wasm' : 'application/javascript; charset=utf-8';
}

function validateOrtAssetBytes(fname, buf) {
  if (!buf || !(buf instanceof ArrayBuffer)) {
    return { ok: false, reason: 'buffer kosong' };
  }
  const u8 = new Uint8Array(buf);
  if (fname.endsWith('.wasm')) {
    // Real ORT WASM binaries are >= 512 KB and always begin with the WebAssembly magic header (0x00 0x61 0x73 0x6d)
    if (u8.byteLength < 512 * 1024) {
      return { ok: false, reason: `ukuran WASM terlalu kecil (${u8.byteLength} bytes)` };
    }
    if (u8[0] !== 0x00 || u8[1] !== 0x61 || u8[2] !== 0x73 || u8[3] !== 0x6d) {
      return { ok: false, reason: 'header biner WASM tidak valid (bukan \\0asm)' };
    }
    return { ok: true, bytes: u8.byteLength };
  }
  // JS / MJS bundle validation: >= 4 KB and never an HTML error page
  if (u8.byteLength < 4096) {
    return { ok: false, reason: `ukuran skrip terlalu kecil (${u8.byteLength} bytes)` };
  }
  const head = new TextDecoder('utf-8', { fatal: false }).decode(u8.subarray(0, Math.min(256, u8.byteLength))).trimStart();
  if (/^<(?:!doctype|html|head|body|\?xml)/i.test(head)) {
    return { ok: false, reason: 'respons berupa HTML, bukan modul JavaScript' };
  }
  return { ok: true, bytes: u8.byteLength };
}

function discoverOrtReferences(jsText, ext) {
  if (!jsText) return [];
  const re = ext === 'wasm'
    ? /ort-wasm[a-zA-Z0-9._-]*\.wasm\b/g
    : /ort-wasm[a-zA-Z0-9._-]*\.mjs\b/g;
  const found = new Set();
  for (const m of jsText.matchAll(re)) {
    const name = m[0];
    if (!name.includes('..') && !name.endsWith('.map')) found.add(name);
  }
  return [...found];
}

async function readValidatedCachedAsset(cache, url, fname) {
  const hit = (await cache.match(url, { ignoreVary: true })) || (await cache.match(url));
  if (!hit || !hit.ok || hit.status !== 200 || hit.type === 'opaque') return null;
  try {
    const buf = await hit.arrayBuffer();
    const check = validateOrtAssetBytes(fname, buf);
    if (!check.ok) return null;
    return buf;
  } catch {
    return null;
  }
}

async function inspectOrtSpecCache(spec) {
  const fallbackMissing = [spec.entryFile, ...spec.defaultMjs, ...spec.defaultWasm];
  if (typeof caches === 'undefined') {
    return { complete: false, cdn: null, version: spec.version, files: [], missing: fallbackMissing, totalBytes: 0 };
  }
  try {
    const cache = await caches.open(ORT_RUNTIME_CACHE);
    let bestPartial = null;

    for (const base of spec.cdns) {
      const present = [];
      const missing = [];
      let totalBytes = 0;

      const entryBuf = await readValidatedCachedAsset(cache, `${base}${spec.entryFile}`, spec.entryFile);
      if (!entryBuf) {
        missing.push(spec.entryFile, ...spec.defaultMjs, ...spec.defaultWasm);
        if (!bestPartial) bestPartial = { base, present, missing, totalBytes };
        continue;
      }
      present.push({ name: spec.entryFile, bytes: entryBuf.byteLength });
      totalBytes += entryBuf.byteLength;

      const entryText = new TextDecoder('utf-8', { fatal: false }).decode(entryBuf);
      const reqMjs = [...new Set([...discoverOrtReferences(entryText, 'mjs'), ...spec.defaultMjs])];
      const discoveredWasm = new Set(spec.defaultWasm);

      for (const mjsName of reqMjs) {
        const mBuf = await readValidatedCachedAsset(cache, `${base}${mjsName}`, mjsName);
        if (!mBuf) {
          missing.push(mjsName);
          continue;
        }
        present.push({ name: mjsName, bytes: mBuf.byteLength });
        totalBytes += mBuf.byteLength;
        const mText = new TextDecoder('utf-8', { fatal: false }).decode(mBuf);
        for (const wName of discoverOrtReferences(mText, 'wasm')) discoveredWasm.add(wName);
      }

      const reqWasm = [...discoveredWasm];
      for (const wasmName of reqWasm) {
        const wBuf = await readValidatedCachedAsset(cache, `${base}${wasmName}`, wasmName);
        if (!wBuf) {
          missing.push(wasmName);
          continue;
        }
        present.push({ name: wasmName, bytes: wBuf.byteLength });
        totalBytes += wBuf.byteLength;
      }

      // Require at least one validated .wasm binary so incomplete discovery never falsely reports complete
      const hasWasm = present.some((f) => f.name.endsWith('.wasm'));
      if (missing.length === 0 && hasWasm) {
        return { complete: true, cdn: base, version: spec.version, files: present, missing: [], totalBytes };
      }
      if (!bestPartial || present.length > bestPartial.present.length) {
        const hasWasmListed = hasWasm || missing.some((m) => m.endsWith('.wasm'));
        bestPartial = { base, present, missing: hasWasmListed ? missing : [...missing, 'ort-wasm-*.wasm'], totalBytes };
      }
    }

    return {
      complete: false,
      cdn: null,
      version: spec.version,
      files: bestPartial?.present || [],
      missing: bestPartial?.missing?.length ? bestPartial.missing : fallbackMissing,
      totalBytes: bestPartial?.totalBytes || 0,
    };
  } catch {
    return { complete: false, cdn: null, version: spec.version, files: [], missing: fallbackMissing, totalBytes: 0 };
  }
}

async function fetchValidatedOrtAsset(url, fname, signal) {
  const resp = await fetch(url, { mode: 'cors', signal });
  if (!resp || !resp.ok || resp.status !== 200 || resp.type === 'opaque') {
    throw new Error(`HTTP ${resp?.status || 'network'} untuk ${fname}`);
  }
  const buf = await resp.arrayBuffer();
  const check = validateOrtAssetBytes(fname, buf);
  if (!check.ok) {
    throw new Error(`Aset runtime tidak valid (${fname}): ${check.reason}`);
  }
  return buf;
}

/**
 * Atomically pre-warms a version-locked ONNX Runtime Web asset set into `ai-voice-studio-runtime-v1`:
 * - Skips network entirely if ANY CDN already has a complete validated set (no duplicate downloads).
 * - Never mixes files from two CDNs or two ORT versions.
 * - Stages & validates every file (HTTP 200, byte floor, non-HTML JS, \0asm WASM magic) before committing.
 * - Cleans up partial entries ONLY for a failing CDN (never touches an existing valid cache or model data).
 */
async function warmOrtRuntimeSpec(spec, signal = null) {
  if (typeof caches === 'undefined') {
    return { ok: false, complete: false, version: spec.version, missing: [spec.entryFile], reason: 'Cache Storage tidak tersedia' };
  }

  // 1. Fast path: preserve existing complete valid cache without making any network requests
  const existing = await inspectOrtSpecCache(spec);
  if (existing.complete) {
    return { ok: true, complete: true, alreadyCached: true, ...existing };
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { ok: false, complete: false, offline: true, version: spec.version, missing: existing.missing };
  }

  let cache;
  try {
    cache = await caches.open(ORT_RUNTIME_CACHE);
  } catch (err) {
    return { ok: false, complete: false, version: spec.version, missing: existing.missing, reason: err?.message };
  }

  let lastErr = null;
  for (const base of spec.cdns) {
    if (signal?.aborted) {
      return { ok: false, complete: false, aborted: true, version: spec.version, missing: existing.missing };
    }
    const staged = []; // [{ url, fname, buf }]
    const attemptedUrls = [];

    try {
      // A. Fetch & validate entry .mjs (or reuse already-validated cached copy from THIS same CDN)
      const entryUrl = `${base}${spec.entryFile}`;
      attemptedUrls.push(entryUrl);
      let entryBuf = await readValidatedCachedAsset(cache, entryUrl, spec.entryFile);
      if (!entryBuf) {
        entryBuf = await fetchValidatedOrtAsset(entryUrl, spec.entryFile, signal);
      }
      staged.push({ url: entryUrl, fname: spec.entryFile, buf: entryBuf });

      // B. Discover companion .mjs files from actual bundle + version defaults
      const entryText = new TextDecoder('utf-8', { fatal: false }).decode(entryBuf);
      const reqMjs = [...new Set([...discoverOrtReferences(entryText, 'mjs'), ...spec.defaultMjs])];
      const discoveredWasm = new Set(spec.defaultWasm);

      for (const mjsName of reqMjs) {
        if (signal?.aborted) throw Object.assign(new Error('Dibatalkan'), { name: 'AbortError' });
        const mUrl = `${base}${mjsName}`;
        attemptedUrls.push(mUrl);
        let mBuf = await readValidatedCachedAsset(cache, mUrl, mjsName);
        if (!mBuf) {
          mBuf = await fetchValidatedOrtAsset(mUrl, mjsName, signal);
        }
        staged.push({ url: mUrl, fname: mjsName, buf: mBuf });
        const mText = new TextDecoder('utf-8', { fatal: false }).decode(mBuf);
        for (const wName of discoverOrtReferences(mText, 'wasm')) discoveredWasm.add(wName);
      }

      // C. Fetch & validate all required .wasm binaries (with WebAssembly magic header check)
      const reqWasm = [...discoveredWasm];
      if (reqWasm.length === 0) {
        throw new Error(`Tidak ada binary WASM terdeteksi untuk ${spec.entryFile} (v${spec.version})`);
      }
      for (const wasmName of reqWasm) {
        if (signal?.aborted) throw Object.assign(new Error('Dibatalkan'), { name: 'AbortError' });
        const wUrl = `${base}${wasmName}`;
        attemptedUrls.push(wUrl);
        let wBuf = await readValidatedCachedAsset(cache, wUrl, wasmName);
        if (!wBuf) {
          wBuf = await fetchValidatedOrtAsset(wUrl, wasmName, signal);
        }
        staged.push({ url: wUrl, fname: wasmName, buf: wBuf });
      }

      // D. Atomic commit for THIS CDN only after 100% of required files passed validation
      for (const item of staged) {
        const resp = new Response(item.buf, {
          status: 200,
          headers: {
            'Content-Type': ortAssetContentType(item.fname),
            'Content-Length': String(item.buf.byteLength),
            'Access-Control-Allow-Origin': '*',
          },
        });
        await cache.put(item.url, resp);
      }

      const verified = await inspectOrtSpecCache(spec);
      if (verified.complete) {
        return { ok: true, complete: true, alreadyCached: false, ...verified };
      }
      throw new Error(`Verifikasi cache runtime gagal (kurang: ${verified.missing.join(', ')})`);
    } catch (err) {
      lastErr = err;
      // Clean up partial entries for THIS failed CDN so half-cached JS never poisons offline CDN fallback
      for (const u of attemptedUrls) {
        await cache.delete(u, { ignoreVary: true }).catch(() => {});
      }
      if (err?.name === 'AbortError' || signal?.aborted) {
        return { ok: false, complete: false, aborted: true, version: spec.version, missing: existing.missing };
      }
    }
  }

  const after = await inspectOrtSpecCache(spec);
  return {
    ok: false,
    complete: after.complete,
    version: spec.version,
    missing: after.missing,
    reason: lastErr?.message || 'Gagal mengunduh runtime ONNX dari semua CDN',
  };
}

/**
 * Inspects whether required ONNX Runtime Web assets are completely cached for offline use.
 * @param {'arbo'|'omni'} kind
 */
export async function inspectOrtRuntimeCache(kind = 'arbo') {
  return inspectOrtSpecCache(kind === 'omni' ? OMNI_ORT_SPEC : ARBO_ORT_SPEC);
}

/**
 * Pre-warms onnxruntime-web@1.20.1 WASM runtime assets for ArboTTS Fast (`ai-voice-studio-runtime-v1`).
 */
export async function warmArboOrtRuntimeCache(signal = null) {
  return warmOrtRuntimeSpec(ARBO_ORT_SPEC, signal);
}

/**
 * Pre-warms onnxruntime-web@1.30.0 runtime assets ONLY for OmniVoice Desktop ONNX fallback (`packageKey === 'onnx'`).
 * Never invoked on mobile or WebGPU shader-f16 Desktops (which use the pure-JS WGSL engine).
 */
export async function warmOmniOrtRuntimeCache(signal = null) {
  return warmOrtRuntimeSpec(OMNI_ORT_SPEC, signal);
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
    const rtWarm = await warmArboOrtRuntimeCache(controller.signal).catch(() => ({ ok: false, complete: false }));

    const fileIntegrity = {};
    for (const f of verified.files || []) {
      fileIntegrity[f.id] = {
        integrityStatus: f.integrityStatus || null,
        sha256: f.sha256 || null,
        expectedSha256: f.expectedSha256 || null,
        sha256SkippedReason: f.sha256SkippedReason || null,
      };
    }

    await saveModelMeta(spec.id, {
      packageKey: 'idb',
      modelVersion: spec.version,
      serverSizes: fileSizes,
      fileIntegrity,
      runtimeCacheReady: !!rtWarm?.complete,
      runtimeCdn: rtWarm?.cdn || null,
      verifiedAt: Date.now(),
      lastError: null,
    });

    const allShaVerified = Object.values(fileIntegrity).length > 0 &&
      Object.values(fileIntegrity).every((fi) => fi.integrityStatus === 'sha256_verified');
    onProgress?.({
      modelId: spec.id,
      stage: 'done',
      loadedBytes: completedBase,
      totalBytes: completedBase,
      percent: 100,
      detail: allShaVerified
        ? 'ArboTTS terverifikasi SHA-256 & siap digunakan'
        : 'ArboTTS siap digunakan (ukuran & struktur valid)',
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

    const knownServerSize = meta?.serverSizes?.[f.id] || 0;
    const sizeMatchesServer = !knownServerSize || buf?.byteLength === knownServerSize;
    if (buf && buf.byteLength >= (f.expectedMinBytes || 100) && sizeMatchesServer) {
      let ok = true;
      let reason = null;
      let sha256 = null;
      const savedInt = meta?.fileIntegrity?.[f.id] || null;
      let integrityStatus = savedInt?.integrityStatus || (buf.byteLength > MAX_SHA256_BYTES ? 'size_structure_valid' : (f.sha256 ? 'size_structure_valid' : 'checksum_unavailable'));
      let sha256SkippedReason = savedInt?.sha256SkippedReason || null;
      if (!deepVerify && savedInt?.sha256) sha256 = savedInt.sha256;
      if (!deepVerify && (savedInt?.integrityStatus === 'sha256_mismatch' || savedInt?.integrityStatus === 'corrupted')) {
        ok = false;
        integrityStatus = savedInt.integrityStatus;
        reason = savedInt.reason || 'Checksum SHA-256 tidak cocok pada verifikasi sebelumnya';
      }

      if (deepVerify) {
        if (f.kind === 'json') {
          try {
            const parsed = JSON.parse(new TextDecoder().decode(buf));
            const check = validateJsonStructure(parsed, f.jsonType);
            if (!check.ok) {
              ok = false;
              integrityStatus = 'corrupted';
              reason = check.reason;
            }
          } catch {
            ok = false;
            integrityStatus = 'corrupted';
            reason = 'File vocab.json rusak / tidak bisa diparse';
          }
        } else if (f.kind === 'onnx') {
          const view = new Uint8Array(buf, 0, Math.min(32, buf.byteLength));
          if (view.every((b) => b === 0)) {
            ok = false;
            integrityStatus = 'corrupted';
            reason = 'Header file ONNX kosong / rusak';
          }
        }
        if (ok) {
          const integ = await evaluateSha256Integrity({
            size: buf.byteLength,
            expectedSha256: f.sha256 || null,
            preloadedBuffer: buf,
          });
          sha256 = integ.sha256;
          integrityStatus = integ.integrityStatus;
          sha256SkippedReason = integ.sha256SkippedReason;
          if (!integ.ok) {
            ok = false;
            reason = integ.reason;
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
        expectedSha256: f.sha256 || null,
        integrityStatus,
        sha256SkippedReason,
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
        sha256: null,
        expectedSha256: f.sha256 || null,
        integrityStatus: (buf && buf.byteLength > 0 && buf.byteLength < f.expectedMinBytes) ? 'corrupted' : 'incomplete',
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
        sha256: null,
        expectedSha256: f.sha256 || null,
        integrityStatus: 'incomplete',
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

/**
 * QA-06: Safely updates an installed model using isolated temporary staging storage.
 * Lifecycle:
 *  1. Old model remains untouched & usable while new files download into staging storage.
 *  2. All staged files are verified using the existing integrity engine (JSON/header/size/SHA-256).
 *     Never treats `sha256: null` as `sha256_verified`.
 *  3. Only AFTER verification passes: calls `beforeActivate()` (e.g. unload old model from RAM/GPU),
 *     commits staged files into live storage, updates `modelVersion` metadata, and removes temp files.
 *  4. On network error, quota error, mismatch, or cancel: cleans temp files and keeps old model intact.
 */
export async function updateModel(
  modelId,
  { capabilities = null, onProgress = null, beforeActivate = null } = {}
) {
  const spec = getModelSpec(modelId);
  if (!spec) throw new Error(`Model tidak dikenal: ${modelId}`);

  const compat = resolveComponentBackend(modelId, capabilities);
  if (!compat.compatible) {
    throw Object.assign(new Error(compat.reason || 'Perangkat tidak kompatibel'), { code: 'incompatible' });
  }

  // Prevent concurrent downloads or duplicate updates for the same model
  if (isModelDownloading(modelId)) {
    throw Object.assign(
      new Error(`${spec.shortName} sudah sedang dalam proses unduhan atau pembaruan.`),
      { code: 'already-running' }
    );
  }

  const prevMeta = (await getModelMeta(modelId)) || {};
  const installedVersion = prevMeta.modelVersion || null;
  if (!installedVersion || installedVersion === spec.version) {
    throw Object.assign(
      new Error(`Tidak ada pembaruan tersedia untuk ${spec.shortName} (versi saat ini v${spec.version}).`),
      { code: 'no-update' }
    );
  }

  const emitUpdateProgress = (payload) => {
    const info = {
      modelId,
      isUpdate: true,
      installedVersion,
      targetVersion: spec.version,
      ...payload,
    };
    activeUpdates.set(modelId, info);
    onProgress?.(info);
    notifyStateChange(modelId, { updating: true, updateProgress: info });
  };

  updateNotices.delete(modelId);
  emitUpdateProgress({
    stage: 'downloading',
    loadedBytes: 0,
    totalBytes: spec.estimatedBytes,
    percent: 1,
    detail: `Mengunduh pembaruan ${spec.shortName} v${spec.version} (v${installedVersion} tetap aktif)...`,
  });

  let inCommitPhase = false;
  try {
    if (modelId === 'arbo-paradee-8m') {
      const controller = new AbortController();
      activeArboControllers.set(modelId, controller);
      const { signal } = controller;

      try {
        await cleanupArboStaging();
        const totalExpected = spec.estimatedBytes;
        const stagedBuffers = new Map();
        const fileSizes = {};
        let completedBase = 0;

        // Stage 1: Download all files into isolated `arbo_staging::*` keys in IndexedDB
        for (const file of spec.files) {
          const buf = await downloadArboFileToBufferFresh(file, {
            signal,
            onProgress: (loaded, total) => {
              const curLoaded = completedBase + loaded;
              const denom = Math.max(totalExpected, completedBase + total);
              const pct = Math.min(92, Math.max(1, Math.round((curLoaded / denom) * 92)));
              emitUpdateProgress({
                stage: 'downloading',
                loadedBytes: curLoaded,
                totalBytes: denom,
                percent: pct,
                detail: `Mengunduh pembaruan ${file.name}...`,
              });
            },
          });
          await idbPut(IDB_FILE_STORE, arboStagingKey(file.id), buf);
          stagedBuffers.set(file.id, buf);
          fileSizes[file.id] = buf.byteLength;
          completedBase += buf.byteLength;
        }

        if (signal.aborted) {
          throw Object.assign(new Error('Update dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });
        }

        // Stage 2: Verify staged files BEFORE touching live ArboTTS keys
        emitUpdateProgress({
          stage: 'verifying',
          loadedBytes: completedBase,
          totalBytes: completedBase,
          percent: 95,
          detail: 'Memverifikasi integritas file pembaruan ArboTTS...',
        });

        const fileIntegrity = {};
        for (const f of spec.files) {
          const buf = await idbGet(IDB_FILE_STORE, arboStagingKey(f.id));
          if (!buf || buf.byteLength < (f.expectedMinBytes || 100)) {
            throw Object.assign(new Error(`File sementara ${f.name} tidak lengkap atau rusak.`), { code: 'verify-failed' });
          }
          if (f.kind === 'json') {
            let parsed;
            try {
              parsed = JSON.parse(new TextDecoder().decode(buf));
            } catch {
              throw Object.assign(new Error(`File pembaruan ${f.name} gagal diparse sebagai JSON.`), { code: 'verify-failed' });
            }
            const check = validateJsonStructure(parsed, f.jsonType);
            if (!check.ok) {
              throw Object.assign(new Error(`${f.name}: ${check.reason}`), { code: 'verify-failed' });
            }
          } else if (f.kind === 'onnx') {
            const view = new Uint8Array(buf, 0, Math.min(32, buf.byteLength));
            if (view.every((b) => b === 0)) {
              throw Object.assign(new Error(`Header file ONNX ${f.name} kosong / rusak.`), { code: 'verify-failed' });
            }
          }
          const integ = await evaluateSha256Integrity({
            size: buf.byteLength,
            expectedSha256: f.sha256 || null,
            preloadedBuffer: buf,
          });
          if (!integ.ok) {
            throw Object.assign(new Error(`${f.name}: ${integ.reason}`), { code: 'verify-failed' });
          }
          fileIntegrity[f.id] = {
            integrityStatus: integ.integrityStatus,
            sha256: integ.sha256,
            expectedSha256: integ.expectedSha256,
            sha256SkippedReason: integ.sha256SkippedReason,
            reason: null,
          };
        }

        if (signal.aborted) {
          throw Object.assign(new Error('Update dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });
        }

        // Stage 3: Activate new model (unload old active worker first, promote staged -> live, clean temp)
        emitUpdateProgress({
          stage: 'installing',
          loadedBytes: completedBase,
          totalBytes: completedBase,
          percent: 98,
          detail: `Menginstal ArboTTS v${spec.version}...`,
        });
        await beforeActivate?.();
        inCommitPhase = true;

        for (const f of spec.files) {
          const buf = stagedBuffers.get(f.id) || (await idbGet(IDB_FILE_STORE, arboStagingKey(f.id)));
          await idbPut(IDB_FILE_STORE, f.id, buf);
        }
        await cleanupArboPartials('arbo_paradee_8m.onnx');
        await cleanupArboStaging();

        const rtWarm = await warmArboOrtRuntimeCache(signal).catch(() => ({ ok: false, complete: false }));
        await saveModelMeta(modelId, {
          packageKey: 'idb',
          modelVersion: spec.version,
          serverSizes: fileSizes,
          fileIntegrity,
          runtimeCacheReady: !!rtWarm?.complete,
          runtimeCdn: rtWarm?.cdn || null,
          verifiedAt: Date.now(),
          lastError: null,
        });

        activeUpdates.delete(modelId);
        updateNotices.set(modelId, {
          state: 'updated',
          message: `Berhasil diperbarui ke v${spec.version}`,
          ts: Date.now(),
        });
        notifyStateChange(modelId, { status: MODEL_STATUS.READY, updated: true });
        return { ok: true, modelId, oldVersion: installedVersion, newVersion: spec.version };
      } catch (err) {
        if (!inCommitPhase) {
          await cleanupArboStaging().catch(() => {});
        }
        throw err;
      } finally {
        activeArboControllers.delete(modelId);
      }
    }

    // Worker-backed models (OmniVoice / HiggsAudioV2 Encoder / Whisper)
    const stagedRes = await callDownloadWorker(
      {
        type: 'stage-update-component',
        modelId,
        packageKey: compat.packageKey,
        lowMemory: !!capabilities?.lowMemory,
      },
      {
        onProgress: (p) => {
          emitUpdateProgress({
            stage: p.stage || 'downloading',
            loadedBytes: p.loadedBytes ?? 0,
            totalBytes: p.totalBytes || spec.estimatedBytes,
            percent: p.percent ?? 0,
            detail: p.detail || `Mengunduh pembaruan ${spec.shortName}...`,
          });
        },
      }
    );

    // Stage 3: Unload old model from RAM/GPU only AFTER staged download + verification succeeded!
    emitUpdateProgress({
      stage: 'installing',
      loadedBytes: stagedRes.report?.verifiedBytes || 0,
      totalBytes: stagedRes.report?.expectedBytes || spec.estimatedBytes,
      percent: 98,
      detail: `Menginstal ${spec.shortName} v${spec.version}...`,
    });
    await beforeActivate?.();
    inCommitPhase = true;

    await callDownloadWorker(
      {
        type: 'commit-staged-update',
        modelId,
        stagedFiles: stagedRes.stagedFiles || [],
        oldShards: prevMeta.onnxShards || [],
        newShards: stagedRes.onnxShards || [],
      },
      {
        onProgress: (p) => {
          emitUpdateProgress({
            stage: 'installing',
            loadedBytes: stagedRes.report?.verifiedBytes || 0,
            totalBytes: stagedRes.report?.expectedBytes || spec.estimatedBytes,
            percent: p.percent ?? 98,
            detail: p.detail || `Menginstal ${spec.shortName} v${spec.version}...`,
          });
        },
      }
    );

    let rtWarm = null;
    if (modelId === 'omnivoice-core' && stagedRes.packageKey === 'onnx') {
      rtWarm = await warmOmniOrtRuntimeCache().catch(() => ({ ok: false, complete: false }));
    }

    const fileIntegrity = {};
    for (const f of stagedRes.report?.files || []) {
      fileIntegrity[f.id] = {
        integrityStatus: f.integrityStatus || null,
        sha256: f.sha256 || null,
        expectedSha256: f.expectedSha256 || null,
        sha256SkippedReason: f.sha256SkippedReason || null,
        reason: null,
      };
    }

    await saveModelMeta(modelId, {
      packageKey: stagedRes.packageKey,
      modelVersion: spec.version,
      onnxShards: stagedRes.onnxShards || [],
      serverSizes: stagedRes.serverSizes || {},
      fileIntegrity,
      ...(rtWarm ? { runtimeCacheReady: !!rtWarm.complete, runtimeCdn: rtWarm.cdn || null } : {}),
      verifiedAt: Date.now(),
      lastError: null,
    });
    if (stagedRes.report) lastReports.set(modelId, stagedRes.report);

    activeUpdates.delete(modelId);
    updateNotices.set(modelId, {
      state: 'updated',
      message: `Berhasil diperbarui ke v${spec.version}`,
      ts: Date.now(),
    });
    notifyStateChange(modelId, { status: MODEL_STATUS.READY, updated: true });
    return { ok: true, modelId, oldVersion: installedVersion, newVersion: spec.version, report: stagedRes.report };
  } catch (err) {
    activeUpdates.delete(modelId);
    const classified = classifyModelError(err);
    if (classified.code === 'aborted') {
      updateNotices.set(modelId, {
        state: 'cancelled',
        message: `Update dibatalkan. Model v${installedVersion} tetap tersimpan dan siap digunakan.`,
        ts: Date.now(),
      });
    } else if (inCommitPhase) {
      // F-06: Commit interrupted mid-replace — do NOT falsely claim old model is guaranteed intact; invalidate verifiedAt
      await saveModelMeta(modelId, { verifiedAt: null, lastError: classified }).catch(() => {});
      updateNotices.set(modelId, {
        state: 'failed',
        message: `Gagal saat tahap instalasi (${classified.title}): ${classified.message} File sementara dipertahankan; klik "Verifikasi" atau "Unduh Ulang" untuk memulihkan.`,
        recovery: classified.recovery || 'Klik "Verifikasi" untuk memeriksa kondisi file lokal sebelum digunakan.',
        ts: Date.now(),
      });
    } else {
      updateNotices.set(modelId, {
        state: 'failed',
        message: `Gagal diperbarui (${classified.title}): ${classified.message} Model v${installedVersion} tetap aman digunakan.`,
        recovery: classified.recovery,
        ts: Date.now(),
      });
    }
    notifyStateChange(modelId, { updating: false, updateError: classified });
    throw err;
  }
}

export async function cleanupOrphanedStagedUpdates() {
  await cleanupArboStaging().catch(() => {});
  if (dlWorker || (typeof caches !== 'undefined')) {
    try {
      await callDownloadWorker({ type: 'cleanup-staged-update', modelId: null });
    } catch { /* non-fatal */ }
  }
}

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

          // QA-04: Pre-warm ORT 1.30.0 ONLY for Desktop ONNX fallback (zero bloat on mobile / WebGPU-f16 Desktop)
          let rtWarm = null;
          if (modelId === 'omnivoice-core' && res.packageKey === 'onnx') {
            onProgress?.({
              modelId,
              stage: 'verifying',
              loadedBytes: res.report?.verifiedBytes || 0,
              totalBytes: res.report?.expectedBytes || spec.estimatedBytes,
              percent: 99,
              detail: 'Menyimpan runtime ONNX Desktop untuk mode offline...',
            });
            rtWarm = await warmOmniOrtRuntimeCache().catch(() => ({ ok: false, complete: false }));
          }

          const fileIntegrity = {};
          for (const f of res.report?.files || []) {
            fileIntegrity[f.id] = {
              integrityStatus: f.integrityStatus || null,
              sha256: f.sha256 || null,
              expectedSha256: f.expectedSha256 || null,
              sha256SkippedReason: f.sha256SkippedReason || null,
            };
          }

          await saveModelMeta(modelId, {
            packageKey: res.packageKey,
            modelVersion: spec.version,
            onnxShards: res.onnxShards || [],
            serverSizes: res.serverSizes || {},
            fileIntegrity,
            ...(rtWarm ? { runtimeCacheReady: !!rtWarm.complete, runtimeCdn: rtWarm.cdn || null } : {}),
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
        if (err?.fileIntegrity) {
          metaPatch.fileIntegrity = err.fileIntegrity;
          metaPatch.verifiedAt = null;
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
  const activeUpd = activeUpdates.get(modelId) || null;
  const updNotice = updateNotices.get(modelId) || null;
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
    updating: !!activeUpd,
    updateProgress: activeUpd,
    updateNotice: updNotice,
    queued: isQueued,
    downloadProgress: activeUpd || activeDl || null,
    cachedBytes: report.verifiedBytes || 0,
    totalBytes,
    storages: report.storages || [],
    files: report.files || [],
    fileCount: report.fileCount || 0,
    completeFiles: report.completeFiles || 0,
    installedVersion: meta?.modelVersion || (report.allComplete ? spec.version : null),
    catalogVersion: spec.version,
    updateAvailable: !!(report.allComplete && !report.anyCorrupted && meta?.modelVersion && meta.modelVersion !== spec.version),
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
  let rtWarm = null;
  if (modelId === 'arbo-paradee-8m') {
    report = await verifyArboLocal();
    if (report.verified) {
      rtWarm = await warmArboOrtRuntimeCache().catch(() => ({ ok: false, complete: false }));
    }
  } else {
    const res = await callDownloadWorker({
      type: 'verify-component',
      modelId,
      packageKey: compat.packageKey,
      storedMeta,
    });
    report = res.report;
    if (modelId === 'omnivoice-core' && report?.verified && report.packageKey === 'onnx') {
      rtWarm = await warmOmniOrtRuntimeCache().catch(() => ({ ok: false, complete: false }));
    }
  }

  if (report) lastReports.set(modelId, report);
  const fileIntegrity = {};
  for (const f of report.files || []) {
    fileIntegrity[f.id] = {
      integrityStatus: f.integrityStatus || null,
      sha256: f.sha256 || null,
      expectedSha256: f.expectedSha256 || null,
      sha256SkippedReason: f.sha256SkippedReason || null,
      reason: f.reason || null,
    };
  }

  if (report.verified) {
    const serverSizes = { ...(storedMeta?.serverSizes || {}) };
    for (const f of report.files || []) {
      if (f.actualBytes > 0) serverSizes[f.id] = f.actualBytes;
    }
    // QA-06: Preserve previously installed modelVersion during local verification so updateAvailable is never falsely cleared!
    await saveModelMeta(modelId, {
      packageKey: report.packageKey,
      modelVersion: storedMeta?.modelVersion || spec.version,
      onnxShards: report.onnxShards || storedMeta?.onnxShards || [],
      serverSizes,
      fileIntegrity,
      ...(rtWarm ? { runtimeCacheReady: !!rtWarm.complete, runtimeCdn: rtWarm.cdn || null } : {}),
      verifiedAt: Date.now(),
      lastError: null,
    });
  } else {
    const hasMismatch = (report.files || []).some((f) => f.integrityStatus === 'sha256_mismatch');
    await saveModelMeta(modelId, {
      fileIntegrity,
      verifiedAt: null,
      lastError: report.reason
        ? {
            code: 'verify-failed',
            title: hasMismatch ? 'Checksum SHA-256 Tidak Cocok' : 'Verifikasi Integritas Gagal',
            message: report.reason,
            recovery:
              'Klik "Hapus Sisa" atau "Hapus Model" lalu unduh ulang model ini saja. Model lain, profil suara, dan riwayat audio tetap aman.',
          }
        : null,
    });
  }

  const nextState = await inspectModel(modelId, { capabilities });
  notifyStateChange(modelId, { status: nextState.status });
  return { report, state: nextState };
}

export async function deleteModel(modelId) {
  cancelModelDownload(modelId);
  updateNotices.delete(modelId);

  if (modelId === 'arbo-paradee-8m') {
    await Promise.all([
      idbDelete(IDB_FILE_STORE, 'arbo_paradee_8m.onnx'),
      idbDelete(IDB_FILE_STORE, 'arbo_vocab.json'),
      cleanupArboPartials('arbo_paradee_8m.onnx'),
      cleanupArboStaging(),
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
  await callDownloadWorker({
    type: 'cleanup-staged-update',
    modelId,
  }).catch(() => {});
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
