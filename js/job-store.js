/**
 * Disk-Backed Long-Form Job Store & RTF Telemetry (V3)
 *
 * Keeps main-thread RAM < 30 MB even on 5,000–10,000 word scripts by writing
 * each finished chunk immediately as compact Int16 PCM to OPFS (`studio-jobs/<jobId>/`)
 * with automatic IndexedDB fallback (`job_chunks` store).
 *
 * Also supports:
 *  - Persistent Stop / Resume across screen lock, cancel, or Safari tab reload
 *  - Streaming incremental waveform peaks & median RMS loudness leveling metadata
 *  - Historical median RTF (Real-Time Factor) ETA estimation (adapted from VideoPlayer mobile.js)
 */

import {
  openDataDb,
  txRun,
  STORE_JOB_RUNS,
  STORE_JOB_CHUNKS,
  STORE_JOB_TOKENS,
  float32ToInt16,
} from './storage-db.js';

const OPFS_JOBS_DIR = 'studio-jobs';
const RTF_LOG_KEY = 'ai_voice_studio_rtf_log_v3';

function hasOpfsWritable() {
  return !!(
    typeof navigator !== 'undefined' &&
    navigator.storage &&
    typeof navigator.storage.getDirectory === 'function' &&
    typeof FileSystemFileHandle !== 'undefined' &&
    typeof FileSystemFileHandle.prototype.createWritable === 'function'
  );
}

async function getJobOpfsDir(jobId, create = false) {
  const root = await navigator.storage.getDirectory();
  const base = await root.getDirectoryHandle(OPFS_JOBS_DIR, { create });
  return await base.getDirectoryHandle(jobId, { create });
}

function chunkFileName(idx) {
  return `chunk_${String(idx).padStart(4, '0')}.i16`;
}

/** Compute active RMS & peak directly on Int16Array (ignores silent frames < -45 dBFS). */
export function measureInt16Stats(pcm16, sampleRate = 24000) {
  const frame = Math.max(1, Math.round(sampleRate * 0.02));
  const minSq = 10 ** (-45 / 10);
  let activeSum = 0;
  let activeCount = 0;
  let maxAbs = 0;

  for (let i = 0; i < pcm16.length; i += frame) {
    const end = Math.min(pcm16.length, i + frame);
    let fSum = 0;
    for (let j = i; j < end; j++) {
      const v = pcm16[j] / 32768;
      const a = Math.abs(v);
      if (a > maxAbs) maxAbs = a;
      fSum += v * v;
    }
    const meanSq = fSum / Math.max(1, end - i);
    if (meanSq >= minSq) {
      activeSum += meanSq;
      activeCount++;
    }
  }
  const rms = activeCount > 0 ? Math.sqrt(activeSum / activeCount) : 0;
  return { rms, peak: maxAbs };
}

/** Compute lightweight 16-bucket local peak summary for a single chunk. */
export function computeChunkSummaryPeaks(pcm16, buckets = 16) {
  const out = new Float32Array(buckets);
  if (!pcm16 || pcm16.length === 0) return out;
  const step = Math.max(1, Math.floor(pcm16.length / buckets));
  for (let b = 0; b < buckets; b++) {
    let pk = 0;
    const s = b * step;
    const e = Math.min(pcm16.length, s + step);
    for (let i = s; i < e; i++) {
      const a = Math.abs(pcm16[i]) / 32768;
      if (a > pk) pk = a;
    }
    out[b] = pk;
  }
  return out;
}

/** Merge per-chunk summary peaks into a normalized 72-bar global waveform without reading audio back! */
export function mergeSummaryPeaks(chunkMetaList, barCount = 72) {
  const all = [];
  for (const m of chunkMetaList) {
    if (m?.peaks && m.peaks.length) {
      for (let i = 0; i < m.peaks.length; i++) all.push(m.peaks[i]);
    }
  }
  const out = new Float32Array(barCount);
  if (all.length === 0) return out;
  let maxPk = 0.001;
  for (let i = 0; i < barCount; i++) {
    const s = Math.floor((i * all.length) / barCount);
    const e = Math.max(s + 1, Math.floor(((i + 1) * all.length) / barCount));
    let pk = 0;
    for (let j = s; j < Math.min(all.length, e); j++) {
      if (all[j] > pk) pk = all[j];
    }
    out[i] = pk;
    if (pk > maxPk) maxPk = pk;
  }
  for (let i = 0; i < barCount; i++) out[i] /= maxPk;
  return out;
}

/**
 * Compute per-chunk safe loudness gains from metadata alone (no PCM needed in RAM!).
 */
export function computeLevelingGains(chunkMetaList) {
  if (!chunkMetaList || chunkMetaList.length <= 1) {
    return (chunkMetaList || []).map(() => 1.0);
  }
  const valid = chunkMetaList.map((m) => m.rms || 0).filter((r) => r > 1e-4).sort((a, b) => a - b);
  if (valid.length === 0) return chunkMetaList.map(() => 1.0);
  const targetRms = valid[Math.floor(valid.length / 2)];
  return chunkMetaList.map((m) => {
    const r = m.rms || 0;
    const pk = m.peak || 0;
    if (r < 1e-4) return 1.0;
    const desired = Math.min(1.55, Math.max(0.65, targetRms / r));
    const safe = pk > 0 ? Math.min(desired, 0.92 / pk) : desired;
    return Math.abs(safe - 1) < 0.04 ? 1.0 : safe;
  });
}

// ─── Chunk Read / Write (OPFS primary, IndexedDB fallback) ──────────────────

export async function writeJobChunk(jobId, chunkIndex, pcmOrInt16, meta = {}) {
  const pcm16 = pcmOrInt16 instanceof Int16Array ? pcmOrInt16 : float32ToInt16(pcmOrInt16);
  const sampleRate = meta.sampleRate || 24000;
  // v3.8.0: Reuse worker-computed RMS/peak/peaks when provided (0 ms main-thread PCM scan)
  const hasWorkerStats = typeof meta.rms === 'number' && typeof meta.peak === 'number' && Array.isArray(meta.peaks) && meta.peaks.length > 0;
  const stats = hasWorkerStats ? { rms: meta.rms, peak: meta.peak } : measureInt16Stats(pcm16, sampleRate);
  const peaks = hasWorkerStats ? meta.peaks : Array.from(computeChunkSummaryPeaks(pcm16, 16));

  let storage = 'idb';
  if (hasOpfsWritable()) {
    try {
      const dir = await getJobOpfsDir(jobId, true);
      const fh = await dir.getFileHandle(chunkFileName(chunkIndex), { create: true });
      const writable = await fh.createWritable();
      await writable.write(new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength));
      await writable.close();
      storage = 'opfs';
    } catch {
      storage = 'idb';
    }
  }

  if (storage === 'idb') {
    const key = `${jobId}:${chunkIndex}`;
    await txRun(STORE_JOB_CHUNKS, 'readwrite', (store) =>
      store.put({ key, jobId, chunkIndex, pcm16 })
    );
  }

  return {
    index: chunkIndex,
    samples: pcm16.length,
    sampleRate,
    duration: pcm16.length / sampleRate,
    pauseBeforeMs: meta.pauseBeforeMs || 0,
    pauseAfterMs: meta.pauseAfterMs ?? 250,
    crossfadeMs: meta.crossfadeMs || 0,
    boundary: meta.boundary || 'sentence',
    rms: stats.rms,
    peak: stats.peak,
    peaks,
    storage,
  };
}

export async function readJobChunk(jobId, chunkIndex, storageHint = null) {
  if (storageHint !== 'idb' && navigator?.storage?.getDirectory) {
    try {
      const dir = await getJobOpfsDir(jobId, false);
      const fh = await dir.getFileHandle(chunkFileName(chunkIndex));
      const file = await fh.getFile();
      const buf = await file.arrayBuffer();
      return new Int16Array(buf);
    } catch { /* fallback to IDB */ }
  }

  try {
    const db = await openDataDb();
    const rec = await new Promise((resolve) => {
      const tx = db.transaction(STORE_JOB_CHUNKS, 'readonly');
      const req = tx.objectStore(STORE_JOB_CHUNKS).get(`${jobId}:${chunkIndex}`);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
    if (rec?.pcm16) return rec.pcm16 instanceof Int16Array ? rec.pcm16 : new Int16Array(rec.pcm16);
  } catch { /* ignore */ }
  return null;
}

// ─── O(1) Per-Chunk Diffusion Token Checkpoints (BUG-08) ────────────────────

export async function writeJobToken(jobId, chunkIndex, tokenData) {
  const key = `${jobId}:${chunkIndex}`;
  const tokensCopy = tokenData.tokens instanceof Int32Array ? new Int32Array(tokenData.tokens) : new Int32Array(tokenData.tokens || []);
  await txRun(STORE_JOB_TOKENS, 'readwrite', (store) =>
    store.put({
      key,
      jobId,
      chunkIndex,
      tokens: tokensCopy,
      tokenCount: tokenData.tokenCount,
      leadMs: tokenData.leadMs ?? 120,
      trailMs: tokenData.trailMs ?? 180,
    })
  );
}

export async function readAllJobTokens(jobId) {
  const out = {};
  try {
    const db = await openDataDb();
    await new Promise((resolve) => {
      const tx = db.transaction(STORE_JOB_TOKENS, 'readonly');
      const st = tx.objectStore(STORE_JOB_TOKENS);
      const req = st.indexNames.contains('by_jobId') && typeof IDBKeyRange !== 'undefined'
        ? st.index('by_jobId').openCursor(IDBKeyRange.only(jobId))
        : st.openCursor();
      req.onsuccess = (e) => {
        const c = e.target.result;
        if (!c) { resolve(); return; }
        const v = c.value;
        if (v?.jobId === jobId && v.tokens) {
          out[v.chunkIndex] = {
            tokens: v.tokens instanceof Int32Array ? v.tokens : new Int32Array(v.tokens),
            tokenCount: v.tokenCount,
            leadMs: v.leadMs ?? 120,
            trailMs: v.trailMs ?? 180,
          };
        }
        c.continue();
      };
      req.onerror = () => resolve();
    });
  } catch { /* ignore */ }
  return out;
}

export async function deleteJobToken(jobId, chunkIndex) {
  try {
    await txRun(STORE_JOB_TOKENS, 'readwrite', (store) => store.delete(`${jobId}:${chunkIndex}`));
  } catch { /* ignore */ }
}

// ─── Persistent Job Checkpoints (Stop / Resume) ─────────────────────────────

export async function saveJobCheckpoint(jobRecord) {
  const rec = { ...jobRecord, updatedAt: Date.now() };
  await txRun(STORE_JOB_RUNS, 'readwrite', (store) => store.put(rec));
  return rec;
}

export async function getJobRunById(jobId) {
  if (!jobId) return null;
  try {
    const db = await openDataDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_JOB_RUNS, 'readonly');
      const req = tx.objectStore(STORE_JOB_RUNS).get(jobId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function getLatestIncompleteJob({ excludeIds = null } = {}) {
  try {
    const excluded = excludeIds ? new Set(excludeIds) : null;
    const db = await openDataDb();
    const all = await new Promise((resolve) => {
      const tx = db.transaction(STORE_JOB_RUNS, 'readonly');
      const req = tx.objectStore(STORE_JOB_RUNS).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    const incomplete = all
      .filter((j) => j.status === 'paused' || j.status === 'running')
      .filter((j) => !excluded || !excluded.has(j.id))
      .filter((j) => {
        const decodedDone = j.completedChunks?.length || 0;
        const tokenDone = Array.isArray(j.completedTokenIndices)
          ? j.completedTokenIndices.length
          : j.completedTokens
          ? Object.keys(j.completedTokens).length
          : 0;
        const total = j.totalChunks || 0;
        // F-19: Include decodedDone === total when status is still paused/running (crash during 99% WAV assembly)
        return total > 0 && (decodedDone > 0 || tokenDone > 0) && decodedDone <= total;
      })
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return incomplete[0] || null;
  } catch {
    return null;
  }
}

export async function deleteJobData(jobId) {
  if (!jobId) return;
  // 1. Delete OPFS folder if present
  try {
    if (navigator?.storage?.getDirectory) {
      const root = await navigator.storage.getDirectory();
      const base = await root.getDirectoryHandle(OPFS_JOBS_DIR, { create: false });
      await base.removeEntry(jobId, { recursive: true });
    }
  } catch { /* ignore */ }

  // 2. Delete IndexedDB job record, chunks, & per-chunk token checkpoints
  try {
    const db = await openDataDb();
    await new Promise((resolve) => {
      const tx = db.transaction([STORE_JOB_RUNS, STORE_JOB_CHUNKS, STORE_JOB_TOKENS], 'readwrite');
      tx.objectStore(STORE_JOB_RUNS).delete(jobId);
      for (const sName of [STORE_JOB_CHUNKS, STORE_JOB_TOKENS]) {
        const st = tx.objectStore(sName);
        const useIndex = st.indexNames.contains('by_jobId') && typeof IDBKeyRange !== 'undefined';
        const cursorReq = useIndex
          ? st.index('by_jobId').openCursor(IDBKeyRange.only(jobId))
          : st.openCursor();
        cursorReq.onsuccess = (e) => {
          const c = e.target.result;
          if (!c) return;
          if (useIndex || c.value?.jobId === jobId) c.delete();
          c.continue();
        };
      }
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch { /* ignore */ }
}

/** Clean up old completed temp jobs AND orphan OPFS/IDB job folders (F-19). */
export async function pruneStaleJobStores(keepJobIds = null) {
  try {
    const keepSet = new Set(
      typeof keepJobIds === 'string'
        ? [keepJobIds]
        : keepJobIds && typeof keepJobIds[Symbol.iterator] === 'function'
        ? [...keepJobIds].filter(Boolean)
        : []
    );
    const db = await openDataDb();
    const all = await new Promise((resolve) => {
      const tx = db.transaction(STORE_JOB_RUNS, 'readonly');
      const req = tx.objectStore(STORE_JOB_RUNS).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    const now = Date.now();
    const liveIds = new Set(keepSet);
    for (const j of all) {
      if (keepSet.has(j.id)) {
        liveIds.add(j.id);
        continue;
      }
      if (j.status === 'done' || now - (j.updatedAt || 0) > 7 * 24 * 3600 * 1000) {
        await deleteJobData(j.id);
      } else {
        liveIds.add(j.id);
      }
    }

    // F-19: Sweep orphaned OPFS `studio-jobs/<id>` folders with no live `job_runs` entry
    if (navigator?.storage?.getDirectory) {
      try {
        const root = await navigator.storage.getDirectory();
        const base = await root.getDirectoryHandle(OPFS_JOBS_DIR, { create: false });
        const orphanDirs = [];
        for await (const [name] of base.entries()) {
          if (!liveIds.has(name)) orphanDirs.push(name);
        }
        for (const name of orphanDirs) {
          await base.removeEntry(name, { recursive: true }).catch(() => {});
        }
      } catch { /* studio-jobs dir absent */ }
    }

    // F-19: Sweep orphaned IndexedDB `job_chunks` & `job_tokens` records whose jobId is no longer live
    await new Promise((resolve) => {
      const tx = db.transaction([STORE_JOB_CHUNKS, STORE_JOB_TOKENS], 'readwrite');
      for (const sName of [STORE_JOB_CHUNKS, STORE_JOB_TOKENS]) {
        const req = tx.objectStore(sName).openCursor();
        req.onsuccess = (e) => {
          const c = e.target.result;
          if (!c) return;
          if (c.value?.jobId && !liveIds.has(c.value.jobId)) c.delete();
          c.continue();
        };
      }
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  } catch { /* ignore */ }
}

// ─── Historical Median RTF & ETA Predictor (adapted from VideoPlayer mobile.js) ─

function loadRtfLog() {
  try {
    return JSON.parse(localStorage.getItem(RTF_LOG_KEY) || '[]');
  } catch {
    return [];
  }
}

export function recordRunRtf({ engine, numStep = 0, audioSec, wallMs }) {
  if (!(audioSec > 0.3) || !(wallMs > 50)) return;
  const rtf = wallMs / 1000 / audioSec;
  if (!Number.isFinite(rtf) || rtf <= 0 || rtf > 120) return;
  try {
    const log = loadRtfLog();
    log.push({ engine, numStep, rtf, ts: Date.now() });
    if (log.length > 40) log.splice(0, log.length - 40);
    localStorage.setItem(RTF_LOG_KEY, JSON.stringify(log));
  } catch { /* ignore */ }
}

export function getMedianRtf(engine, numStep = 0) {
  const log = loadRtfLog().filter((r) => r.engine === engine && (engine === 'arbo' || r.numStep === numStep));
  if (log.length === 0) return null;
  const vals = log.map((r) => r.rtf).sort((a, b) => a - b);
  const mid = Math.floor(vals.length / 2);
  return vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
}

export function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const s = Math.ceil(seconds);
  if (s < 60) return `±${s} dtk`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `±${m} mnt ${rem} dtk` : `±${m} mnt`;
}
