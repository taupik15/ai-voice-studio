/**
 * Dedicated Independent Model Download & Integrity Worker (Model Manager V2.1)
 *
 * Strictly enforces: Download != Install Runtime != Load Model != Generate Audio.
 * - NEVER initializes WebGPU, ONNX Runtime, or any AI inference session.
 * - Uses `manifestMinBytes` strictly as a LOWER BOUND (respecting 256-byte EOF alignment padding)
 *   and `serverSizes` strictly from real HTTP HEAD Content-Length / completed downloads.
 * - Serializes cancel -> resume / delete per modelId so OPFS SyncAccessHandles close cleanly
 *   with zero NoModificationAllowedError lock races on iPhone Safari.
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
  MAX_SHA256_BYTES,
  expectedBinSizeFromManifest,
  deleteDiskUrls,
  deleteCacheUrls,
  deleteManifestUrls,
  headSize,
  stagingCacheNameFor,
  commitStagedDiskFile,
  commitStagedCacheFile,
  commitStagedManifest,
  cleanupStagedModelStorage,
  cleanupAllStagedModelStorage,
} from './model-files.js';

const activeControllers = new Map(); // modelId -> AbortController
const activeTasks = new Map();       // modelId -> Promise (for clean handle close before resume/delete)

function postErr(requestId, modelId, err) {
  postMessage({
    type: 'error',
    requestId,
    modelId,
    code: err?.code || (err?.name === 'AbortError' ? 'aborted' : 'download-failed'),
    status: err?.status || null,
    serverSizes: err?.serverSizes || null,
    fileIntegrity: err?.fileIntegrity || null,
    message: err?.message || String(err),
  });
}

/**
 * Resolves component files with TWO distinct size metadata fields:
 *  - `minBytes`: tensor lower bound from manifest JSON or catalog `expectedMinBytes`
 *  - `serverSize`: exact remote byte size ONLY from server HEAD / completed transfer (`storedMeta.serverSizes`)
 */
async function resolveFilesForComponent(modelId, packageKey, { allowFetchManifests = false, signal = null, storedMeta = null, manifestCacheName = undefined } = {}) {
  const mOpts = manifestCacheName ? { cacheName: manifestCacheName } : {};
  let shardNames = storedMeta?.onnxShards || [];
  let files = getComponentFiles(modelId, packageKey, shardNames);

  if (modelId === 'omnivoice-core' && packageKey === 'onnx') {
    const manFile = files.find((f) => f.expandsShards);
    if (manFile) {
      let parsed = await readCachedManifestJson(manFile.url, mOpts);
      if (!parsed && allowFetchManifests) {
        parsed = await fetchAndCacheManifestJson(manFile.url, { signal, ...mOpts });
      }
      if (Array.isArray(parsed) && parsed.length > 0) {
        shardNames = parsed;
        files = getComponentFiles(modelId, packageKey, shardNames);
      }
    }
  }

  const manifestMinSizes = {};
  for (const f of files) {
    if (f.jsonType === 'engine-manifest' && f.url) {
      let man = await readCachedManifestJson(f.url, mOpts);
      if (!man && allowFetchManifests) {
        man = await fetchAndCacheManifestJson(f.url, { signal, ...mOpts });
      }
      if (man) {
        manifestMinSizes[f.id] = expectedBinSizeFromManifest(man);
      }
    }
  }

  const enriched = files.map((f) => {
    const fromManMin = f.manifestFileId ? manifestMinSizes[f.manifestFileId] || 0 : 0;
    const minBytes = Math.max(fromManMin, f.expectedMinBytes || 0);
    // ONLY trust authoritative serverSizes (never legacy manifest-derived fileSizes!)
    const serverSize = storedMeta?.serverSizes?.[f.id] || 0;
    return {
      ...f,
      minBytes,
      serverSize,
    };
  });

  return { files: enriched, shardNames };
}

async function handleDownloadComponent({ requestId, modelId, packageKey, lowMemory = false, storedMeta = null }) {
  const spec = getModelSpec(modelId);
  if (!spec) throw new Error(`Komponen model tidak dikenal: ${modelId}`);

  // If a prior download for this modelId is still winding down, abort it and wait for handles to close!
  if (activeControllers.has(modelId)) {
    activeControllers.get(modelId).abort();
    activeControllers.delete(modelId);
  }
  if (activeTasks.has(modelId)) {
    await activeTasks.get(modelId).catch(() => {});
  }

  const controller = new AbortController();
  activeControllers.set(modelId, controller);
  const { signal } = controller;

  const maxConnections = lowMemory ? 2 : 6;

  const taskPromise = (async () => {
    const serverSizes = { ...(storedMeta?.serverSizes || {}) };
    try {
      postMessage({
        type: 'progress',
        requestId,
        modelId,
        stage: 'preparing',
        loadedBytes: 0,
        totalBytes: spec.estimatedBytes,
        percent: 0,
        detail: 'Memeriksa manifest & status file lokal...',
      });

      // Step 1: Ensure JSON manifests are cached locally
      const initialFiles = getComponentFiles(modelId, packageKey, storedMeta?.onnxShards || []);
      const manifestFiles = initialFiles.filter((f) => f.storage === 'manifest-cache');
      for (const mf of manifestFiles) {
        if (signal.aborted) throw Object.assign(new Error('Dibatalkan'), { name: 'AbortError', code: 'aborted' });
        const existingMan = await inspectManifestCacheFile(mf.url);
        if (!existingMan.complete) {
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
      }

      // Step 2: Resolve complete file list with minBytes (tensor floor) & authoritative serverSizes
      const { files, shardNames } = await resolveFilesForComponent(modelId, packageKey, {
        allowFetchManifests: true,
        signal,
        storedMeta,
      });

      // Step 3: Inspect every file locally first.
      //  - If already complete & >= minBytes: DO NOT re-download! Preserve its actual size!
      //  - If incomplete/missing: fetch real HTTP HEAD Content-Length so resume/download uses exact server size!
      Object.assign(serverSizes, storedMeta?.serverSizes || {});
      const inspections = [];

      for (const f of files) {
        if (signal.aborted) throw Object.assign(new Error('Dibatalkan'), { name: 'AbortError', code: 'aborted' });
        if (f.storage === 'manifest-cache') {
          const info = await inspectManifestCacheFile(f.url);
          if (info.actualBytes > 0) serverSizes[f.id] = info.actualBytes;
          inspections.push({ file: f, info, targetExactSize: info.actualBytes || 0 });
        } else {
          const cache = typeof caches !== 'undefined' && f.cacheName ? await caches.open(f.cacheName) : null;

          // First inspect locally using ONLY minBytes (so valid v1 padded files are immediately recognized as complete!)
          let info = await inspectFileDetailed(cache, f.url, {
            allowNetwork: false,
            exactSize: 0,
            minBytes: f.minBytes,
          });

          if (info.complete) {
            if (info.actualBytes > 0) serverSizes[f.id] = info.actualBytes;
            inspections.push({ file: f, info, targetExactSize: info.actualBytes || 0 });
          } else {
            // Incomplete or missing -> ask server for exact Content-Length for accurate chunk resume
            let exactServerSize = f.serverSize || 0;
            const headLen = await headSize(f.url, { signal }).catch(() => 0);
            if (headLen > 0) {
              exactServerSize = headLen;
              serverSizes[f.id] = headLen;
            }
            if (exactServerSize > 0) {
              info = await inspectFileDetailed(cache, f.url, {
                allowNetwork: false,
                exactSize: exactServerSize,
                minBytes: f.minBytes,
              });
            }
            const displaySize = exactServerSize || info.expectedBytes || f.minBytes || 0;
            inspections.push({
              file: f,
              info: { ...info, expectedBytes: displaySize },
              targetExactSize: exactServerSize,
            });
          }
        }
      }

      // Per-file loaded byte tracker (immune to drift across retries/resumes)
      const fileTotals = inspections.map((x) => x.info.expectedBytes || x.info.actualBytes || x.file.minBytes || 0);
      const fileLoaded = inspections.map((x) => (x.info.complete ? (x.info.actualBytes || x.info.verifiedBytes || 0) : (x.info.verifiedBytes || 0)));

      let totalBytes = fileTotals.reduce((a, b) => a + b, 0);
      if (totalBytes <= 0) totalBytes = spec.estimatedBytes;

      let lastPost = 0;
      const emitProgress = (detail, currentFile, fileIndex, force = false) => {
        const now = performance.now();
        if (!force && now - lastPost < 200) return;
        lastPost = now;
        const sumLoaded = fileLoaded.reduce((a, b) => a + b, 0);
        const clampedLoaded = Math.max(0, Math.min(sumLoaded, totalBytes));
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

      emitProgress('Memeriksa bagian yang perlu diunduh...', '', 0, true);

      // Step 4: Download ONLY missing/incomplete files (resuming existing chunks seamlessly)
      for (let idx = 0; idx < inspections.length; idx++) {
        if (signal.aborted) throw Object.assign(new Error('Dibatalkan'), { name: 'AbortError', code: 'aborted' });
        const { file, info, targetExactSize } = inspections[idx];

        if (file.storage === 'manifest-cache') {
          if (!info.complete) {
            await fetchAndCacheManifestJson(file.url, { signal, forceRefresh: true });
            const ref = await inspectManifestCacheFile(file.url);
            fileLoaded[idx] = ref.actualBytes;
            if (ref.actualBytes > 0) serverSizes[file.id] = ref.actualBytes;
          }
          continue;
        }

        if (info.complete) continue;

        const fileLabel = file.name;
        const resuming = info.verifiedBytes > 0;
        emitProgress(
          `${resuming ? 'Melanjutkan' : 'Mengunduh'} ${fileLabel} (${idx + 1}/${inspections.length})...`,
          fileLabel,
          idx + 1,
          true
        );

        const res = await downloadFileToStorage(file.cacheName || CACHE_NAMES.OMNIVOICE, file.url, {
          preferDisk: file.storage === 'opfs-or-cache',
          exactSize: targetExactSize,
          minBytes: file.minBytes,
          maxConnections,
          signal,
          onBytes: (delta) => {
            const cap = fileTotals[idx] > 0 ? fileTotals[idx] : Number.MAX_SAFE_INTEGER;
            fileLoaded[idx] = Math.min(cap, Math.max(0, fileLoaded[idx] + delta));
            emitProgress(
              `${resuming ? 'Melanjutkan' : 'Mengunduh'} ${fileLabel} (${idx + 1}/${inspections.length})...`,
              fileLabel,
              idx + 1,
              false
            );
          },
        });

        if (res.size > 0) {
          serverSizes[file.id] = res.size;
          fileLoaded[idx] = res.size;
          fileTotals[idx] = res.size;
          totalBytes = fileTotals.reduce((a, b) => a + b, 0);
        }
      }

      // Step 5: Automatic deep verification right after download completes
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
        storedMeta: { ...(storedMeta || {}), onnxShards: shardNames, serverSizes },
        signal,
      });

      if (!report.verified) {
        const failedIntegrity = {};
        for (const f of report.files || []) {
          failedIntegrity[f.id] = {
            integrityStatus: f.integrityStatus || null,
            sha256: f.sha256 || null,
            expectedSha256: f.expectedSha256 || null,
            sha256SkippedReason: f.sha256SkippedReason || null,
            reason: f.reason || null,
          };
        }
        throw Object.assign(
          new Error(report.reason || 'Verifikasi integritas model gagal setelah unduhan.'),
          { code: 'verify-failed', fileIntegrity: failedIntegrity }
        );
      }

      postMessage({
        type: 'download-complete',
        requestId,
        modelId,
        packageKey,
        onnxShards: shardNames,
        serverSizes,
        report,
      });
    } catch (err) {
      if (err && typeof err === 'object' && typeof serverSizes === 'object') {
        err.serverSizes = serverSizes;
      }
      throw err;
    } finally {
      if (activeControllers.get(modelId) === controller) {
        activeControllers.delete(modelId);
      }
    }
  })();

  activeTasks.set(modelId, taskPromise);
  try {
    await taskPromise;
  } finally {
    if (activeTasks.get(modelId) === taskPromise) {
      activeTasks.delete(modelId);
    }
  }
}

async function runInspectOrVerify(modelId, packageKey, { deepVerify = false, storedMeta = null, signal = null } = {}) {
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
    if (signal?.aborted) throw Object.assign(new Error('Dibatalkan'), { name: 'AbortError', code: 'aborted' });
    let rep;
    if (f.storage === 'manifest-cache') {
      rep = deepVerify
        ? await verifyStoredFile(null, f.url, {
            kind: 'json',
            jsonType: f.jsonType,
            expectedMinBytes: f.expectedMinBytes || 10,
            expectedSha256: f.sha256 || null,
            signal,
          })
        : await inspectManifestCacheFile(f.url);
    } else {
      const cache = typeof caches !== 'undefined' && f.cacheName ? await caches.open(f.cacheName) : null;
      rep = deepVerify
        ? await verifyStoredFile(cache, f.url, {
            kind: f.kind,
            jsonType: f.jsonType,
            expectedMinBytes: f.expectedMinBytes || 1,
            exactSize: f.serverSize || 0,
            minBytes: f.minBytes || 0,
            expectedSha256: f.sha256 || null,
            signal,
          })
        : await inspectFileDetailed(cache, f.url, {
            allowNetwork: false,
            exactSize: f.serverSize || 0,
            minBytes: f.minBytes || 0,
          });
    }

    const exp = rep.expectedBytes || f.serverSize || f.minBytes || rep.actualBytes || 0;
    const ver = rep.verifiedBytes || 0;
    totalExpected += exp;
    totalVerified += ver;

    const savedInt = storedMeta?.fileIntegrity?.[f.id] || null;
    // QA-02: Never let a previously detected SHA-256 mismatch revert to 'STORED'/usable after app restart!
    const persistedFail =
      !deepVerify &&
      (savedInt?.integrityStatus === 'sha256_mismatch' || savedInt?.integrityStatus === 'corrupted');
    const isCorrupted = !!rep.corrupted || persistedFail;
    const ok = (deepVerify ? !!rep.verified : !!rep.complete) && !isCorrupted;
    const effectiveReason = rep.reason || (persistedFail ? (savedInt?.reason || 'Checksum SHA-256 tidak cocok pada verifikasi sebelumnya') : null);

    if (ok) completeCount++;
    if (ver > 0 || rep.actualBytes > 0) anyStored = true;
    if (isCorrupted) anyCorrupted = true;
    if (!ok && !firstError) {
      firstError = `${f.name}: ${effectiveReason || 'belum lengkap di penyimpanan'}`;
    }
    if (rep.storage && rep.storage !== 'none') storagesUsed.add(rep.storage);

    let integrityStatus = rep.integrityStatus || null;
    if (!integrityStatus) {
      if (persistedFail) {
        integrityStatus = savedInt.integrityStatus;
      } else if (rep.corrupted) {
        integrityStatus = 'corrupted';
      } else if (!rep.complete) {
        integrityStatus = 'incomplete';
      } else if (savedInt?.integrityStatus) {
        integrityStatus = savedInt.integrityStatus;
      } else {
        // Honest status: if no official sha256 is pinned -> checksum_unavailable;
        // if sha256 IS pinned but deepVerify hasn't run yet -> size_structure_valid (NOT sha256_verified!).
        integrityStatus = f.sha256 ? 'size_structure_valid' : 'checksum_unavailable';
      }
    }

    fileReports.push({
      id: f.id,
      name: f.name,
      storage: rep.storage || 'none',
      expectedBytes: exp,
      actualBytes: rep.actualBytes || 0,
      verifiedBytes: ok ? ver : (isCorrupted ? 0 : ver),
      totalParts: rep.totalParts || 0,
      doneParts: rep.doneParts || 0,
      missingParts: rep.missingParts || 0,
      complete: ok && !!rep.complete,
      verified: deepVerify ? ok : (ok && !!storedMeta?.verifiedAt),
      corrupted: isCorrupted,
      sha256: rep.sha256 || savedInt?.sha256 || null,
      expectedSha256: f.sha256 || null,
      integrityStatus,
      sha256SkippedReason: rep.sha256SkippedReason || savedInt?.sha256SkippedReason || null,
      reason: effectiveReason,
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
    reason: allComplete
      ? null
      : firstError || (missingShardManifest && anyStored ? 'Manifest shard ONNX belum tersedia' : null),
  };
}

async function handleStageUpdateComponent({ requestId, modelId, packageKey, lowMemory = false }) {
  const spec = getModelSpec(modelId);
  if (!spec) throw new Error(`Komponen model tidak dikenal: ${modelId}`);

  if (activeControllers.has(modelId)) {
    throw Object.assign(new Error(`${spec.shortName} sudah sedang dalam proses unduhan atau pembaruan.`), { code: 'already-running' });
  }
  if (activeTasks.has(modelId)) {
    await activeTasks.get(modelId).catch(() => {});
  }

  const controller = new AbortController();
  activeControllers.set(modelId, controller);
  const { signal } = controller;

  const stagingId = modelId;
  const stCacheName = stagingCacheNameFor(modelId);
  const maxConnections = lowMemory ? 2 : 6;

  const taskPromise = (async () => {
    const serverSizes = {};
    const stagedStorageMap = {};
    try {
      await cleanupStagedModelStorage(modelId);

      postMessage({
        type: 'progress',
        requestId,
        modelId,
        stage: 'downloading',
        loadedBytes: 0,
        totalBytes: spec.estimatedBytes,
        percent: 0,
        detail: `Mengunduh pembaruan ${spec.shortName} v${spec.version} (model lama tetap aman)...`,
      });

      const initialFiles = getComponentFiles(modelId, packageKey, []);
      const manifestFiles = initialFiles.filter((f) => f.storage === 'manifest-cache');
      for (const mf of manifestFiles) {
        if (signal.aborted) throw Object.assign(new Error('Update dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });
        await fetchAndCacheManifestJson(mf.url, { signal, forceRefresh: true, cacheName: stCacheName });
        stagedStorageMap[mf.id] = 'manifest';
      }

      const { files, shardNames } = await resolveFilesForComponent(modelId, packageKey, {
        allowFetchManifests: true,
        signal,
        storedMeta: null,
        manifestCacheName: stCacheName,
      });

      const fileTotals = [];
      const targetSizes = [];
      for (const f of files) {
        if (signal.aborted) throw Object.assign(new Error('Update dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });
        if (f.storage === 'manifest-cache') {
          const info = await inspectManifestCacheFile(f.url, { cacheName: stCacheName });
          const sz = info.actualBytes || f.expectedMinBytes || 0;
          if (sz > 0) serverSizes[f.id] = sz;
          fileTotals.push(sz);
          targetSizes.push(sz);
        } else {
          const headLen = await headSize(f.url, { signal }).catch(() => 0);
          if (headLen > 0) serverSizes[f.id] = headLen;
          const sz = headLen || f.minBytes || 0;
          fileTotals.push(sz);
          targetSizes.push(headLen);
        }
      }

      const fileLoaded = files.map((f, idx) => (f.storage === 'manifest-cache' ? fileTotals[idx] : 0));
      let totalBytes = fileTotals.reduce((a, b) => a + b, 0) || spec.estimatedBytes;
      let lastPost = 0;

      const emitProgress = (stage, detail, currentFile = '', fileIndex = 0, force = false) => {
        const now = performance.now();
        if (!force && now - lastPost < 200) return;
        lastPost = now;
        const sumLoaded = fileLoaded.reduce((a, b) => a + b, 0);
        const clamped = Math.max(0, Math.min(sumLoaded, totalBytes));
        const pct = stage === 'verifying'
          ? 96
          : totalBytes > 0
          ? Math.min(95, Math.floor((clamped / totalBytes) * 95))
          : 0;
        postMessage({
          type: 'progress',
          requestId,
          modelId,
          stage,
          loadedBytes: clamped,
          totalBytes,
          percent: pct,
          currentFile,
          fileIndex,
          fileCount: files.length,
          detail,
        });
      };

      for (let idx = 0; idx < files.length; idx++) {
        if (signal.aborted) throw Object.assign(new Error('Update dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });
        const f = files[idx];
        if (f.storage === 'manifest-cache') continue;

        emitProgress('downloading', `Mengunduh pembaruan ${f.name} (${idx + 1}/${files.length})...`, f.name, idx + 1, true);
        const res = await downloadFileToStorage(stCacheName, f.url, {
          preferDisk: f.storage === 'opfs-or-cache',
          exactSize: targetSizes[idx] || 0,
          minBytes: f.minBytes,
          maxConnections,
          signal,
          stagingId,
          onBytes: (delta) => {
            const cap = fileTotals[idx] > 0 ? fileTotals[idx] : Number.MAX_SAFE_INTEGER;
            fileLoaded[idx] = Math.min(cap, Math.max(0, fileLoaded[idx] + delta));
            emitProgress('downloading', `Mengunduh pembaruan ${f.name} (${idx + 1}/${files.length})...`, f.name, idx + 1, false);
          },
        });
        stagedStorageMap[f.id] = res.storage;
        if (res.size > 0) {
          serverSizes[f.id] = res.size;
          fileLoaded[idx] = res.size;
          fileTotals[idx] = res.size;
          totalBytes = fileTotals.reduce((a, b) => a + b, 0) || spec.estimatedBytes;
        }
      }

      emitProgress('verifying', `Memverifikasi integritas pembaruan ${spec.shortName}...`, '', files.length, true);
      const stCache = typeof caches !== 'undefined' ? await caches.open(stCacheName) : null;
      const fileReports = [];
      let completeCount = 0;
      let anyCorrupted = false;
      let firstError = null;
      const storagesUsed = new Set();

      for (const f of files) {
        if (signal.aborted) throw Object.assign(new Error('Update dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });
        let rep;
        if (f.storage === 'manifest-cache') {
          rep = await verifyStoredFile(null, f.url, {
            kind: 'json',
            jsonType: f.jsonType,
            expectedMinBytes: f.expectedMinBytes || 10,
            expectedSha256: f.sha256 || null,
            manifestCacheName: stCacheName,
            signal,
          });
        } else {
          rep = await verifyStoredFile(stCache, f.url, {
            kind: f.kind,
            jsonType: f.jsonType,
            expectedMinBytes: f.expectedMinBytes || 1,
            exactSize: serverSizes[f.id] || 0,
            minBytes: f.minBytes || 0,
            expectedSha256: f.sha256 || null,
            stagingId,
            signal,
          });
        }
        const ok = !!rep.verified && !rep.corrupted;
        if (ok) completeCount++;
        if (rep.corrupted) anyCorrupted = true;
        if (!ok && !firstError) {
          firstError = `${f.name}: ${rep.reason || 'verifikasi pembaruan gagal'}`;
        }
        if (rep.storage && rep.storage !== 'none') storagesUsed.add(rep.storage);

        fileReports.push({
          id: f.id,
          name: f.name,
          storage: rep.storage || stagedStorageMap[f.id] || 'none',
          expectedBytes: rep.expectedBytes || serverSizes[f.id] || f.minBytes || 0,
          actualBytes: rep.actualBytes || 0,
          verifiedBytes: ok ? (rep.verifiedBytes || rep.actualBytes || 0) : 0,
          totalParts: rep.totalParts || 0,
          doneParts: rep.doneParts || 0,
          missingParts: rep.missingParts || 0,
          complete: ok,
          verified: ok,
          corrupted: !!rep.corrupted,
          sha256: rep.sha256 || null,
          expectedSha256: f.sha256 || null,
          integrityStatus: rep.integrityStatus || (ok ? 'size_structure_valid' : 'corrupted'),
          sha256SkippedReason: rep.sha256SkippedReason || null,
          reason: rep.reason || null,
        });
      }

      const allOk = files.length > 0 && completeCount === files.length && !anyCorrupted;
      if (!allOk) {
        throw Object.assign(
          new Error(firstError || 'Verifikasi integritas file pembaruan gagal. Model lama tetap dipertahankan.'),
          { code: 'verify-failed' }
        );
      }

      const report = {
        modelId,
        packageKey,
        allComplete: true,
        verified: true,
        anyStored: true,
        anyCorrupted: false,
        expectedBytes: totalBytes,
        verifiedBytes: fileReports.reduce((s, r) => s + (r.verifiedBytes || 0), 0),
        fileCount: files.length,
        completeFiles: completeCount,
        storages: [...storagesUsed],
        onnxShards: shardNames,
        files: fileReports,
        reason: null,
      };

      postMessage({
        type: 'stage-update-ready',
        requestId,
        modelId,
        packageKey,
        onnxShards: shardNames,
        serverSizes,
        stagedFiles: files.map((f) => ({
          id: f.id,
          name: f.name,
          url: f.url,
          storage: f.storage,
          cacheName: f.cacheName || CACHE_NAMES.OMNIVOICE,
          stagedStorage: stagedStorageMap[f.id] || f.storage,
        })),
        report,
      });
    } catch (err) {
      await cleanupStagedModelStorage(modelId).catch(() => {});
      throw err;
    } finally {
      if (activeControllers.get(modelId) === controller) {
        activeControllers.delete(modelId);
      }
    }
  })();

  activeTasks.set(modelId, taskPromise);
  try {
    await taskPromise;
  } finally {
    if (activeTasks.get(modelId) === taskPromise) {
      activeTasks.delete(modelId);
    }
  }
}

async function handleCommitStagedUpdate({ requestId, modelId, stagedFiles = [], oldShards = [], newShards = [] }) {
  const stCacheName = stagingCacheNameFor(modelId);
  try {
    postMessage({
      type: 'progress',
      requestId,
      modelId,
      stage: 'installing',
      percent: 98,
      detail: 'Menginstal pembaruan ke penyimpanan aktif...',
    });

    for (const f of stagedFiles) {
      if (f.storage === 'manifest-cache' || f.stagedStorage === 'manifest') {
        await commitStagedManifest(stCacheName, f.url);
      } else if (f.stagedStorage === 'opfs') {
        await commitStagedDiskFile(modelId, f.url);
        if (f.cacheName) await deleteCacheUrls(f.cacheName, [f.url]).catch(() => {});
      } else {
        await commitStagedCacheFile(stCacheName, f.cacheName || CACHE_NAMES.OMNIVOICE, f.url);
        await deleteDiskUrls([f.url]).catch(() => {});
      }
    }

    const newSet = new Set(newShards || []);
    const obsoleteUrls = (oldShards || [])
      .filter((s) => s && !newSet.has(s))
      .map((s) => `${HF_OMNIVOICE_BASE}/${s}`);
    if (obsoleteUrls.length > 0) {
      await deleteCacheUrls(CACHE_NAMES.OMNIVOICE, obsoleteUrls).catch(() => {});
      await deleteDiskUrls(obsoleteUrls).catch(() => {});
    }

    await cleanupStagedModelStorage(modelId);
    postMessage({ type: 'commit-update-complete', requestId, modelId });
  } catch (err) {
    // F-06: Keep staged files intact on commit failure so verified files are not lost mid-install
    throw err;
  }
}

async function handleDeleteComponent({ requestId, modelId, storedMeta = null }) {
  if (activeControllers.has(modelId)) {
    activeControllers.get(modelId).abort();
    activeControllers.delete(modelId);
  }
  if (activeTasks.has(modelId)) {
    await activeTasks.get(modelId).catch(() => {});
  }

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
    } else if (msg.type === 'stage-update-component') {
      await handleStageUpdateComponent(msg);
    } else if (msg.type === 'commit-staged-update') {
      await handleCommitStagedUpdate(msg);
    } else if (msg.type === 'cleanup-staged-update') {
      if (msg.modelId) await cleanupStagedModelStorage(msg.modelId);
      else await cleanupAllStagedModelStorage();
      postMessage({ type: 'cleanup-staged-complete', requestId: msg.requestId, modelId: msg.modelId || null });
    } else if (msg.type === 'inspect-component') {
      if (activeTasks.has(msg.modelId) && !activeControllers.has(msg.modelId)) {
        // Wait for cancelling task to close OPFS SyncAccessHandles cleanly before reading
        await activeTasks.get(msg.modelId).catch(() => {});
      }
      const report = await runInspectOrVerify(msg.modelId, msg.packageKey, {
        deepVerify: false,
        storedMeta: msg.storedMeta,
      });
      postMessage({ type: 'inspect-result', requestId: msg.requestId, modelId: msg.modelId, report });
    } else if (msg.type === 'verify-component') {
      if (activeTasks.has(msg.modelId)) {
        await activeTasks.get(msg.modelId).catch(() => {});
      }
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
