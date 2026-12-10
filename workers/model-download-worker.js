/**
 * Dedicated Independent Model Download & Integrity Worker (Model Manager V2)
 *
 * Strictly enforces: Download != Install Runtime != Load Model != Generate Audio.
 * - NEVER initializes WebGPU, ONNX Runtime, or any AI inference session.
 * - Uses OPFS `createSyncAccessHandle()` inside a Worker for zero-RAM streaming writes.
 * - Handles per-component download, resume, cancel (AbortController), inspect,
 *   deep verification, and independent per-file deletion.
 */

import {
  CACHE_NAMES,
  HF_OMNIVOICE_BASE,
  getModelSpec,
  getComponentFiles,
  getAllPossibleComponentUrls,
} from '../js/model-registry.js';
import {
  downloadFileToStorage,
  fetchAndCacheManifestJson,
  readCachedManifestJson,
  inspectFileDetailed,
  inspectManifestCacheFile,
  verifyStoredFile,
  expectedBinSizeFromManifest,
  deleteDiskUrls,
  deleteCacheUrls,
  deleteManifestUrls,
  headSize,
} from './model-files.js';

const activeControllers = new Map();

function postErr(requestId, modelId, err) {
  postMessage({
    type: 'error',
    requestId,
    modelId,
    code: err?.code || (err?.name === 'AbortError' ? 'aborted' : 'download-failed'),
    status: err?.status || null,
    message: err?.message || String(err),
  });
}

async function resolveFilesForComponent(modelId, packageKey, { allowFetchManifests = false, signal = null, storedMeta = null } = {}) {
  let shardNames = storedMeta?.onnxShards || [];
  let files = getComponentFiles(modelId, packageKey, shardNames);

  if (modelId === 'omnivoice-core' && packageKey === 'onnx') {
    const manFile = files.find((f) => f.expandsShards);
    if (manFile) {
      let parsed = await readCachedManifestJson(manFile.url);
      if (!parsed && allowFetchManifests) {
        parsed = await fetchAndCacheManifestJson(manFile.url, { signal });
      }
      if (Array.isArray(parsed) && parsed.length > 0) {
        shardNames = parsed;
        files = getComponentFiles(modelId, packageKey, shardNames);
      }
    }
  }

  const manifestSizes = {};
  for (const f of files) {
    if (f.jsonType === 'engine-manifest' && f.url) {
      let man = await readCachedManifestJson(f.url);
      if (!man && allowFetchManifests) {
        man = await fetchAndCacheManifestJson(f.url, { signal });
      }
      if (man) {
        manifestSizes[f.id] = expectedBinSizeFromManifest(man);
      }
    }
  }

  const enriched = files.map((f) => {
    const savedSize = storedMeta?.fileSizes?.[f.id] || 0;
    const fromMan = f.manifestFileId ? manifestSizes[f.manifestFileId] || 0 : 0;
    return {
      ...f,
      resolvedSize: fromMan || savedSize || f.expectedBytes || 0,
    };
  });

  return { files: enriched, shardNames };
}

async function handleDownloadComponent({ requestId, modelId, packageKey, lowMemory = false, storedMeta = null }) {
  const spec = getModelSpec(modelId);
  if (!spec) throw new Error(`Komponen model tidak dikenal: ${modelId}`);

  if (activeControllers.has(modelId)) {
    activeControllers.get(modelId).abort();
    activeControllers.delete(modelId);
  }
  const controller = new AbortController();
  activeControllers.set(modelId, controller);
  const { signal } = controller;

  const maxConnections = lowMemory ? 2 : 6;

  try {
    postMessage({
      type: 'progress',
      requestId,
      modelId,
      stage: 'preparing',
      loadedBytes: 0,
      totalBytes: spec.estimatedBytes,
      percent: 0,
      detail: 'Memeriksa manifest & ukuran file aktual...',
    });

    const initialFiles = getComponentFiles(modelId, packageKey, storedMeta?.onnxShards || []);
    const manifestFiles = initialFiles.filter((f) => f.storage === 'manifest-cache');
    for (const mf of manifestFiles) {
      if (signal.aborted) throw Object.assign(new Error('Dibatalkan'), { name: 'AbortError', code: 'aborted' });
      postMessage({
        type: 'progress',
        requestId,
        modelId,
        stage: 'downloading',
        loadedBytes: 0,
        totalBytes: spec.estimatedBytes,
        percent: 1,
        detail: `Mengunduh manifest ${mf.name}...`,
      });
      await fetchAndCacheManifestJson(mf.url, { signal });
    }

    const { files, shardNames } = await resolveFilesForComponent(modelId, packageKey, {
      allowFetchManifests: true,
      signal,
      storedMeta,
    });

    const fileSizes = { ...(storedMeta?.fileSizes || {}) };
    const inspections = [];
    for (const f of files) {
      if (signal.aborted) throw Object.assign(new Error('Dibatalkan'), { name: 'AbortError', code: 'aborted' });
      if (f.storage === 'manifest-cache') {
        const info = await inspectManifestCacheFile(f.url);
        fileSizes[f.id] = info.actualBytes;
        inspections.push({ file: f, info });
      } else {
        const cache = typeof caches !== 'undefined' && f.cacheName ? await caches.open(f.cacheName) : null;
        let expSize = f.resolvedSize || 0;
        if (!expSize) {
          expSize = await headSize(f.url, { signal }).catch(() => 0);
        }
        const info = await inspectFileDetailed(cache, f.url, { allowNetwork: false, expectedSize: expSize });
        const finalSize = expSize || info.expectedBytes || info.actualBytes || 0;
        if (finalSize > 0) fileSizes[f.id] = finalSize;
        inspections.push({ file: f, info: { ...info, expectedBytes: finalSize } });
      }
    }

    let totalBytes = inspections.reduce((s, x) => s + (x.info.expectedBytes || x.info.actualBytes || 0), 0);
    if (totalBytes <= 0) totalBytes = spec.estimatedBytes;

    let loadedBytes = inspections.reduce((s, x) => s + (x.info.verifiedBytes || 0), 0);
    let lastPost = 0;

    const emitProgress = (detail, currentFile, fileIndex, force = false) => {
      const now = performance.now();
      if (!force && now - lastPost < 200) return;
      lastPost = now;
      const clampedLoaded = Math.max(0, Math.min(loadedBytes, totalBytes));
      const pct = totalBytes > 0 ? Math.min(99, Math.floor((clampedLoaded / totalBytes) * 100)) : 0;
      postMessage({
        type: 'progress',
        requestId,
        modelId,
        stage: 'downloading',
        loadedBytes: clampedLoaded,
        totalBytes,
        percent: pct,
        currentFile,
        fileIndex,
        fileCount: files.length,
        detail,
      });
    };

    emitProgress('Memulai unduhan ke penyimpanan browser...', '', 0, true);

    for (let idx = 0; idx < inspections.length; idx++) {
      if (signal.aborted) throw Object.assign(new Error('Dibatalkan'), { name: 'AbortError', code: 'aborted' });
      const { file, info } = inspections[idx];

      if (file.storage === 'manifest-cache') {
        if (!info.complete) {
          await fetchAndCacheManifestJson(file.url, { signal, forceRefresh: true });
        }
        continue;
      }

      if (info.complete) continue;

      const fileLabel = file.name;
      emitProgress(
        `Mengunduh ${fileLabel} (${idx + 1}/${inspections.length})...`,
        fileLabel,
        idx + 1,
        true
      );

      const res = await downloadFileToStorage(file.cacheName || CACHE_NAMES.OMNIVOICE, file.url, {
        preferDisk: file.storage === 'opfs-or-cache',
        expectedSize: info.expectedBytes || 0,
        maxConnections,
        signal,
        onBytes: (delta) => {
          loadedBytes = Math.max(0, loadedBytes + delta);
          emitProgress(`Mengunduh ${fileLabel} (${idx + 1}/${inspections.length})...`, fileLabel, idx + 1, false);
        },
      });

      if (res.size > 0) fileSizes[file.id] = res.size;
    }

    postMessage({
      type: 'progress',
      requestId,
      modelId,
      stage: 'verifying',
      loadedBytes: totalBytes,
      totalBytes,
      percent: 99,
      detail: 'Memverifikasi integritas file yang tersimpan...',
    });

    const report = await runInspectOrVerify(modelId, packageKey, {
      deepVerify: true,
      storedMeta: { ...(storedMeta || {}), onnxShards: shardNames, fileSizes },
    });

    if (!report.verified) {
      throw Object.assign(
        new Error(report.reason || 'Verifikasi integritas model gagal setelah unduhan.'),
        { code: 'verify-failed' }
      );
    }

    postMessage({
      type: 'download-complete',
      requestId,
      modelId,
      packageKey,
      onnxShards: shardNames,
      fileSizes,
      report,
    });
  } finally {
    if (activeControllers.get(modelId) === controller) {
      activeControllers.delete(modelId);
    }
  }
}

async function runInspectOrVerify(modelId, packageKey, { deepVerify = false, storedMeta = null } = {}) {
  const { files, shardNames } = await resolveFilesForComponent(modelId, packageKey, {
    allowFetchManifests: false,
    storedMeta,
  });

  const missingShardManifest =
    modelId === 'omnivoice-core' &&
    packageKey === 'onnx' &&
    shardNames.length === 0;

  const fileReports = [];
  let totalExpected = 0;
  let totalVerified = 0;
  let completeCount = 0;
  let anyStored = false;
  let anyCorrupted = false;
  let firstError = null;
  const storagesUsed = new Set();

  for (const f of files) {
    let rep;
    if (f.storage === 'manifest-cache') {
      rep = deepVerify
        ? await verifyStoredFile(null, f.url, {
            kind: 'json',
            jsonType: f.jsonType,
            expectedMinBytes: f.expectedMinBytes || 10,
          })
        : await inspectManifestCacheFile(f.url);
    } else {
      const cache = typeof caches !== 'undefined' && f.cacheName ? await caches.open(f.cacheName) : null;
      rep = deepVerify
        ? await verifyStoredFile(cache, f.url, {
            kind: f.kind,
            jsonType: f.jsonType,
            expectedMinBytes: f.expectedMinBytes || 1,
            expectedSize: f.resolvedSize || 0,
          })
        : await inspectFileDetailed(cache, f.url, {
            allowNetwork: false,
            expectedSize: f.resolvedSize || 0,
          });
    }

    const exp = rep.expectedBytes || f.resolvedSize || 0;
    const ver = rep.verifiedBytes || 0;
    totalExpected += exp;
    totalVerified += ver;

    const ok = deepVerify ? !!rep.verified : !!rep.complete;
    if (ok) completeCount++;
    if (ver > 0 || rep.actualBytes > 0) anyStored = true;
    if (rep.corrupted) {
      anyCorrupted = true;
      if (!firstError) firstError = rep.reason;
    }
    if (rep.storage && rep.storage !== 'none') storagesUsed.add(rep.storage);

    fileReports.push({
      id: f.id,
      name: f.name,
      storage: rep.storage || 'none',
      expectedBytes: exp,
      actualBytes: rep.actualBytes || 0,
      verifiedBytes: ver,
      totalParts: rep.totalParts || 0,
      doneParts: rep.doneParts || 0,
      missingParts: rep.missingParts || 0,
      complete: !!rep.complete,
      verified: deepVerify ? !!rep.verified : !!rep.complete,
      corrupted: !!rep.corrupted,
      reason: rep.reason || null,
    });
  }

  const allComplete = !missingShardManifest && files.length > 0 && completeCount === files.length;
  return {
    modelId,
    packageKey,
    allComplete,
    verified: deepVerify ? allComplete && !anyCorrupted : allComplete && !!storedMeta?.verifiedAt,
    anyStored,
    anyCorrupted,
    expectedBytes: totalExpected,
    verifiedBytes: totalVerified,
    fileCount: files.length,
    completeFiles: completeCount,
    storages: [...storagesUsed],
    onnxShards: shardNames,
    files: fileReports,
    reason: firstError || (missingShardManifest && anyStored ? 'Manifest shard ONNX belum tersedia' : null),
  };
}

async function handleDeleteComponent({ requestId, modelId, storedMeta = null }) {
  if (activeControllers.has(modelId)) {
    activeControllers.get(modelId).abort();
    activeControllers.delete(modelId);
  }

  await new Promise((r) => setTimeout(r, 150));

  const shardNames = [...(storedMeta?.onnxShards || [])];
  if (modelId === 'omnivoice-core' && shardNames.length === 0) {
    const cachedShards = await readCachedManifestJson(`${HF_OMNIVOICE_BASE}/omnivoice-main-manifest.json`);
    if (Array.isArray(cachedShards)) shardNames.push(...cachedShards);
  }

  const { opfsUrls, cacheEntries, manifestUrls } = getAllPossibleComponentUrls(modelId, shardNames);

  const removedDisk = await deleteDiskUrls(opfsUrls);
  const removedManifests = await deleteManifestUrls(manifestUrls);

  const byCache = new Map();
  for (const { cacheName, url } of cacheEntries) {
    if (!byCache.has(cacheName)) byCache.set(cacheName, []);
    byCache.get(cacheName).push(url);
  }
  let removedCache = 0;
  for (const [cacheName, urls] of byCache.entries()) {
    removedCache += await deleteCacheUrls(cacheName, urls);
  }

  postMessage({
    type: 'delete-complete',
    requestId,
    modelId,
    removedDisk,
    removedCache,
    removedManifests,
  });
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (!msg) return;

  if (msg.type === 'cancel') {
    const ctrl = activeControllers.get(msg.modelId);
    if (ctrl) {
      ctrl.abort();
      activeControllers.delete(msg.modelId);
    }
    postMessage({ type: 'cancelled', modelId: msg.modelId });
    return;
  }

  try {
    if (msg.type === 'download-component') {
      await handleDownloadComponent(msg);
    } else if (msg.type === 'inspect-component') {
      const report = await runInspectOrVerify(msg.modelId, msg.packageKey, {
        deepVerify: false,
        storedMeta: msg.storedMeta,
      });
      postMessage({ type: 'inspect-result', requestId: msg.requestId, modelId: msg.modelId, report });
    } else if (msg.type === 'verify-component') {
      const report = await runInspectOrVerify(msg.modelId, msg.packageKey, {
        deepVerify: true,
        storedMeta: msg.storedMeta,
      });
      postMessage({ type: 'verify-result', requestId: msg.requestId, modelId: msg.modelId, report });
    } else if (msg.type === 'delete-component') {
      await handleDeleteComponent(msg);
    }
  } catch (err) {
    postErr(msg.requestId, msg.modelId, err);
  }
};
