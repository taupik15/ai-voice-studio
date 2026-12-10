/**
 * Model File Storage, Chunked Ranged Download, Integrity Verification & Per-File Cleanup (V2.1)
 *
 * Key guarantees:
 *  - Separates `minBytes` (tensor bound from manifest JSON) from `exactSize` (real server Content-Length).
 *    Binary weight files with EOF alignment padding (e.g. decoder-f32.bin 89,344,256 vs tensor end 89,344,004)
 *    are NEVER falsely flagged as corrupted.
 *  - OPFS (`vl-models/`) zero-copy streaming weight reads (`openDiskFile`) with `.parts` bitmap verification.
 *  - Seamless OPFS <-> Cache API inspection: a valid Cache API fallback is never shadowed by a stale OPFS entry.
 *  - Dedicated Manifest Cache (`ai-voice-studio-manifests-v2`) for offline JSON manifests.
 *  - Atomic AbortSignal cancellation (`Promise.allSettled` before handle close) so rapid cancel -> resume never races.
 *  - Independent per-file deletion (`deleteDiskUrls`, `deleteCacheUrls`, `deleteManifestUrls`).
 */

export const PART_BYTES = 32 * 1024 * 1024;
export const MANIFEST_CACHE = 'ai-voice-studio-manifests-v2';

const DEFAULT_MAX_CONNECTIONS = 6;
const MAX_ATTEMPTS = 5;
const DISK_DIR = 'vl-models';

const partKey = (url, size, i) => `${url}${url.includes('?') ? '&' : '?'}vl-size=${size}&vl-part=${i}`;
const indexKey = (url) => `${url}${url.includes('?') ? '&' : '?'}vl-parts`;
export const partCount = (size) => (size > 0 ? Math.ceil(size / PART_BYTES) : 0);
export const partLen = (size, i) => Math.min(PART_BYTES, size - i * PART_BYTES);

let openConns = 0;
const connQueue = [];
async function withConnection(fn, maxConns = DEFAULT_MAX_CONNECTIONS, signal = null) {
  if (signal?.aborted) throw createAbortError();
  while (openConns >= Math.max(1, maxConns)) {
    await new Promise((resolve, reject) => {
      const entry = { resolve, reject, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          const idx = connQueue.indexOf(entry);
          if (idx >= 0) connQueue.splice(idx, 1);
          reject(createAbortError());
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      connQueue.push(entry);
    });
  }
  if (signal?.aborted) throw createAbortError();
  openConns++;
  try {
    return await fn();
  } finally {
    openConns--;
    const next = connQueue.shift();
    if (next) {
      if (signal && next.onAbort) signal.removeEventListener('abort', next.onAbort);
      next.resolve();
    }
  }
}

function createAbortError() {
  return Object.assign(new Error('Unduhan dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });
}

class NoRangeSupport extends Error {}
class DownloadError extends Error {}

function httpError(status, url) {
  const err = new Error(`HTTP ${status} (${url})`);
  err.status = status;
  err.code = status === 429 ? 'http-429' : status >= 500 ? 'http-5xx' : `http-${status}`;
  return err;
}

function isRetryableError(err) {
  if (!err) return false;
  if (err.name === 'AbortError' || err.code === 'aborted') return false;
  if (err instanceof NoRangeSupport) return false;
  if (err.code === 'disk-full' || err.name === 'QuotaExceededError') return false;
  if (err.status && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
    return false;
  }
  return true;
}

function sleepAbortable(ms, signal) {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Exact file size in bytes from a HEAD request (0 if unknown). */
export async function headSize(url, { signal = null } = {}) {
  try {
    const r = await fetch(url, { method: 'HEAD', signal });
    if (r.ok) {
      const len = parseInt(r.headers.get('Content-Length') || r.headers.get('X-Linked-Size') || '0', 10);
      if (len > 0) return len;
    }
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
  }
  // Fallback: 1-byte Range probe parses total size from Content-Range: bytes 0-0/<total>
  try {
    const r2 = await fetch(url, { method: 'GET', headers: { Range: 'bytes=0-0' }, signal });
    const cr = r2.headers.get('Content-Range') || '';
    r2.body?.cancel?.().catch(() => {});
    const m = cr.match(/\/(\d+)$/);
    if (m) return parseInt(m[1], 10);
    if (r2.ok) {
      const cl = parseInt(r2.headers.get('Content-Length') || '0', 10);
      if (cl > 1) return cl;
    }
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
  }
  return 0;
}

// ─── Manifest / JSON Cache Helpers (Offline-First) ──────────────────────────

export async function saveManifestJson(url, data) {
  if (typeof caches === 'undefined') return false;
  try {
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    const cache = await caches.open(MANIFEST_CACHE);
    const bytes = new TextEncoder().encode(text);
    await cache.put(
      url,
      new Response(bytes, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(bytes.byteLength),
        },
      })
    );
    return true;
  } catch (e) {
    console.warn('[model-files] manifest cache save failed:', e.message);
    return false;
  }
}

export async function readCachedManifestJson(url) {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(MANIFEST_CACHE);
    const resp = await cache.match(url);
    if (!resp) return null;
    const text = await resp.text();
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function inspectManifestCacheFile(url) {
  if (typeof caches === 'undefined') {
    return {
      url,
      storage: 'manifest-cache',
      complete: false,
      expectedBytes: 0,
      actualBytes: 0,
      verifiedBytes: 0,
      totalParts: 1,
      doneParts: 0,
      missingParts: 1,
      corrupted: false,
      reason: 'Cache API tidak tersedia',
    };
  }
  try {
    const cache = await caches.open(MANIFEST_CACHE);
    const resp = await cache.match(url);
    if (!resp) {
      return {
        url,
        storage: 'manifest-cache',
        complete: false,
        expectedBytes: 0,
        actualBytes: 0,
        verifiedBytes: 0,
        totalParts: 1,
        doneParts: 0,
        missingParts: 1,
        corrupted: false,
        reason: null,
      };
    }
    const buf = await resp.clone().arrayBuffer();
    const len = buf.byteLength;
    return {
      url,
      storage: 'manifest-cache',
      complete: len > 2,
      expectedBytes: len,
      actualBytes: len,
      verifiedBytes: len,
      totalParts: 1,
      doneParts: len > 2 ? 1 : 0,
      missingParts: len > 2 ? 0 : 1,
      corrupted: len <= 2,
      reason: len <= 2 ? 'File manifest kosong' : null,
    };
  } catch (e) {
    return {
      url,
      storage: 'manifest-cache',
      complete: false,
      expectedBytes: 0,
      actualBytes: 0,
      verifiedBytes: 0,
      totalParts: 1,
      doneParts: 0,
      missingParts: 1,
      corrupted: true,
      reason: e.message,
    };
  }
}

export async function fetchAndCacheManifestJson(url, { signal = null, localOnly = false, forceRefresh = false } = {}) {
  if (!forceRefresh) {
    const cached = await readCachedManifestJson(url);
    if (cached) return cached;
  }
  if (localOnly) {
    throw Object.assign(new Error(`Manifest lokal tidak ditemukan: ${url}`), { code: 'models-gone' });
  }
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = await fetch(url, { signal, cache: 'no-store' });
      if (!resp.ok) throw httpError(resp.status, url);
      const text = await resp.text();
      const parsed = JSON.parse(text);
      await saveManifestJson(url, text);
      return parsed;
    } catch (err) {
      lastErr = err;
      if (!isRetryableError(err) || attempt >= 3) throw err;
      await sleepAbortable(700 * attempt, signal);
    }
  }
  throw lastErr;
}

export async function deleteManifestUrls(urls) {
  if (typeof caches === 'undefined' || !urls?.length) return 0;
  let removed = 0;
  try {
    const cache = await caches.open(MANIFEST_CACHE);
    for (const u of urls) {
      if (await cache.delete(u)) removed++;
    }
  } catch { /* ignore */ }
  return removed;
}

// ─── OPFS Helpers ───────────────────────────────────────────────────────────

export function opfsAvailable() {
  return !!(globalThis.navigator?.storage && typeof globalThis.navigator.storage.getDirectory === 'function');
}

export function diskSupported() {
  return (
    typeof FileSystemFileHandle !== 'undefined' &&
    'createSyncAccessHandle' in FileSystemFileHandle.prototype &&
    opfsAvailable()
  );
}

export function diskName(url) {
  let h = 0;
  for (let i = 0; i < url.length; i++) h = (Math.imul(h, 31) + url.charCodeAt(i)) | 0;
  return `${new URL(url).pathname.split('/').pop().replace(/[^\w.-]/g, '_')}-${(h >>> 0).toString(16)}`;
}

const diskDir = async (create = false) =>
  (await navigator.storage.getDirectory()).getDirectoryHandle(DISK_DIR, { create });

export async function inspectDiskFileReadOnly(url) {
  if (!opfsAvailable()) return null;
  try {
    const dir = await diskDir(false);
    const name = diskName(url);
    let file = null;
    try {
      file = await (await dir.getFileHandle(name)).getFile();
    } catch {
      return null;
    }
    let done = null;
    try {
      const partsFile = await (await dir.getFileHandle(`${name}.parts`)).getFile();
      done = new Uint8Array(await partsFile.arrayBuffer());
    } catch {
      return {
        exists: true,
        size: file.size,
        verifiedBytes: 0,
        totalParts: partCount(file.size),
        doneParts: 0,
        missingParts: partCount(file.size),
        complete: false,
        corrupted: true,
        reason: 'Metadata chunk (.parts) tidak ditemukan',
      };
    }

    const totalParts = partCount(file.size);
    if (file.size <= 0 || done.length !== totalParts) {
      return {
        exists: true,
        size: file.size,
        verifiedBytes: 0,
        totalParts,
        doneParts: 0,
        missingParts: totalParts,
        complete: false,
        corrupted: true,
        reason: `Jumlah chunk tidak cocok (${done.length} vs ${totalParts})`,
      };
    }

    let doneParts = 0;
    let verifiedBytes = 0;
    for (let i = 0; i < totalParts; i++) {
      if (done[i] === 1) {
        doneParts++;
        verifiedBytes += partLen(file.size, i);
      }
    }

    return {
      exists: true,
      size: file.size,
      done,
      verifiedBytes,
      totalParts,
      doneParts,
      missingParts: totalParts - doneParts,
      complete: totalParts > 0 && doneParts === totalParts && verifiedBytes === file.size,
      corrupted: false,
      reason: null,
    };
  } catch {
    return null;
  }
}

// ─── Inspection & Deep Integrity Verification (Phase 10 / V2.1) ─────────────

/**
 * Helper to check whether a stored file size satisfies constraints:
 *  - If `exactSize > 0` (authoritative server Content-Length): must equal exactSize.
 *  - If `minBytes > 0` (manifest tensor end or catalog minimum): must be >= minBytes.
 * Never rejects valid EOF-aligned padding bytes when exactSize is unknown!
 */
function checkSizeValidity(actualSize, { exactSize = 0, minBytes = 0 } = {}) {
  if (actualSize <= 0) return { ok: false, reason: 'File kosong (0 bytes)' };
  if (exactSize > 0 && actualSize !== exactSize) {
    return { ok: false, reason: `Ukuran file tidak sesuai server (${actualSize} vs ${exactSize})` };
  }
  if (minBytes > 0 && actualSize < minBytes) {
    return { ok: false, reason: `Ukuran file terlalu kecil (${actualSize} < minimal ${minBytes})` };
  }
  return { ok: true, reason: null };
}

export async function inspectFile(cache, url, { allowNetwork = true } = {}) {
  const d = await inspectFileDetailed(cache, url, { allowNetwork });
  return {
    complete: d.complete,
    size: d.expectedBytes || d.actualBytes || 0,
    cachedBytes: d.verifiedBytes,
  };
}

async function inspectCacheOnly(cache, url, { exactSize = 0, minBytes = 0, allowNetwork = false } = {}) {
  if (!cache) return null;
  try {
    const whole = await cache.match(url);
    if (whole) {
      let len = parseInt(whole.headers.get('Content-Length') || '0', 10);
      if (!len) {
        const blob = await whole.clone().blob();
        len = blob.size;
      }
      const sz = checkSizeValidity(len, { exactSize, minBytes });
      return {
        url,
        storage: 'cache-api',
        complete: sz.ok,
        expectedBytes: exactSize || len,
        actualBytes: len,
        verifiedBytes: sz.ok ? len : 0,
        totalParts: 1,
        doneParts: sz.ok ? 1 : 0,
        missingParts: sz.ok ? 0 : 1,
        corrupted: !sz.ok,
        reason: sz.reason,
      };
    }

    const idx = await cache.match(indexKey(url));
    if (idx) {
      const meta = await idx.json().catch(() => null);
      const size = meta?.size || 0;
      if (size > 0) {
        const n = partCount(size);
        let doneParts = 0;
        let verifiedBytes = 0;
        for (let i = 0; i < n; i++) {
          const h = await cache.match(partKey(url, size, i));
          if (h) {
            const pLen = parseInt(h.headers.get('Content-Length') || '0', 10);
            const expPart = partLen(size, i);
            if (pLen === expPart || pLen === 0) {
              doneParts++;
              verifiedBytes += expPart;
            }
          }
        }
        const sz = checkSizeValidity(size, { exactSize, minBytes });
        const complete = doneParts === n && sz.ok;
        return {
          url,
          storage: 'cache-api',
          complete,
          expectedBytes: exactSize || size,
          actualBytes: verifiedBytes,
          verifiedBytes: sz.ok ? verifiedBytes : 0,
          totalParts: n,
          doneParts: sz.ok ? doneParts : 0,
          missingParts: sz.ok ? n - doneParts : n,
          corrupted: !complete,
          reason: !sz.ok ? sz.reason : complete ? null : `Chunk cache hilang (${doneParts}/${n} bagian)`,
        };
      }
    }

    // Check partial cache parts (offline-safe scan of vl-size)
    let size = exactSize || 0;
    if (!size) {
      const keys = await cache.keys();
      const prefix = `${url}${url.includes('?') ? '&' : '?'}vl-size=`;
      for (const req of keys) {
        if (req.url.startsWith(prefix)) {
          const m = req.url.match(/vl-size=(\d+)&vl-part=(\d+)/);
          if (m) {
            size = parseInt(m[1], 10);
            break;
          }
        }
      }
    }
    if (!size && allowNetwork) {
      size = await headSize(url).catch(() => 0);
    }

    if (size > 0) {
      const n = partCount(size);
      let doneParts = 0;
      let verifiedBytes = 0;
      for (let i = 0; i < n; i++) {
        const h = await cache.match(partKey(url, size, i));
        if (h) {
          doneParts++;
          verifiedBytes += partLen(size, i);
        }
      }
      if (doneParts > 0) {
        return {
          url,
          storage: 'cache-api',
          complete: false,
          expectedBytes: size,
          actualBytes: verifiedBytes,
          verifiedBytes,
          totalParts: n,
          doneParts,
          missingParts: n - doneParts,
          corrupted: false,
          reason: `Unduhan parsial (${doneParts}/${n} bagian)`,
        };
      }
    }
  } catch (e) {
    return {
      url,
      storage: 'cache-api',
      complete: false,
      expectedBytes: exactSize || minBytes,
      actualBytes: 0,
      verifiedBytes: 0,
      totalParts: partCount(exactSize || minBytes),
      doneParts: 0,
      missingParts: partCount(exactSize || minBytes),
      corrupted: true,
      reason: e.message,
    };
  }
  return null;
}

/**
 * Inspects a stored file across OPFS and Cache API without false positives or shadowing.
 * - Accepts `exactSize` (ONLY real server Content-Length) and `minBytes` (manifest/catalog floor).
 * - Legacy `expectedSize` alias is mapped safely to `exactSize` only when explicitly passed.
 */
export async function inspectFileDetailed(
  cache,
  url,
  { allowNetwork = false, exactSize = 0, minBytes = 0, expectedSize = 0 } = {}
) {
  const effectiveExact = exactSize || expectedSize || 0;
  let opfsReport = null;

  const disk = await inspectDiskFileReadOnly(url);
  if (disk && disk.exists) {
    const sz = checkSizeValidity(disk.size, { exactSize: effectiveExact, minBytes });
    const isComplete = disk.complete && sz.ok;
    const isCorrupted = disk.corrupted || !sz.ok;
    opfsReport = {
      url,
      storage: 'opfs',
      complete: isComplete,
      expectedBytes: effectiveExact || disk.size,
      actualBytes: disk.size,
      verifiedBytes: sz.ok ? disk.verifiedBytes : 0,
      totalParts: disk.totalParts,
      doneParts: sz.ok ? disk.doneParts : 0,
      missingParts: sz.ok ? disk.missingParts : disk.totalParts,
      corrupted: isCorrupted,
      reason: !sz.ok ? sz.reason : disk.reason,
    };
    if (opfsReport.complete) return opfsReport;
  }

  // Always check Cache API if OPFS is absent OR incomplete/corrupted so Cache fallback isn't shadowed!
  const cacheReport = await inspectCacheOnly(cache, url, {
    exactSize: effectiveExact,
    minBytes,
    allowNetwork,
  });

  if (cacheReport?.complete) return cacheReport;
  if (opfsReport && cacheReport) {
    // Prefer whichever non-complete copy has more verified bytes
    return cacheReport.verifiedBytes > opfsReport.verifiedBytes ? cacheReport : opfsReport;
  }
  if (opfsReport) return opfsReport;
  if (cacheReport) return cacheReport;

  let netSize = effectiveExact || minBytes || 0;
  if (!effectiveExact && allowNetwork) {
    netSize = (await headSize(url).catch(() => 0)) || netSize;
  }
  return {
    url,
    storage: 'none',
    complete: false,
    expectedBytes: netSize,
    actualBytes: 0,
    verifiedBytes: 0,
    totalParts: partCount(netSize),
    doneParts: 0,
    missingParts: partCount(netSize),
    corrupted: false,
    reason: null,
  };
}

export function validateJsonStructure(obj, jsonType) {
  if (!obj || typeof obj !== 'object') return { ok: false, reason: 'Format JSON tidak valid' };
  if (jsonType === 'arbo-vocab') {
    if (Object.keys(obj).length < 20) return { ok: false, reason: 'Vocab ArboTTS tidak lengkap' };
    return { ok: true };
  }
  if (jsonType === 'omnivoice-config') {
    if (!obj.num_audio_codebook || !obj.sampling_rate) {
      return { ok: false, reason: 'Konfigurasi OmniVoice tidak memiliki field wajib' };
    }
    return { ok: true };
  }
  if (jsonType === 'qwen2-tokenizer') {
    if (obj.model?.type !== 'BPE' || !obj.model?.vocab || !Array.isArray(obj.model?.merges)) {
      return { ok: false, reason: 'Struktur tokenizer Qwen2 BPE tidak valid' };
    }
    return { ok: true };
  }
  if (jsonType === 'engine-manifest') {
    if (obj.version !== 1 || !obj.tensors || typeof obj.tensors !== 'object' || Object.keys(obj.tensors).length < 5) {
      return { ok: false, reason: 'Struktur manifest tensor WebGPU tidak valid' };
    }
    return { ok: true };
  }
  if (jsonType === 'onnx-shard-list') {
    if (!Array.isArray(obj) || obj.length === 0) {
      return { ok: false, reason: 'Daftar shard ONNX kosong atau tidak valid' };
    }
    return { ok: true };
  }
  return { ok: true };
}

/**
 * Returns the minimum binary byte span required by all tensors in an engine manifest.
 * Note: Actual remote .bin files often include EOF alignment padding (e.g. 256-byte alignment),
 * so this value MUST be used as `minBytes` (a lower bound), NEVER as an exact equality check!
 */
export function expectedBinSizeFromManifest(manifest) {
  if (!manifest?.tensors) return 0;
  let maxEnd = 0;
  for (const t of Object.values(manifest.tensors)) {
    if (typeof t?.offset === 'number' && typeof t?.bytes === 'number') {
      const end = t.offset + t.bytes;
      if (end > maxEnd) maxEnd = end;
    }
  }
  return maxEnd;
}

export async function verifyStoredFile(
  cache,
  url,
  { kind = 'binary', jsonType = null, expectedMinBytes = 1, exactSize = 0, minBytes = 0 } = {}
) {
  const effectiveMin = Math.max(expectedMinBytes || 0, minBytes || 0);

  if (kind === 'json' && !cache) {
    const info = await inspectManifestCacheFile(url);
    if (!info.complete) return { ...info, verified: false, reason: info.reason || 'Manifest belum tersimpan' };
    const parsed = await readCachedManifestJson(url);
    if (!parsed) return { ...info, verified: false, corrupted: true, reason: 'Manifest gagal diparse sebagai JSON' };
    const check = validateJsonStructure(parsed, jsonType);
    return { ...info, verified: check.ok, corrupted: !check.ok, reason: check.reason || null };
  }

  const info = await inspectFileDetailed(cache, url, {
    allowNetwork: false,
    exactSize,
    minBytes: effectiveMin,
  });
  if (!info.complete) {
    return { ...info, verified: false, reason: info.reason || 'File belum lengkap' };
  }
  if (effectiveMin > 0 && info.verifiedBytes < effectiveMin) {
    return {
      ...info,
      verified: false,
      corrupted: true,
      reason: `Ukuran file terlalu kecil (${info.verifiedBytes} < ${effectiveMin} bytes)`,
    };
  }

  try {
    if (info.storage === 'opfs') {
      const dir = await diskDir(false);
      const file = await (await dir.getFileHandle(diskName(url))).getFile();
      if (file.size !== info.actualBytes) {
        return { ...info, verified: false, corrupted: true, reason: 'Ukuran OPFS berubah tak terduga' };
      }
      const head = await file.slice(0, Math.min(64, file.size)).arrayBuffer();
      const tailStart = Math.max(0, file.size - 64);
      const tail = await file.slice(tailStart, file.size).arrayBuffer();
      if (head.byteLength === 0 || tail.byteLength === 0) {
        return { ...info, verified: false, corrupted: true, reason: 'File OPFS tidak dapat dibaca' };
      }
      return { ...info, verified: true, corrupted: false, reason: null };
    }

    if (info.storage === 'cache-api' && cache) {
      if (kind === 'json') {
        const buf = await readCached(cache, url);
        if (!buf || buf.byteLength < effectiveMin) {
          return { ...info, verified: false, corrupted: true, reason: 'File JSON di Cache API rusak' };
        }
        const parsed = JSON.parse(new TextDecoder().decode(buf));
        const check = validateJsonStructure(parsed, jsonType);
        return { ...info, verified: check.ok, corrupted: !check.ok, reason: check.reason || null };
      }

      const whole = await cache.match(url);
      if (whole) {
        const blob = await whole.blob();
        const sz = checkSizeValidity(blob.size, { exactSize, minBytes: effectiveMin });
        if (!sz.ok) {
          return { ...info, verified: false, corrupted: true, reason: sz.reason };
        }
        const slice = await blob.slice(0, Math.min(64, blob.size)).arrayBuffer();
        if (slice.byteLength === 0) {
          return { ...info, verified: false, corrupted: true, reason: 'Data Cache API tidak dapat dibaca' };
        }
        return { ...info, actualBytes: blob.size, verifiedBytes: blob.size, verified: true, corrupted: false, reason: null };
      }

      const idx = await cache.match(indexKey(url));
      if (!idx) return { ...info, verified: false, corrupted: true, reason: 'Index part Cache API hilang' };
      const { size } = await idx.json();
      const sz = checkSizeValidity(size, { exactSize, minBytes: effectiveMin });
      if (!sz.ok) return { ...info, verified: false, corrupted: true, reason: sz.reason };
      const n = partCount(size);
      for (let i = 0; i < n; i++) {
        const r = await cache.match(partKey(url, size, i));
        if (!r) return { ...info, verified: false, corrupted: true, reason: `Bagian ${i + 1}/${n} hilang di Cache API` };
        const blob = await r.blob();
        if (blob.size !== partLen(size, i)) {
          return { ...info, verified: false, corrupted: true, reason: `Ukuran bagian ${i + 1}/${n} tidak cocok` };
        }
      }
      return { ...info, verified: true, corrupted: false, reason: null };
    }
  } catch (err) {
    return { ...info, verified: false, corrupted: true, reason: `Verifikasi gagal dibaca: ${err.message}` };
  }

  return { ...info, verified: false, reason: 'Penyimpanan tidak dikenali' };
}

// ─── Cache API Reading & Streaming Source ───────────────────────────────────

export async function readCached(cache, url) {
  const whole = await cache.match(url);
  if (whole) return whole.arrayBuffer();
  const idx = await cache.match(indexKey(url));
  if (!idx) return null;
  const { size } = await idx.json();
  const out = new Uint8Array(size);
  try {
    for (let i = 0; i < partCount(size); i++) {
      const r = await cache.match(partKey(url, size, i));
      const b = r ? new Uint8Array(await r.arrayBuffer()) : null;
      if (!b || b.byteLength !== partLen(size, i)) throw new Error(`cached part ${i} missing`);
      out.set(b, i * PART_BYTES);
    }
  } catch (e) {
    console.warn(`[model-files] ${url}: ${e.message}`);
    await cache.delete(indexKey(url));
    return null;
  }
  return out.buffer;
}

export async function openCacheSource(cacheName, url) {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(cacheName);
    const whole = await cache.match(url);
    if (whole) {
      const blob = await whole.blob();
      return {
        size: blob.size,
        async read(offset, bytes) {
          const buf = await blob.slice(offset, offset + bytes).arrayBuffer();
          if (buf.byteLength !== bytes) throw new Error('short read from cache');
          return buf;
        },
      };
    }

    const idx = await cache.match(indexKey(url));
    if (!idx) return null;
    const { size } = await idx.json();
    if (!size) return null;

    let lastPartIdx = -1;
    let lastPartBlob = null;

    const getPartBlob = async (i) => {
      if (i === lastPartIdx && lastPartBlob) return lastPartBlob;
      const r = await cache.match(partKey(url, size, i));
      if (!r) throw Object.assign(new Error(`cached part ${i} missing`), { name: 'NotFoundError' });
      const blob = await r.blob();
      lastPartIdx = i;
      lastPartBlob = blob;
      return blob;
    };

    return {
      size,
      async read(offset, bytes) {
        const startPart = Math.floor(offset / PART_BYTES);
        const endPart = Math.floor((offset + bytes - 1) / PART_BYTES);
        if (startPart === endPart) {
          const blob = await getPartBlob(startPart);
          const localOff = offset - startPart * PART_BYTES;
          const buf = await blob.slice(localOff, localOff + bytes).arrayBuffer();
          if (buf.byteLength !== bytes) throw new Error('short read from cache part');
          return buf;
        }
        const out = new Uint8Array(bytes);
        let written = 0;
        let cur = offset;
        while (written < bytes) {
          const pIdx = Math.floor(cur / PART_BYTES);
          const pOff = cur - pIdx * PART_BYTES;
          const take = Math.min(bytes - written, partLen(size, pIdx) - pOff);
          const blob = await getPartBlob(pIdx);
          const slice = new Uint8Array(await blob.slice(pOff, pOff + take).arrayBuffer());
          if (slice.byteLength !== take) throw new Error('short cross-part read from cache');
          out.set(slice, written);
          written += take;
          cur += take;
        }
        return out.buffer;
      },
    };
  } catch {
    return null;
  }
}

// ─── Range & Stream Fetchers ────────────────────────────────────────────────

async function fetchRange(url, off, len, out, onBytes, { signal = null } = {}) {
  const write = typeof out === 'function' ? out : (chunk, pos) => out.set(chunk, pos);
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw createAbortError();
    let got = 0;
    try {
      const resp = await fetch(url, {
        headers: { Range: `bytes=${off}-${off + len - 1}` },
        signal,
      });
      if (resp.status === 200) {
        resp.body?.cancel();
        throw new NoRangeSupport();
      }
      if (resp.status !== 206) throw httpError(resp.status, url);
      const reader = resp.body.getReader();
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw createAbortError();
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (got + value.byteLength > len) {
          await reader.cancel().catch(() => {});
          throw new NoRangeSupport();
        }
        write(value, off + got);
        got += value.byteLength;
        onBytes(value.byteLength);
      }
      if (got !== len) throw new Error(`range response cut short (${got} of ${len} bytes)`);
      return;
    } catch (e) {
      if (got) onBytes(-got);
      if (!isRetryableError(e) || attempt >= MAX_ATTEMPTS) throw e;
      console.warn(`[model-files] range ${off}+${len} failed (${e.message}), retry ${attempt}/${MAX_ATTEMPTS - 1}`);
      await sleepAbortable(1000 * attempt, signal);
    }
  }
}

async function downloadWhole(cache, url, onBytes, { signal = null, maxConnections = DEFAULT_MAX_CONNECTIONS } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let loaded = 0;
    try {
      const buf = await withConnection(async () => {
        const resp = await fetch(url, { signal });
        if (!resp.ok) throw httpError(resp.status, url);
        if (!resp.body) {
          const ab = await resp.arrayBuffer();
          loaded = ab.byteLength;
          onBytes(loaded);
          return new Uint8Array(ab);
        }
        const reader = resp.body.getReader();
        const chunks = [];
        while (true) {
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            throw createAbortError();
          }
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          loaded += value.byteLength;
          onBytes(value.byteLength);
        }
        const out = new Uint8Array(loaded);
        let o = 0;
        for (const c of chunks) {
          out.set(c, o);
          o += c.byteLength;
        }
        return out;
      }, maxConnections, signal);

      try {
        await cache.put(url, new Response(buf, { headers: { 'Content-Length': String(buf.byteLength) } }));
      } catch (e) {
        throw diskError(e);
      }
      return buf.buffer;
    } catch (e) {
      if (loaded) onBytes(-loaded);
      lastErr = e;
      if (!isRetryableError(e) || attempt >= 3) throw e;
      await sleepAbortable(1000 * attempt, signal);
    }
  }
  throw lastErr;
}

async function downloadPartsToCacheOnly(cache, url, size, onBytes, { signal = null, maxConnections = DEFAULT_MAX_CONNECTIONS } = {}) {
  const n = partCount(size);
  let rangeCount = 0;
  let noRangeHit = false;

  const settled = await Promise.allSettled(
    Array.from({ length: n }, async (_, i) => {
      if (signal?.aborted) throw createAbortError();
      const key = partKey(url, size, i);
      const off = i * PART_BYTES;
      const len = partLen(size, i);
      const hit = await cache.match(key);
      if (hit) {
        const blob = await hit.blob();
        if (blob.size === len) return;
      }
      await withConnection(async () => {
        const partBuf = new Uint8Array(len);
        await fetchRange(
          url,
          off,
          len,
          (chunk, pos) => partBuf.set(chunk, pos - off),
          onBytes,
          { signal }
        );
        rangeCount++;
        try {
          await cache.put(key, new Response(partBuf, { headers: { 'Content-Length': String(len) } }));
        } catch (e) {
          throw diskError(e);
        }
      }, maxConnections, signal);
    })
  );

  let firstErr = null;
  for (const r of settled) {
    if (r.status === 'rejected') {
      if (r.reason instanceof NoRangeSupport) noRangeHit = true;
      else if (!firstErr) firstErr = r.reason;
    }
  }

  if (noRangeHit && rangeCount === 0 && !firstErr) {
    await downloadWhole(cache, url, onBytes, { signal, maxConnections });
    return;
  }
  if (firstErr) throw firstErr;
  if (noRangeHit) throw new NoRangeSupport();

  try {
    await cache.put(indexKey(url), new Response(JSON.stringify({ size }), { headers: { 'Content-Type': 'application/json' } }));
  } catch (e) {
    throw diskError(e);
  }
}

async function downloadParts(cache, url, size, onBytes, { signal = null, maxConnections = DEFAULT_MAX_CONNECTIONS } = {}) {
  await downloadPartsToCacheOnly(cache, url, size, onBytes, { signal, maxConnections });
  const buf = await readCached(cache, url);
  if (!buf) throw new Error(`Gagal membaca ulang file cache: ${url}`);
  return buf;
}

export async function loadFile(
  cache,
  url,
  { size = 0, onBytes = () => {}, signal = null, maxConnections = DEFAULT_MAX_CONNECTIONS, localOnly = false } = {}
) {
  const cached = await readCached(cache, url);
  if (cached) return cached;
  if (localOnly) {
    throw Object.assign(new Error(`File model lokal tidak ditemukan: ${url}`), { code: 'models-gone' });
  }
  if (!size) size = await headSize(url, { signal }).catch(() => 0);
  return size
    ? downloadParts(cache, url, size, onBytes, { signal, maxConnections })
    : downloadWhole(cache, url, onBytes, { signal, maxConnections });
}

// ─── OPFS Disk File Access & Download ───────────────────────────────────────

class DiskFile {
  constructor(name, file) {
    this.name = name;
    this.file = file;
    this.size = file.size;
  }
  async read(offset, bytes) {
    let buf;
    try {
      buf = await this.file.slice(offset, offset + bytes).arrayBuffer();
    } catch {
      this.file = await (await (await diskDir()).getFileHandle(this.name)).getFile();
      buf = await this.file.slice(offset, offset + bytes).arrayBuffer();
    }
    if (buf.byteLength !== bytes) throw new Error('short read from disk');
    return buf;
  }
}

function diskError(e) {
  const msg = e?.message || String(e);
  return Object.assign(new Error(`Penyimpanan perangkat penuh atau gagal menulis (${msg})`), {
    code: 'disk-full',
    cause: e,
  });
}

async function openSyncHandleWithRetry(dir, fileName) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try {
      return await (await dir.getFileHandle(fileName, { create: true })).createSyncAccessHandle();
    } catch (e) {
      lastErr = e;
      if (e?.name !== 'NoModificationAllowedError' || i === 5) throw e;
      await new Promise((r) => setTimeout(r, 150 * (i + 1)));
    }
  }
  throw lastErr;
}

async function downloadToDisk(dir, name, url, size, onBytes, { signal = null, maxConnections = DEFAULT_MAX_CONNECTIONS } = {}) {
  const data = await openSyncHandleWithRetry(dir, name);
  let marks = null;
  try {
    marks = await openSyncHandleWithRetry(dir, `${name}.parts`);
  } catch (e) {
    try { await data.close(); } catch { /* ignore */ }
    throw e;
  }
  try {
    size ||= await headSize(url, { signal }).catch(() => 0);
    if (!size) throw new Error(`Ukuran file ${url} tidak diketahui dari server`);
    const n = partCount(size);
    const disk = async (op) => {
      try {
        return await op();
      } catch (e) {
        throw diskError(e);
      }
    };
    if ((await marks.getSize()) !== n || (await data.getSize()) !== size) {
      await disk(async () => {
        await marks.truncate(0);
        await marks.truncate(n);
        await data.truncate(size);
      });
    }
    const done = new Uint8Array(n);
    marks.read(done, { at: 0 });
    const markDone = (i) =>
      disk(async () => {
        await data.flush();
        marks.write(Uint8Array.of(1), { at: i });
        await marks.flush();
        done[i] = 1;
      });
    const write = (chunk, pos) => {
      let written;
      try {
        written = data.write(chunk, { at: pos });
      } catch (e) {
        throw diskError(e);
      }
      if (written !== chunk.byteLength) {
        throw diskError(new Error(`${written} of ${chunk.byteLength} bytes written`));
      }
    };

    const missing = Array.from({ length: n }, (_, i) => i).filter((i) => !done[i]);
    if (missing.length > 0) {
      // Use allSettled so all in-flight writes finish cleanly BEFORE finally closes handles!
      const settled = await Promise.allSettled(
        missing.map(async (i) => {
          if (signal?.aborted) throw createAbortError();
          await withConnection(
            () => fetchRange(url, i * PART_BYTES, partLen(size, i), write, onBytes, { signal }),
            maxConnections,
            signal
          );
          await markDone(i);
        })
      );

      let firstErr = null;
      let sawNoRange = false;
      for (const r of settled) {
        if (r.status === 'rejected') {
          if (r.reason instanceof NoRangeSupport) sawNoRange = true;
          else if (!firstErr) firstErr = r.reason;
        }
      }

      if (firstErr) {
        throw firstErr;
      }
      if (sawNoRange) {
        const resp = await withConnection(() => fetch(url, { signal }), maxConnections, signal);
        if (!resp.ok) throw httpError(resp.status, url);
        await streamTo(resp, write, size, onBytes, signal);
        for (let i = 0; i < n; i++) if (!done[i]) await markDone(i);
      }
    }
    return size;
  } catch (e) {
    throw new DownloadError(e.message, { cause: e });
  } finally {
    try { await marks.close(); } catch { /* ignore */ }
    try { await data.close(); } catch { /* ignore */ }
  }
}

async function streamTo(resp, write, size, onBytes, signal = null) {
  const reader = resp.body.getReader();
  let pos = 0;
  for (;;) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => {});
      throw createAbortError();
    }
    const { done, value } = await reader.read();
    if (done) break;
    write(value, pos);
    pos += value.byteLength;
    onBytes(value.byteLength);
  }
  if (pos !== size) throw new Error(`got ${pos} of ${size} bytes`);
}

export async function downloadFileToStorage(
  cacheName,
  url,
  {
    preferDisk = true,
    exactSize = 0,
    minBytes = 0,
    onBytes = () => {},
    signal = null,
    maxConnections = DEFAULT_MAX_CONNECTIONS,
  } = {}
) {
  if (signal?.aborted) throw createAbortError();

  if (preferDisk && diskSupported()) {
    try {
      const dir = await diskDir(true);
      const name = diskName(url);
      const st = await inspectDiskFileReadOnly(url);
      if (st?.complete && checkSizeValidity(st.size, { exactSize, minBytes }).ok) {
        return { storage: 'opfs', size: st.size, alreadyComplete: true };
      }
      // For incomplete files, ALWAYS prefer authoritative server Content-Length
      let targetSize = exactSize || 0;
      if (!targetSize) {
        targetSize = (await headSize(url, { signal }).catch(() => 0)) || st?.size || 0;
      }
      const size = await downloadToDisk(dir, name, url, targetSize, onBytes, {
        signal,
        maxConnections,
      });
      return { storage: 'opfs', size, alreadyComplete: false };
    } catch (e) {
      if (e instanceof DownloadError) throw e.cause;
      if (e?.name === 'AbortError' || e?.code === 'aborted' || e?.code === 'disk-full') throw e;
      console.warn(`[model-files] OPFS unavailable for ${url}, falling back to Cache API:`, e.message);
    }
  }

  if (typeof caches === 'undefined') {
    throw Object.assign(new Error('OPFS dan Cache API tidak tersedia di browser ini.'), { code: 'storage-unavailable' });
  }
  const cache = await caches.open(cacheName);
  const existing = await inspectCacheOnly(cache, url, { allowNetwork: false, exactSize, minBytes });
  if (existing?.complete) {
    // Clean any stale broken OPFS remnant so it never shadows this complete Cache API file
    await deleteDiskUrls([url]).catch(() => {});
    return { storage: 'cache-api', size: existing.verifiedBytes, alreadyComplete: true };
  }

  let size = exactSize || existing?.expectedBytes || 0;
  if (!size) size = await headSize(url, { signal }).catch(() => 0);

  if (size > PART_BYTES) {
    await downloadPartsToCacheOnly(cache, url, size, onBytes, { signal, maxConnections });
    await deleteDiskUrls([url]).catch(() => {});
    return { storage: 'cache-api', size, alreadyComplete: false };
  } else {
    const ab = await downloadWhole(cache, url, onBytes, { signal, maxConnections });
    await deleteDiskUrls([url]).catch(() => {});
    return { storage: 'cache-api', size: ab.byteLength, alreadyComplete: false };
  }
}

export async function openDiskFile(
  url,
  { size = 0, onBytes = () => {}, signal = null, maxConnections = DEFAULT_MAX_CONNECTIONS, localOnly = false } = {}
) {
  if (!opfsAvailable()) return null;
  try {
    const st = await inspectDiskFileReadOnly(url);
    if (st?.complete) {
      const dir = await diskDir(false);
      const name = diskName(url);
      return new DiskFile(name, await (await dir.getFileHandle(name)).getFile());
    }
    if (localOnly || !diskSupported()) return null;

    const dir = await diskDir(true);
    const name = diskName(url);
    await downloadToDisk(dir, name, url, size || st?.size || 0, onBytes, { signal, maxConnections });
    return new DiskFile(name, await (await dir.getFileHandle(name)).getFile());
  } catch (e) {
    if (e instanceof DownloadError) throw e.cause;
    console.warn(`[model-files] ${url}: no disk access (${e.message})`);
    return null;
  }
}

// ─── Storage Usage & Per-File Deletion (Phase 10) ───────────────────────────

export async function diskVerifiedUsage() {
  let total = 0;
  if (!opfsAvailable()) return 0;
  try {
    const dir = await diskDir(false);
    const entries = new Map();
    for await (const handle of dir.values()) {
      if (handle.kind === 'file') entries.set(handle.name, handle);
    }
    for (const [name, handle] of entries.entries()) {
      if (name.endsWith('.parts')) continue;
      const partsHandle = entries.get(`${name}.parts`);
      if (!partsHandle) continue;
      try {
        const file = await handle.getFile();
        const done = new Uint8Array(await (await partsHandle.getFile()).arrayBuffer());
        const n = partCount(file.size);
        if (done.length !== n) continue;
        for (let i = 0; i < n; i++) {
          if (done[i] === 1) total += partLen(file.size, i);
        }
      } catch { /* ignore */ }
    }
  } catch { /* nothing on disk */ }
  return total;
}

export async function diskUsage() {
  return diskVerifiedUsage();
}

export async function diskHasFiles() {
  if (!opfsAvailable()) return false;
  try {
    for await (const handle of (await diskDir()).values()) if (handle.kind === 'file') return true;
  } catch { /* nothing on disk */ }
  return false;
}

export async function deleteDiskUrls(urls) {
  if (!opfsAvailable() || !urls?.length) return 0;
  let removed = 0;
  try {
    const dir = await diskDir(false);
    for (const url of urls) {
      const name = diskName(url);
      let hit = false;
      try {
        await dir.removeEntry(name);
        hit = true;
      } catch { /* not present */ }
      try {
        await dir.removeEntry(`${name}.parts`);
        hit = true;
      } catch { /* not present */ }
      if (hit) removed++;
    }
  } catch { /* dir absent */ }
  return removed;
}

export async function deleteCacheUrls(cacheName, urls) {
  if (typeof caches === 'undefined' || !urls?.length) return 0;
  let removed = 0;
  try {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    for (const url of urls) {
      const partPrefix = `${url}${url.includes('?') ? '&' : '?'}vl-`;
      for (const req of keys) {
        if (req.url === url || req.url.startsWith(partPrefix)) {
          if (await cache.delete(req)) removed++;
        }
      }
    }
  } catch { /* ignore */ }
  return removed;
}

export async function clearDisk() {
  if (!opfsAvailable()) return;
  try {
    await (await navigator.storage.getDirectory()).removeEntry(DISK_DIR, { recursive: true });
  } catch { /* nothing there */ }
}
