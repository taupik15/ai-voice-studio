/**
 * Model File Storage, Granular 4 MB Checkpoint Resume, Integrity Verification & Per-File Cleanup (V2.2)
 *
 * Key guarantees:
 *  - 100% backwards-compatible with existing 32 MB `.parts` files in OPFS (v1 / v2.0 / v2.1).
 *  - Adds 4 MB `.subparts` checkpoints in OPFS so interrupted downloads (screen lock, Wi-Fi drop,
 *    cancel, Safari reload) preserve progress to within <= 4 MB and resume straight from where they stopped.
 *  - Resolves cross-origin 302 CDN redirects (e.g. Hugging Face -> XetHub/CloudFront) before ranged fetches
 *    so WebKit/Safari never strips `Range` headers across redirects; auto-refreshes expired signed URLs.
 *  - Even if a server forces 200 OK full-stream fallback (`streamTo`), marks completed 4 MB & 32 MB blocks
 *    incrementally in real time and attempts open-ended `Range: bytes=<offset>-` on resume.
 *  - Fast-fail shared AbortController inside parallel batches so a dropped connection aborts queued blocks
 *    immediately instead of hanging through dozens of retries.
 *  - Separates `minBytes` (tensor lower bound from manifest JSON) from `exactSize` (server Content-Length)
 *    so EOF-padded binary files are never falsely flagged as corrupted.
 */

import { IncrementalSha256, computeSha256Streamed, STREAM_SHA256_CHUNK_BYTES } from './sha256-stream.js';

export const PART_BYTES = 32 * 1024 * 1024;
export const SUBPART_BYTES = 4 * 1024 * 1024;
const SUBS_PER_PART = PART_BYTES / SUBPART_BYTES; // 8

export const MANIFEST_CACHE = 'ai-voice-studio-manifests-v2';

const DEFAULT_MAX_CONNECTIONS = 6;
const MAX_ATTEMPTS = 4;
const DISK_DIR = 'vl-models';
const STAGING_DISK_DIR = 'vl-models-staging';
export const STAGING_CACHE_PREFIX = 'ai-voice-studio-staging-';

const partKey = (url, size, i) => `${url}${url.includes('?') ? '&' : '?'}vl-size=${size}&vl-part=${i}`;
const indexKey = (url) => `${url}${url.includes('?') ? '&' : '?'}vl-parts`;
export const partCount = (size) => (size > 0 ? Math.ceil(size / PART_BYTES) : 0);
export const partLen = (size, i) => Math.min(PART_BYTES, size - i * PART_BYTES);
export const subPartCount = (size) => (size > 0 ? Math.ceil(size / SUBPART_BYTES) : 0);
export const subPartLen = (size, k) => Math.min(SUBPART_BYTES, size - k * SUBPART_BYTES);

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
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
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

/**
 * Probes remote file via HEAD (and 1-byte Range GET fallback) to obtain:
 *  - `size`: exact uncompressed server file size in bytes
 *  - `finalUrl`: resolved post-redirect CDN URL (prevents Safari dropping Range across 302)
 */
export async function probeRemoteFile(url, { signal = null } = {}) {
  let finalUrl = url;
  let size = 0;

  try {
    const r = await fetch(url, { method: 'HEAD', signal });
    if (r.url) finalUrl = r.url;
    if (r.ok) {
      const len = parseInt(r.headers.get('Content-Length') || r.headers.get('X-Linked-Size') || '0', 10);
      if (len > 0) size = len;
    }
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
  }

  if (size > 0) {
    return { size, finalUrl };
  }

  // Fallback: 1-byte Range probe parses total size from Content-Range: bytes 0-0/<total>
  try {
    const r2 = await fetch(finalUrl || url, { method: 'GET', headers: { Range: 'bytes=0-0' }, signal });
    if (r2.url) finalUrl = r2.url;
    const cr = r2.headers.get('Content-Range') || '';
    r2.body?.cancel?.().catch(() => {});
    const m = cr.match(/\/(\d+)$/);
    if (m) size = parseInt(m[1], 10);
    else if (r2.ok) {
      const cl = parseInt(r2.headers.get('Content-Length') || '0', 10);
      if (cl > 1) size = cl;
    }
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
  }

  return { size, finalUrl };
}

/** Exact file size in bytes from a HEAD / Range probe (0 if unknown). */
export async function headSize(url, { signal = null } = {}) {
  const { size } = await probeRemoteFile(url, { signal });
  return size;
}

// ─── Manifest / JSON Cache Helpers (Offline-First) ──────────────────────────

export async function saveManifestJson(url, data, { cacheName = MANIFEST_CACHE } = {}) {
  if (typeof caches === 'undefined') return false;
  try {
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    const cache = await caches.open(cacheName);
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

export async function readCachedManifestJson(url, { cacheName = MANIFEST_CACHE } = {}) {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(cacheName);
    const resp = await cache.match(url);
    if (!resp) return null;
    const text = await resp.text();
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function inspectManifestCacheFile(url, { cacheName = MANIFEST_CACHE } = {}) {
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
    const cache = await caches.open(cacheName);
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

export async function fetchAndCacheManifestJson(url, { signal = null, localOnly = false, forceRefresh = false, cacheName = MANIFEST_CACHE } = {}) {
  if (!forceRefresh) {
    const cached = await readCachedManifestJson(url, { cacheName });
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
      await saveManifestJson(url, text, { cacheName });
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

const diskDir = async (create = false, stagingId = null) => {
  const root = await navigator.storage.getDirectory();
  if (!stagingId) {
    return root.getDirectoryHandle(DISK_DIR, { create });
  }
  const base = await root.getDirectoryHandle(STAGING_DISK_DIR, { create });
  return base.getDirectoryHandle(String(stagingId), { create });
};

export async function inspectDiskFileReadOnly(url, { stagingId = null } = {}) {
  if (!opfsAvailable()) return null;
  try {
    const dir = await diskDir(false, stagingId);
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

    let parentDoneCount = 0;
    let parentVerifiedBytes = 0;
    for (let i = 0; i < totalParts; i++) {
      if (done[i] === 1) {
        parentDoneCount++;
        parentVerifiedBytes += partLen(file.size, i);
      }
    }

    // If parent 32 MB .parts says 100% complete, return complete immediately (100% v1/v2.1 compatible!)
    if (totalParts > 0 && parentDoneCount === totalParts && parentVerifiedBytes === file.size) {
      return {
        exists: true,
        size: file.size,
        done,
        verifiedBytes: file.size,
        totalParts,
        doneParts: totalParts,
        missingParts: 0,
        complete: true,
        corrupted: false,
        reason: null,
      };
    }

    // Check granular 4 MB .subparts checkpoint if present
    const totalSubs = subPartCount(file.size);
    try {
      const subFile = await (await dir.getFileHandle(`${name}.subparts`)).getFile();
      const subDone = new Uint8Array(await subFile.arrayBuffer());
      if (subDone.length === totalSubs) {
        let doneSubs = 0;
        let subVerifiedBytes = 0;
        for (let k = 0; k < totalSubs; k++) {
          const parentIdx = Math.floor(k / SUBS_PER_PART);
          if (subDone[k] === 1 || done[parentIdx] === 1) {
            doneSubs++;
            subVerifiedBytes += subPartLen(file.size, k);
          }
        }
        const complete = totalSubs > 0 && doneSubs === totalSubs && subVerifiedBytes === file.size;
        return {
          exists: true,
          size: file.size,
          done,
          subDone,
          verifiedBytes: subVerifiedBytes,
          totalParts: totalSubs,
          doneParts: doneSubs,
          missingParts: totalSubs - doneSubs,
          complete,
          corrupted: false,
          reason: null,
        };
      }
    } catch { /* no .subparts file yet — fall back to parent 32 MB .parts */ }

    return {
      exists: true,
      size: file.size,
      done,
      verifiedBytes: parentVerifiedBytes,
      totalParts,
      doneParts: parentDoneCount,
      missingParts: totalParts - parentDoneCount,
      complete: false,
      corrupted: false,
      reason: null,
    };
  } catch {
    return null;
  }
}

// ─── Inspection & Deep Integrity Verification (Phase 10 / V2.2) ─────────────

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

export async function inspectFileDetailed(
  cache,
  url,
  { allowNetwork = false, exactSize = 0, minBytes = 0, expectedSize = 0, stagingId = null } = {}
) {
  const effectiveExact = exactSize || expectedSize || 0;
  let opfsReport = null;

  const disk = await inspectDiskFileReadOnly(url, { stagingId });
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

  const cacheReport = await inspectCacheOnly(cache, url, {
    exactSize: effectiveExact,
    minBytes,
    allowNetwork,
  });

  if (cacheReport?.complete) return cacheReport;
  if (opfsReport && cacheReport) {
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
    totalParts: subPartCount(netSize),
    doneParts: 0,
    missingParts: subPartCount(netSize),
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

export const MAX_SHA256_BYTES = 25 * 1024 * 1024; // 25 MiB cap for single-shot Web Crypto subtle.digest

export async function computeSha256Hex(bufferOrView) {
  const view =
    bufferOrView instanceof ArrayBuffer
      ? new Uint8Array(bufferOrView)
      : ArrayBuffer.isView(bufferOrView)
      ? new Uint8Array(bufferOrView.buffer, bufferOrView.byteOffset, bufferOrView.byteLength)
      : null;
  if (!view) return null;
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', view);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch { /* fall through to IncrementalSha256 */ }
  }
  try {
    return new IncrementalSha256().update(view).digestHex();
  } catch {
    return null;
  }
}

/**
 * Evaluates SHA-256 integrity safely across both small (<= 25 MiB via subtle.digest)
 * and large (> 25 MiB via constant-RAM 2 MiB incremental streaming SHA-256 in Worker).
 * Never claims `sha256_verified` unless `expectedSha256` was actually computed and matched.
 */
export async function evaluateSha256Integrity({
  size = 0,
  expectedSha256 = null,
  readFullBuffer = null,
  preloadedBuffer = null,
  readStreamChunk = null,
  computeStreamHash = null,
  signal = null,
} = {}) {
  const normExpected = typeof expectedSha256 === 'string' && /^[0-9a-f]{64}$/i.test(expectedSha256.trim())
    ? expectedSha256.trim().toLowerCase()
    : null;

  // Large files (> 25 MiB): NEVER load full buffer into RAM!
  if (size > MAX_SHA256_BYTES) {
    if (!normExpected) {
      return {
        ok: true,
        sha256: null,
        expectedSha256: null,
        integrityStatus: 'checksum_unavailable',
        sha256SkippedReason: 'Checksum SHA-256 resmi belum tersedia; diperiksa ukuran & struktur saja',
        reason: null,
      };
    }

    let streamedSha = null;
    if (typeof computeStreamHash === 'function') {
      streamedSha = await computeStreamHash();
    } else if (typeof readStreamChunk === 'function') {
      streamedSha = await computeSha256Streamed(readStreamChunk, size, { chunkBytes: STREAM_SHA256_CHUNK_BYTES, signal });
    } else {
      return {
        ok: true,
        sha256: null,
        expectedSha256: normExpected,
        integrityStatus: 'size_structure_valid',
        sha256SkippedReason: 'File > 25 MiB (streaming reader tidak tersedia; diperiksa ukuran & struktur saja)',
        reason: null,
      };
    }

    if (!streamedSha) {
      return {
        ok: false,
        sha256: null,
        expectedSha256: normExpected,
        integrityStatus: 'corrupted',
        sha256SkippedReason: null,
        reason: 'Konten file besar tidak dapat dibaca untuk streaming SHA-256',
      };
    }
    if (streamedSha.toLowerCase() !== normExpected) {
      return {
        ok: false,
        sha256: streamedSha,
        expectedSha256: normExpected,
        integrityStatus: 'sha256_mismatch',
        sha256SkippedReason: null,
        reason: `Checksum SHA-256 tidak cocok (diharapkan ${normExpected.slice(0, 10)}…, aktual ${streamedSha.slice(0, 10)}…)`,
      };
    }
    return {
      ok: true,
      sha256: streamedSha,
      expectedSha256: normExpected,
      integrityStatus: 'sha256_verified',
      sha256SkippedReason: null,
      reason: null,
    };
  }

  let buf = preloadedBuffer;
  if (!buf && typeof readFullBuffer === 'function') {
    buf = await readFullBuffer();
  }
  if (!buf || buf.byteLength === 0) {
    return {
      ok: false,
      sha256: null,
      expectedSha256: normExpected,
      integrityStatus: 'corrupted',
      sha256SkippedReason: null,
      reason: 'Konten file tidak dapat dibaca untuk pemeriksaan SHA-256',
    };
  }

  const sha256 = await computeSha256Hex(buf);
  if (normExpected) {
    if (!sha256) {
      return {
        ok: true,
        sha256: null,
        expectedSha256: normExpected,
        integrityStatus: 'size_structure_valid',
        sha256SkippedReason: 'Hashing SHA-256 tidak tersedia pada konteks browser ini',
        reason: null,
      };
    }
    if (sha256.toLowerCase() !== normExpected) {
      return {
        ok: false,
        sha256,
        expectedSha256: normExpected,
        integrityStatus: 'sha256_mismatch',
        sha256SkippedReason: null,
        reason: `Checksum SHA-256 tidak cocok (diharapkan ${normExpected.slice(0, 10)}…, aktual ${sha256.slice(0, 10)}…)`,
      };
    }
    return {
      ok: true,
      sha256,
      expectedSha256: normExpected,
      integrityStatus: 'sha256_verified',
      sha256SkippedReason: null,
      reason: null,
    };
  }

  return {
    ok: true,
    sha256,
    expectedSha256: null,
    integrityStatus: 'checksum_unavailable',
    sha256SkippedReason: null,
    reason: null,
  };
}

export async function verifyStoredFile(
  cache,
  url,
  { kind = 'binary', jsonType = null, expectedMinBytes = 1, exactSize = 0, minBytes = 0, expectedSha256 = null, stagingId = null, manifestCacheName = MANIFEST_CACHE, signal = null } = {}
) {
  const effectiveMin = Math.max(expectedMinBytes || 0, minBytes || 0);

  // 1. Manifest Cache (JSON manifests)
  if (kind === 'json' && !cache) {
    const info = await inspectManifestCacheFile(url, { cacheName: manifestCacheName });
    if (!info.complete) {
      return {
        ...info,
        verified: false,
        integrityStatus: info.corrupted ? 'corrupted' : 'incomplete',
        expectedSha256: expectedSha256 || null,
        reason: info.reason || 'Manifest belum tersimpan',
      };
    }
    let rawBuf = null;
    if (typeof caches !== 'undefined') {
      try {
        const mc = await caches.open(manifestCacheName);
        const rawResp = await mc.match(url);
        if (rawResp) rawBuf = await rawResp.arrayBuffer();
      } catch { /* ignore */ }
    }
    if (!rawBuf || rawBuf.byteLength < effectiveMin) {
      return {
        ...info,
        verified: false,
        corrupted: true,
        integrityStatus: 'corrupted',
        expectedSha256: expectedSha256 || null,
        reason: 'Manifest di cache kosong atau terpotong',
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(new TextDecoder().decode(rawBuf));
    } catch {
      return {
        ...info,
        verified: false,
        corrupted: true,
        integrityStatus: 'corrupted',
        expectedSha256: expectedSha256 || null,
        reason: 'Manifest gagal diparse sebagai JSON',
      };
    }
    const check = validateJsonStructure(parsed, jsonType);
    if (!check.ok) {
      return {
        ...info,
        verified: false,
        corrupted: true,
        integrityStatus: 'corrupted',
        expectedSha256: expectedSha256 || null,
        reason: check.reason || 'Struktur JSON manifest tidak valid',
      };
    }
    const integ = await evaluateSha256Integrity({
      size: rawBuf.byteLength,
      expectedSha256,
      preloadedBuffer: rawBuf,
    });
    return {
      ...info,
      sha256: integ.sha256,
      expectedSha256: integ.expectedSha256,
      integrityStatus: integ.integrityStatus,
      sha256SkippedReason: integ.sha256SkippedReason,
      verified: integ.ok,
      corrupted: !integ.ok,
      reason: integ.reason || null,
    };
  }

  const info = await inspectFileDetailed(cache, url, {
    allowNetwork: false,
    exactSize,
    minBytes: effectiveMin,
    stagingId,
  });
  if (!info.complete) {
    return {
      ...info,
      verified: false,
      integrityStatus: info.corrupted ? 'corrupted' : 'incomplete',
      expectedSha256: expectedSha256 || null,
      reason: info.reason || 'File belum lengkap',
    };
  }
  if (effectiveMin > 0 && info.verifiedBytes < effectiveMin) {
    return {
      ...info,
      verified: false,
      corrupted: true,
      integrityStatus: 'corrupted',
      expectedSha256: expectedSha256 || null,
      reason: `Ukuran file terlalu kecil (${info.verifiedBytes} < ${effectiveMin} bytes)`,
    };
  }

  try {
    // 2. OPFS storage (supports full SHA-256 when <= MAX_SHA256_BYTES, safe head/tail read when > 25 MiB)
    if (info.storage === 'opfs') {
      const dir = await diskDir(false, stagingId);
      const file = await (await dir.getFileHandle(diskName(url))).getFile();
      if (file.size !== info.actualBytes) {
        return {
          ...info,
          verified: false,
          corrupted: true,
          integrityStatus: 'corrupted',
          expectedSha256: expectedSha256 || null,
          reason: 'Ukuran OPFS berubah tak terduga',
        };
      }
      const sz = checkSizeValidity(file.size, { exactSize, minBytes: effectiveMin });
      if (!sz.ok) {
        return {
          ...info,
          verified: false,
          corrupted: true,
          integrityStatus: 'corrupted',
          expectedSha256: expectedSha256 || null,
          reason: sz.reason,
        };
      }

      if (file.size <= MAX_SHA256_BYTES) {
        const buf = await file.arrayBuffer();
        if (buf.byteLength !== file.size || buf.byteLength === 0) {
          return { ...info, verified: false, corrupted: true, integrityStatus: 'corrupted', reason: 'File OPFS tidak dapat dibaca utuh' };
        }
        if (kind === 'json') {
          const parsed = JSON.parse(new TextDecoder().decode(buf));
          const check = validateJsonStructure(parsed, jsonType);
          if (!check.ok) {
            return { ...info, verified: false, corrupted: true, integrityStatus: 'corrupted', reason: check.reason };
          }
        }
        const integ = await evaluateSha256Integrity({
          size: buf.byteLength,
          expectedSha256,
          preloadedBuffer: buf,
        });
        return {
          ...info,
          sha256: integ.sha256,
          expectedSha256: integ.expectedSha256,
          integrityStatus: integ.integrityStatus,
          sha256SkippedReason: integ.sha256SkippedReason,
          verified: integ.ok,
          corrupted: !integ.ok,
          reason: integ.reason || null,
        };
      }

      // Large file (> 25 MiB): check head/tail first, then stream 2 MiB incremental SHA-256 if official hash is pinned
      const head = await file.slice(0, Math.min(64, file.size)).arrayBuffer();
      const tailStart = Math.max(0, file.size - 64);
      const tail = await file.slice(tailStart, file.size).arrayBuffer();
      if (head.byteLength === 0 || tail.byteLength === 0) {
        return { ...info, verified: false, corrupted: true, integrityStatus: 'corrupted', reason: 'File OPFS tidak dapat dibaca' };
      }
      const integ = await evaluateSha256Integrity({
        size: file.size,
        expectedSha256,
        readStreamChunk: (off, len) => file.slice(off, off + len).arrayBuffer(),
        signal,
      });
      return {
        ...info,
        verifiedBytes: integ.ok ? file.size : 0,
        sha256: integ.sha256,
        expectedSha256: integ.expectedSha256,
        integrityStatus: integ.integrityStatus,
        sha256SkippedReason: integ.sha256SkippedReason,
        verified: integ.ok,
        corrupted: !integ.ok,
        reason: integ.reason || null,
      };
    }

    // 3. Cache API storage (JSON, whole binary response, & part storage)
    if (info.storage === 'cache-api' && cache) {
      if (kind === 'json') {
        const buf = await readCached(cache, url);
        if (!buf || buf.byteLength < effectiveMin) {
          return { ...info, verified: false, corrupted: true, integrityStatus: 'corrupted', reason: 'File JSON di Cache API rusak' };
        }
        const parsed = JSON.parse(new TextDecoder().decode(buf));
        const check = validateJsonStructure(parsed, jsonType);
        if (!check.ok) {
          return { ...info, verified: false, corrupted: true, integrityStatus: 'corrupted', reason: check.reason };
        }
        const integ = await evaluateSha256Integrity({
          size: buf.byteLength,
          expectedSha256,
          preloadedBuffer: buf,
        });
        return {
          ...info,
          sha256: integ.sha256,
          expectedSha256: integ.expectedSha256,
          integrityStatus: integ.integrityStatus,
          sha256SkippedReason: integ.sha256SkippedReason,
          verified: integ.ok,
          corrupted: !integ.ok,
          reason: integ.reason || null,
        };
      }

      const whole = await cache.match(url);
      if (whole) {
        const blob = await whole.blob();
        const sz = checkSizeValidity(blob.size, { exactSize, minBytes: effectiveMin });
        if (!sz.ok) {
          return { ...info, verified: false, corrupted: true, integrityStatus: 'corrupted', reason: sz.reason };
        }
        if (blob.size <= MAX_SHA256_BYTES) {
          const buf = await blob.arrayBuffer();
          if (buf.byteLength !== blob.size || buf.byteLength === 0) {
            return { ...info, verified: false, corrupted: true, integrityStatus: 'corrupted', reason: 'Data Cache API tidak dapat dibaca' };
          }
          const integ = await evaluateSha256Integrity({
            size: buf.byteLength,
            expectedSha256,
            preloadedBuffer: buf,
          });
          return {
            ...info,
            actualBytes: blob.size,
            verifiedBytes: integ.ok ? blob.size : 0,
            sha256: integ.sha256,
            expectedSha256: integ.expectedSha256,
            integrityStatus: integ.integrityStatus,
            sha256SkippedReason: integ.sha256SkippedReason,
            verified: integ.ok,
            corrupted: !integ.ok,
            reason: integ.reason || null,
          };
        }
        const slice = await blob.slice(0, Math.min(64, blob.size)).arrayBuffer();
        if (slice.byteLength === 0) {
          return { ...info, verified: false, corrupted: true, integrityStatus: 'corrupted', reason: 'Data Cache API tidak dapat dibaca' };
        }
        const integ = await evaluateSha256Integrity({
          size: blob.size,
          expectedSha256,
          readStreamChunk: (off, len) => blob.slice(off, off + len).arrayBuffer(),
          signal,
        });
        return {
          ...info,
          actualBytes: blob.size,
          verifiedBytes: integ.ok ? blob.size : 0,
          sha256: integ.sha256,
          expectedSha256: integ.expectedSha256,
          integrityStatus: integ.integrityStatus,
          sha256SkippedReason: integ.sha256SkippedReason,
          verified: integ.ok,
          corrupted: !integ.ok,
          reason: integ.reason || null,
        };
      }

      // Cache API part storage: verify every part length, then stream 2 MiB incremental SHA-256 if official hash is pinned
      const idx = await cache.match(indexKey(url));
      if (!idx) return { ...info, verified: false, corrupted: true, integrityStatus: 'corrupted', reason: 'Index part Cache API hilang' };
      const { size } = await idx.json();
      const sz = checkSizeValidity(size, { exactSize, minBytes: effectiveMin });
      if (!sz.ok) return { ...info, verified: false, corrupted: true, integrityStatus: 'corrupted', reason: sz.reason };
      const n = partCount(size);
      for (let i = 0; i < n; i++) {
        const r = await cache.match(partKey(url, size, i));
        if (!r) return { ...info, verified: false, corrupted: true, integrityStatus: 'corrupted', reason: `Bagian ${i + 1}/${n} hilang di Cache API` };
        const blob = await r.blob();
        if (blob.size !== partLen(size, i)) {
          return { ...info, verified: false, corrupted: true, integrityStatus: 'corrupted', reason: `Ukuran bagian ${i + 1}/${n} tidak cocok` };
        }
      }
      const integ = await evaluateSha256Integrity({
        size,
        expectedSha256,
        signal,
        readFullBuffer: size <= MAX_SHA256_BYTES ? () => readCached(cache, url) : null,
        computeStreamHash: size > MAX_SHA256_BYTES && expectedSha256
          ? async () => {
              const hasher = new IncrementalSha256();
              let sinceYield = 0;
              for (let i = 0; i < n; i++) {
                if (signal?.aborted) throw createAbortError();
                const r = await cache.match(partKey(url, size, i));
                if (!r) throw new Error(`Bagian ${i + 1}/${n} hilang saat streaming SHA-256`);
                const partBlob = await r.blob();
                for (let off = 0; off < partBlob.size; off += STREAM_SHA256_CHUNK_BYTES) {
                  if (signal?.aborted) throw createAbortError();
                  const len = Math.min(STREAM_SHA256_CHUNK_BYTES, partBlob.size - off);
                  const ab = await partBlob.slice(off, off + len).arrayBuffer();
                  hasher.update(new Uint8Array(ab));
                  sinceYield += len;
                  if (sinceYield >= 16 * 1024 * 1024) {
                    sinceYield = 0;
                    await new Promise((res) => setTimeout(res, 0));
                  }
                }
              }
              if (signal?.aborted) throw createAbortError();
              return hasher.digestHex();
            }
          : null,
      });
      return {
        ...info,
        sha256: integ.sha256,
        expectedSha256: integ.expectedSha256,
        integrityStatus: integ.integrityStatus,
        sha256SkippedReason: integ.sha256SkippedReason,
        verified: integ.ok,
        corrupted: !integ.ok,
        reason: integ.reason || null,
      };
    }
  } catch (err) {
    if (err?.name === 'AbortError' || err?.code === 'aborted') throw err;
    return { ...info, verified: false, corrupted: true, integrityStatus: 'corrupted', reason: `Verifikasi gagal dibaca: ${err.message}` };
  }

  return { ...info, verified: false, integrityStatus: 'incomplete', reason: 'Penyimpanan tidak dikenali' };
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

/**
 * Fetches byte range [off, off + len - 1] with:
 *  - Resolved CDN URL support + automatic re-resolve if signed CDN URL expires (401/403/410)
 *  - Retry with backoff and AbortSignal support
 */
async function fetchRange(getUrl, off, len, out, onBytes, { signal = null, refreshUrl = null } = {}) {
  const write = typeof out === 'function' ? out : (chunk, pos) => out.set(chunk, pos);
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw createAbortError();
    let got = 0;
    const targetUrl = typeof getUrl === 'function' ? getUrl() : getUrl;
    try {
      const resp = await fetch(targetUrl, {
        headers: { Range: `bytes=${off}-${off + len - 1}` },
        signal,
      });
      // If a cached signed CDN URL expired (401/403/410), refresh from original HF URL and retry!
      if ((resp.status === 401 || resp.status === 403 || resp.status === 410) && refreshUrl && attempt < MAX_ATTEMPTS) {
        resp.body?.cancel?.().catch(() => {});
        await refreshUrl();
        continue;
      }
      if (resp.status === 200) {
        resp.body?.cancel?.().catch(() => {});
        throw new NoRangeSupport();
      }
      if (resp.status !== 206) throw httpError(resp.status, targetUrl);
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
  // P2-P03: Each Cache API part buffers 32 MiB in RAM; cap concurrency to 1 on lowMemory phones (32 MiB peak)
  // and at most 3 on Desktop (96 MiB peak instead of 192 MiB) to prevent Safari OOM when OPFS falls back.
  const effectiveConns = maxConnections <= 2 ? 1 : Math.min(maxConnections, 3);
  const probe = await probeRemoteFile(url, { signal }).catch(() => ({ size: 0, finalUrl: url }));
  let activeUrl = probe.finalUrl || url;
  const refreshUrl = async () => {
    const p = await probeRemoteFile(url, { signal }).catch(() => ({ finalUrl: url }));
    activeUrl = p.finalUrl || url;
  };

  const n = partCount(size);
  let rangeCount = 0;
  let noRangeHit = false;
  const batchCtrl = new AbortController();
  const onParentAbort = () => batchCtrl.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const settled = await Promise.allSettled(
      Array.from({ length: n }, async (_, i) => {
        if (batchCtrl.signal.aborted) throw createAbortError();
        const key = partKey(url, size, i);
        const off = i * PART_BYTES;
        const len = partLen(size, i);
        const hit = await cache.match(key);
        if (hit) {
          const blob = await hit.blob();
          if (blob.size === len) return;
        }
        try {
          await withConnection(async () => {
            const partBuf = new Uint8Array(len);
            await fetchRange(
              () => activeUrl,
              off,
              len,
              (chunk, pos) => partBuf.set(chunk, pos - off),
              onBytes,
              { signal: batchCtrl.signal, refreshUrl }
            );
            rangeCount++;
            try {
              await cache.put(key, new Response(partBuf, { headers: { 'Content-Length': String(len) } }));
            } catch (e) {
              throw diskError(e);
            }
          }, effectiveConns, batchCtrl.signal);
        } catch (err) {
          if (err instanceof NoRangeSupport) {
            noRangeHit = true;
            batchCtrl.abort();
          } else if (err?.name !== 'AbortError') {
            batchCtrl.abort();
          }
          throw err;
        }
      })
    );

    let firstErr = null;
    for (const r of settled) {
      if (r.status === 'rejected') {
        if (r.reason instanceof NoRangeSupport) noRangeHit = true;
        else if (r.reason?.name !== 'AbortError' && !firstErr) firstErr = r.reason;
      }
    }

    if (signal?.aborted) throw createAbortError();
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
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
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

// ─── OPFS Disk File Access & Granular 4 MB Checkpoint Download ───────────────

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
  let submarks = null;
  try {
    marks = await openSyncHandleWithRetry(dir, `${name}.parts`);
    submarks = await openSyncHandleWithRetry(dir, `${name}.subparts`);
  } catch (e) {
    try { await marks?.close(); } catch { /* ignore */ }
    try { await data.close(); } catch { /* ignore */ }
    throw e;
  }

  const batchCtrl = new AbortController();
  const onParentAbort = () => batchCtrl.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    // Resolve final redirect URL + exact file size up front (prevents Safari Range drop on 302)
    const probe = await probeRemoteFile(url, { signal: batchCtrl.signal }).catch(() => ({ size: 0, finalUrl: url }));
    let activeUrl = probe.finalUrl || url;
    size ||= probe.size || 0;
    if (!size) throw new Error(`Ukuran file ${url} tidak diketahui dari server`);

    const refreshUrl = async () => {
      const p = await probeRemoteFile(url, { signal: batchCtrl.signal }).catch(() => ({ finalUrl: url }));
      activeUrl = p.finalUrl || url;
    };

    const n = partCount(size);
    const m = subPartCount(size);

    const disk = async (op) => {
      try {
        return await op();
      } catch (e) {
        throw diskError(e);
      }
    };

    const curDataSize = await data.getSize();
    const curMarksSize = await marks.getSize();
    const curSubSize = await submarks.getSize();

    if (curMarksSize !== n || curDataSize !== size) {
      await disk(async () => {
        await marks.truncate(0);
        await marks.truncate(n);
        await submarks.truncate(0);
        await submarks.truncate(m);
        await data.truncate(size);
      });
    } else if (curSubSize !== m) {
      // Preserve any existing 32 MB `.parts` progress by seeding `.subparts` from it!
      const existingDone = new Uint8Array(n);
      marks.read(existingDone, { at: 0 });
      const seededSubs = new Uint8Array(m);
      for (let k = 0; k < m; k++) {
        if (existingDone[Math.floor(k / SUBS_PER_PART)] === 1) seededSubs[k] = 1;
      }
      await disk(async () => {
        await submarks.truncate(0);
        await submarks.truncate(m);
        submarks.write(seededSubs, { at: 0 });
        await submarks.flush();
      });
    }

    const done = new Uint8Array(n);
    marks.read(done, { at: 0 });
    const subdone = new Uint8Array(m);
    submarks.read(subdone, { at: 0 });

    // Reconcile: if any parent 32 MB chunk is marked 1, ensure its 4 MB sub-blocks are marked 1 too
    let subDirty = false;
    for (let k = 0; k < m; k++) {
      if (done[Math.floor(k / SUBS_PER_PART)] === 1 && subdone[k] !== 1) {
        subdone[k] = 1;
        subDirty = true;
      }
    }
    if (subDirty) {
      await disk(async () => {
        submarks.write(subdone, { at: 0 });
        await submarks.flush();
      });
    }

    const markSubDone = (k) =>
      disk(async () => {
        if (subdone[k] === 1) return;
        await data.flush();
        submarks.write(Uint8Array.of(1), { at: k });
        await submarks.flush();
        subdone[k] = 1;

        // Check if parent 32 MB chunk is now 100% complete
        const p = Math.floor(k / SUBS_PER_PART);
        if (done[p] !== 1) {
          const startSub = p * SUBS_PER_PART;
          const endSub = Math.min(m, startSub + SUBS_PER_PART);
          let allParentSubsDone = true;
          for (let j = startSub; j < endSub; j++) {
            if (subdone[j] !== 1) {
              allParentSubsDone = false;
              break;
            }
          }
          if (allParentSubsDone) {
            marks.write(Uint8Array.of(1), { at: p });
            await marks.flush();
            done[p] = 1;
          }
        }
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

    const missingSubs = Array.from({ length: m }, (_, k) => k).filter((k) => !subdone[k]);
    if (missingSubs.length > 0) {
      let sawNoRange = false;
      const settled = await Promise.allSettled(
        missingSubs.map(async (k) => {
          if (batchCtrl.signal.aborted) throw createAbortError();
          try {
            await withConnection(
              () => fetchRange(() => activeUrl, k * SUBPART_BYTES, subPartLen(size, k), write, onBytes, {
                signal: batchCtrl.signal,
                refreshUrl,
              }),
              maxConnections,
              batchCtrl.signal
            );
            await markSubDone(k);
          } catch (err) {
            if (err instanceof NoRangeSupport) {
              sawNoRange = true;
              batchCtrl.abort();
            } else if (err?.name !== 'AbortError') {
              // Fast-fail remaining queued blocks when a fatal error/disconnect hits!
              batchCtrl.abort();
            }
            throw err;
          }
        })
      );

      let firstErr = null;
      for (const r of settled) {
        if (r.status === 'rejected') {
          if (r.reason instanceof NoRangeSupport) sawNoRange = true;
          else if (r.reason?.name !== 'AbortError' && !firstErr) firstErr = r.reason;
        }
      }

      if (signal?.aborted) throw createAbortError();
      if (firstErr) throw firstErr;

      if (sawNoRange) {
        // Fallback sequential stream with REAL-TIME 4 MB checkpointing & open-ended Range resume!
        const firstMissingSub = subdone.findIndex((v) => !v);
        const resumeOff = firstMissingSub > 0 ? firstMissingSub * SUBPART_BYTES : 0;

        let resp = null;
        let streamStart = 0;
        if (resumeOff > 0) {
          const rOpen = await withConnection(
            () => fetch(activeUrl, { headers: { Range: `bytes=${resumeOff}-` }, signal }),
            maxConnections,
            signal
          ).catch(() => null);
          if (rOpen?.status === 206) {
            resp = rOpen;
            streamStart = resumeOff;
          } else {
            rOpen?.body?.cancel?.().catch(() => {});
          }
        }
        if (!resp) {
          resp = await withConnection(() => fetch(activeUrl, { signal }), maxConnections, signal);
          if (!resp.ok) throw httpError(resp.status, activeUrl);
          streamStart = 0;
        }

        await streamToWithCheckpoints(resp, write, size, {
          startPos: streamStart,
          subdone,
          onBytes,
          onSubComplete: markSubDone,
          signal,
        });
      }
    }
    return size;
  } catch (e) {
    throw new DownloadError(e.message, { cause: e });
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
    try { await data.flush(); } catch { /* ignore */ }
    try { await submarks.flush(); } catch { /* ignore */ }
    try { await marks.flush(); } catch { /* ignore */ }
    try { await submarks.close(); } catch { /* ignore */ }
    try { await marks.close(); } catch { /* ignore */ }
    try { await data.close(); } catch { /* ignore */ }
  }
}

/**
 * Streams a sequential response directly to disk, flushing & checkpointing EVERY 4 MB sub-block
 * as soon as `pos` crosses its end boundary so interrupted streams NEVER lose completed 4 MB blocks!
 */
async function streamToWithCheckpoints(resp, write, size, { startPos = 0, subdone, onBytes, onSubComplete, signal = null }) {
  const reader = resp.body.getReader();
  let pos = startPos;
  const totalSubs = subPartCount(size);
  let nextSubToMark = Math.floor(startPos / SUBPART_BYTES);

  for (;;) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => {});
      throw createAbortError();
    }
    const { done, value } = await reader.read();
    if (done) break;

    const chunkStart = pos;
    const chunkEnd = pos + value.byteLength;
    write(value, chunkStart);
    pos = chunkEnd;

    // Only report newly downloaded bytes (skip counting bytes inside already-done sub-blocks if streaming from 0)
    const curSubIdx = Math.floor(chunkStart / SUBPART_BYTES);
    if (!subdone?.[curSubIdx]) {
      onBytes(value.byteLength);
    }

    // Immediately checkpoint every 4 MB sub-block whose end offset has been reached!
    while (nextSubToMark < totalSubs) {
      const subEnd = Math.min(size, (nextSubToMark + 1) * SUBPART_BYTES);
      if (pos >= subEnd) {
        if (!subdone[nextSubToMark]) {
          await onSubComplete(nextSubToMark);
        }
        nextSubToMark++;
      } else {
        break;
      }
    }
  }
  if (pos !== size) throw new Error(`got ${pos} of ${size} bytes`);
  for (let k = 0; k < totalSubs; k++) {
    if (!subdone[k]) await onSubComplete(k);
  }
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
    stagingId = null,
  } = {}
) {
  if (signal?.aborted) throw createAbortError();

  if (preferDisk && diskSupported()) {
    try {
      const dir = await diskDir(true, stagingId);
      const name = diskName(url);
      const st = await inspectDiskFileReadOnly(url, { stagingId });
      if (st?.complete && checkSizeValidity(st.size, { exactSize, minBytes }).ok) {
        return { storage: 'opfs', size: st.size, alreadyComplete: true };
      }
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
    if (!stagingId) await deleteDiskUrls([url]).catch(() => {});
    return { storage: 'cache-api', size: existing.verifiedBytes, alreadyComplete: true };
  }

  let size = exactSize || existing?.expectedBytes || 0;
  if (!size) size = await headSize(url, { signal }).catch(() => 0);

  if (size > PART_BYTES) {
    await downloadPartsToCacheOnly(cache, url, size, onBytes, { signal, maxConnections });
    if (!stagingId) await deleteDiskUrls([url]).catch(() => {});
    return { storage: 'cache-api', size, alreadyComplete: false };
  } else {
    const ab = await downloadWhole(cache, url, onBytes, { signal, maxConnections });
    if (!stagingId) await deleteDiskUrls([url]).catch(() => {});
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

// ─── Storage Usage & Per-File Deletion (Phase 10 / V2.2) ────────────────────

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
      if (name.endsWith('.parts') || name.endsWith('.subparts')) continue;
      const partsHandle = entries.get(`${name}.parts`);
      if (!partsHandle) continue;
      try {
        const file = await handle.getFile();
        const done = new Uint8Array(await (await partsHandle.getFile()).arrayBuffer());
        const n = partCount(file.size);
        if (done.length !== n) continue;

        const subHandle = entries.get(`${name}.subparts`);
        if (subHandle) {
          const subDone = new Uint8Array(await (await subHandle.getFile()).arrayBuffer());
          const m = subPartCount(file.size);
          if (subDone.length === m) {
            for (let k = 0; k < m; k++) {
              if (subDone[k] === 1 || done[Math.floor(k / SUBS_PER_PART)] === 1) {
                total += subPartLen(file.size, k);
              }
            }
            continue;
          }
        }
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
      for (const fname of [name, `${name}.parts`, `${name}.subparts`]) {
        try {
          await dir.removeEntry(fname);
          hit = true;
        } catch { /* not present */ }
      }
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

// ─── QA-06: Safe Staged Model Update Commit & Cleanup Helpers ───────────────

export function stagingCacheNameFor(modelId) {
  return `${STAGING_CACHE_PREFIX}${modelId}`;
}

async function copyOpfsFileStreamed(srcHandle, dstDir, dstName, { keepSource = true } = {}) {
  if (!keepSource && typeof srcHandle.move === 'function') {
    try {
      await srcHandle.move(dstDir, dstName);
      return;
    } catch { /* fallback to streamed copy */ }
  }
  const srcFile = await srcHandle.getFile();
  const dstHandle = await dstDir.getFileHandle(dstName, { create: true });
  const SLICE = 4 * 1024 * 1024;
  if ('createSyncAccessHandle' in FileSystemFileHandle.prototype) {
    const out = await dstHandle.createSyncAccessHandle();
    try {
      out.truncate(0);
      for (let off = 0; off < srcFile.size; off += SLICE) {
        const chunk = new Uint8Array(await srcFile.slice(off, Math.min(srcFile.size, off + SLICE)).arrayBuffer());
        out.write(chunk, { at: off });
      }
      out.flush();
    } finally {
      out.close();
    }
  } else if (typeof dstHandle.createWritable === 'function') {
    const writable = await dstHandle.createWritable();
    try {
      for (let off = 0; off < srcFile.size; off += SLICE) {
        const chunk = new Uint8Array(await srcFile.slice(off, Math.min(srcFile.size, off + SLICE)).arrayBuffer());
        await writable.write(chunk);
      }
      await writable.close();
    } catch (err) {
      try { await writable.abort(); } catch { /* ignore */ }
      throw err;
    }
  } else {
    throw new Error('OPFS tidak mendukung penulisan untuk aktivasi pembaruan.');
  }
}

export async function commitStagedDiskFile(stagingId, url) {
  if (!opfsAvailable()) return false;
  const stDir = await diskDir(false, stagingId);
  const liveDir = await diskDir(true, null);
  const name = diskName(url);

  // F-06: Invalidate old completion markers FIRST so a mid-copy crash/quota failure
  // can NEVER be misread as a complete live file by inspectDiskFileReadOnly().
  for (const suffix of ['.parts', '.subparts']) {
    try { await liveDir.removeEntry(`${name}${suffix}`); } catch { /* not present */ }
  }

  // Keep staged source intact until the entire multi-file commit succeeds
  const mainHandle = await stDir.getFileHandle(name);
  await copyOpfsFileStreamed(mainHandle, liveDir, name, { keepSource: true });

  // Write .subparts first, then .parts strictly LAST as the completion commit barrier
  for (const suffix of ['.subparts', '.parts']) {
    try {
      const mHandle = await stDir.getFileHandle(`${name}${suffix}`);
      await copyOpfsFileStreamed(mHandle, liveDir, `${name}${suffix}`, { keepSource: true });
    } catch { /* .subparts may be optional */ }
  }
  return true;
}

export async function commitStagedCacheFile(stagingCacheName, liveCacheName, url) {
  if (typeof caches === 'undefined') return false;
  const stCache = await caches.open(stagingCacheName);
  const liveCache = await caches.open(liveCacheName);

  const whole = await stCache.match(url);
  if (whole) {
    await deleteCacheUrls(liveCacheName, [url]).catch(() => {});
    await liveCache.put(url, whole.clone());
    return true;
  }

  const idx = await stCache.match(indexKey(url));
  if (!idx) return false;
  const { size } = await idx.clone().json();
  await deleteCacheUrls(liveCacheName, [url]).catch(() => {});
  const n = partCount(size);
  for (let i = 0; i < n; i++) {
    const key = partKey(url, size, i);
    const partResp = await stCache.match(key);
    if (!partResp) throw new Error(`Bagian staging ${i + 1}/${n} hilang saat instalasi.`);
    await liveCache.put(key, partResp.clone());
  }
  await liveCache.put(indexKey(url), idx.clone());
  return true;
}

export async function commitStagedManifest(stagingCacheName, url) {
  if (typeof caches === 'undefined') return false;
  const stCache = await caches.open(stagingCacheName);
  const resp = await stCache.match(url);
  if (!resp) return false;
  const liveManifestCache = await caches.open(MANIFEST_CACHE);
  await liveManifestCache.put(url, resp.clone());
  return true;
}

export async function cleanupStagedModelStorage(modelId) {
  if (!modelId) return;
  if (opfsAvailable()) {
    try {
      const root = await navigator.storage.getDirectory();
      const base = await root.getDirectoryHandle(STAGING_DISK_DIR, { create: false });
      await base.removeEntry(String(modelId), { recursive: true });
    } catch { /* not present */ }
  }
  if (typeof caches !== 'undefined') {
    try {
      await caches.delete(stagingCacheNameFor(modelId));
    } catch { /* ignore */ }
  }
}

export async function cleanupAllStagedModelStorage() {
  if (opfsAvailable()) {
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(STAGING_DISK_DIR, { recursive: true });
    } catch { /* not present */ }
  }
  if (typeof caches !== 'undefined') {
    try {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => k.startsWith(STAGING_CACHE_PREFIX)).map((k) => caches.delete(k))
      );
    } catch { /* ignore */ }
  }
}
