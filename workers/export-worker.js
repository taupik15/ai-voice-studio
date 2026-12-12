/**
 * Background Streaming Audio Export Worker (Classic Worker — V3)
 *
 * Streams Int16 PCM chunks off the main thread (from OPFS `studio-jobs/<jobId>/`,
 * IndexedDB `job_chunks`, or direct transferred Int16 buffer) to produce:
 *  - Single WAV (16-bit PCM)
 *  - Single MP3 (128 kbps lamejs + ID3v2 AI marker) — zero UI freeze even on 60-minute audio!
 *  - Split-Part ZIP (uncompressed STORE ZIP with CRC32) for extra-long audiobooks/scripts
 */

/* global importScripts, lamejs */

const OPFS_JOBS_DIR = 'studio-jobs';
const OPFS_EXPORTS_DIR = 'studio-exports';
const DB_NAME = 'AIVoiceStudio_Data_v1';
const STORE_JOB_CHUNKS = 'job_chunks';
const ZIP32_MAX_BYTES = 0xffffffff;

const cancelledRequests = new Set();

function makeExportAbortError() {
  return Object.assign(new Error('Ekspor dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });
}

function checkExportCancelled(requestId) {
  if (requestId != null && cancelledRequests.has(requestId)) {
    throw makeExportAbortError();
  }
}

function canUseOpfsSyncHandle() {
  return !!(
    typeof navigator !== 'undefined' &&
    navigator.storage &&
    typeof navigator.storage.getDirectory === 'function' &&
    typeof FileSystemFileHandle !== 'undefined' &&
    'createSyncAccessHandle' in FileSystemFileHandle.prototype
  );
}

async function getExportsOpfsDir(create = false) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(OPFS_EXPORTS_DIR, { create });
}

async function deleteTempExportFile(fileName) {
  if (!fileName || !navigator?.storage?.getDirectory) return false;
  try {
    const dir = await getExportsOpfsDir(false);
    await dir.removeEntry(fileName);
    return true;
  } catch {
    return false;
  }
}

async function cleanupAllTempExportFiles(preserveFiles = null) {
  if (!navigator?.storage?.getDirectory) return false;
  const keep = new Set(Array.isArray(preserveFiles) ? preserveFiles.filter(Boolean) : []);
  try {
    const root = await navigator.storage.getDirectory();
    if (keep.size === 0) {
      await root.removeEntry(OPFS_EXPORTS_DIR, { recursive: true });
      return true;
    }
    const dir = await root.getDirectoryHandle(OPFS_EXPORTS_DIR, { create: false });
    const toDelete = [];
    for await (const [name] of dir.entries()) {
      if (!keep.has(name)) toDelete.push(name);
    }
    for (const name of toDelete) {
      await dir.removeEntry(name, { recursive: true }).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

let lameLoaded = false;
function ensureLame() {
  if (lameLoaded && self.lamejs) return;
  importScripts('../vendor/lamejs.min.js');
  lameLoaded = true;
}

// ─── Helpers: WAV Header, ID3v2, CRC32 & STORE ZIP Builder ──────────────────

function buildWavHeader(numSamples, sampleRate) {
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44);
  const v = new DataView(buf);
  const w = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  w(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  w(36, 'data');
  v.setUint32(40, dataBytes, true);
  return new Uint8Array(buf);
}

function buildId3v2Header(meta) {
  const title = (meta && meta.title) || 'AI Voice Studio';
  const artist = (meta && meta.artist) || 'AI Voice Studio';
  const comment = (meta && meta.comment) || 'Generated locally by AI Voice Studio (AI-generated audio)';
  const enc = new TextEncoder();
  const makeFrame = (id, text) => {
    const bytes = enc.encode(text);
    const body = new Uint8Array(1 + bytes.length);
    body[0] = 3;
    body.set(bytes, 1);
    const f = new Uint8Array(10 + body.length);
    for (let i = 0; i < 4; i++) f[i] = id.charCodeAt(i);
    const len = body.length;
    f[4] = (len >>> 24) & 0xff;
    f[5] = (len >>> 16) & 0xff;
    f[6] = (len >>> 8) & 0xff;
    f[7] = len & 0xff;
    f.set(body, 10);
    return f;
  };
  const frames = [makeFrame('TIT2', title), makeFrame('TPE1', artist), makeFrame('TSSE', comment)];
  const totalBody = frames.reduce((s, f) => s + f.length, 0);
  const header = new Uint8Array(10 + totalBody);
  header[0] = 0x49; header[1] = 0x44; header[2] = 0x33; header[3] = 3;
  header[6] = (totalBody >>> 21) & 0x7f;
  header[7] = (totalBody >>> 14) & 0x7f;
  header[8] = (totalBody >>> 7) & 0x7f;
  header[9] = totalBody & 0x7f;
  let pos = 10;
  for (const f of frames) { header.set(f, pos); pos += f.length; }
  return header;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Update(crc, bytes) {
  let c = crc;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return c;
}

function crc32(bytes) {
  return (crc32Update(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

function buildLocalFileHeader(nameBytes, crc, size) {
  const lfh = new Uint8Array(30 + nameBytes.length);
  const lv = new DataView(lfh.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(4, 20, true);
  lv.setUint16(6, 0x0800, true); // UTF-8
  lv.setUint16(8, 0, true);      // STORE
  lv.setUint32(14, crc >>> 0, true);
  lv.setUint32(18, size >>> 0, true);
  lv.setUint32(22, size >>> 0, true);
  lv.setUint16(26, nameBytes.length, true);
  lfh.set(nameBytes, 30);
  return lfh;
}

function buildCentralDirectoryHeader(nameBytes, crc, size, localOffset) {
  const cdh = new Uint8Array(46 + nameBytes.length);
  const cv = new DataView(cdh.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, 20, true);
  cv.setUint16(6, 20, true);
  cv.setUint16(8, 0x0800, true);
  cv.setUint16(10, 0, true);
  cv.setUint32(16, crc >>> 0, true);
  cv.setUint32(20, size >>> 0, true);
  cv.setUint32(24, size >>> 0, true);
  cv.setUint16(28, nameBytes.length, true);
  cv.setUint32(42, localOffset >>> 0, true);
  cdh.set(nameBytes, 46);
  return cdh;
}

function buildEocd(entryCount, cdSize, cdOffset) {
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entryCount, true);
  ev.setUint16(10, entryCount, true);
  ev.setUint32(12, cdSize >>> 0, true);
  ev.setUint32(16, cdOffset >>> 0, true);
  return eocd;
}

/* Note: Legacy in-memory buildZipBlob() removed in v3.5.6; all Split ZIP exports use OPFS streaming or zero-duplication Blob streaming. */

// ─── Chunk Readers (OPFS + IndexedDB Fallback) ──────────────────────────────

let idbCache = null;
function openJobIdb() {
  if (idbCache) return idbCache;
  idbCache = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME);
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { idbCache = null; };
      resolve(db);
    };
    req.onerror = () => {
      idbCache = null;
      reject(req.error);
    };
  });
  return idbCache;
}

async function readChunkInt16(jobId, chunkMeta) {
  const fname = `chunk_${String(chunkMeta.index).padStart(4, '0')}.i16`;
  if (chunkMeta.storage !== 'idb' && navigator.storage && navigator.storage.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      const base = await root.getDirectoryHandle(OPFS_JOBS_DIR, { create: false });
      const dir = await base.getDirectoryHandle(jobId, { create: false });
      const fh = await dir.getFileHandle(fname);
      const file = await fh.getFile();
      return new Int16Array(await file.arrayBuffer());
    } catch { /* fallback to IDB */ }
  }
  const db = await openJobIdb();
  const rec = await new Promise((resolve) => {
    const tx = db.transaction(STORE_JOB_CHUNKS, 'readonly');
    const req = tx.objectStore(STORE_JOB_CHUNKS).get(`${jobId}:${chunkMeta.index}`);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => resolve(null);
  });
  if (!rec || !rec.pcm16) throw new Error(`Chunk audio #${chunkMeta.index + 1} tidak ditemukan di storage.`);
  return rec.pcm16 instanceof Int16Array ? rec.pcm16 : new Int16Array(rec.pcm16);
}

function applyGainInt16(pcm16, gain) {
  if (!gain || Math.abs(gain - 1) < 0.03) return pcm16;
  const out = new Int16Array(pcm16.length);
  for (let i = 0; i < pcm16.length; i++) {
    const v = Math.round(pcm16[i] * gain);
    out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
  }
  return out;
}

// ─── Streaming Encoders ─────────────────────────────────────────────────────

function encodeMp3FromInt16Stream(sampleRate, meta, onProgress) {
  ensureLame();
  const encoder = new lamejs.Mp3Encoder(1, sampleRate, 128);
  const parts = [buildId3v2Header(meta)];
  const blockSize = 1152;
  let totalEncoded = 0;

  return {
    push(pcm16, totalExpectedSamples) {
      for (let i = 0; i < pcm16.length; i += blockSize) {
        const slice = pcm16.subarray(i, i + blockSize);
        const mp3buf = encoder.encodeBuffer(slice);
        if (mp3buf.length > 0) parts.push(mp3buf);
      }
      totalEncoded += pcm16.length;
      if (onProgress && totalExpectedSamples > 0) {
        onProgress(Math.min(99, Math.round((totalEncoded / totalExpectedSamples) * 100)));
      }
    },
    pushSilence(samples, totalExpectedSamples) {
      if (samples <= 0) return;
      const zeros = new Int16Array(Math.min(samples, sampleRate));
      let left = samples;
      while (left > 0) {
        const take = Math.min(left, zeros.length);
        this.push(take === zeros.length ? zeros : zeros.subarray(0, take), totalExpectedSamples);
        left -= take;
      }
    },
    finish() {
      const end = encoder.flush();
      if (end.length > 0) parts.push(end);
      return new Blob(parts, { type: 'audio/mpeg' });
    },
  };
}

/**
 * Computes exact sample count for a joined chunk sequence (accounting for continuation
 * crossfade overlap and silence gaps) so WAV, MP3, and Split ZIP agree sample-for-sample (QA-03).
 */
function estimateJoinedSamples(chunksMeta, sampleRate) {
  let total = 0;
  let pendingTailLen = 0;

  for (let i = 0; i < chunksMeta.length; i++) {
    const cm = chunksMeta[i];
    if (i === 0 && (cm.pauseBeforeMs || 0) > 0) {
      total += Math.max(0, Math.round((cm.pauseBeforeMs / 1000) * sampleRate));
    }
    let curLen = cm.samples || 0;

    if (pendingTailLen > 0) {
      const xf = Math.min(pendingTailLen, Math.floor(curLen / 4));
      if (xf > 0) {
        total += pendingTailLen; // (pendingTailLen - xf) unblended prefix + xf blended overlap
        curLen -= xf;
      } else {
        total += pendingTailLen;
      }
      pendingTailLen = 0;
    }

    const isLast = i === chunksMeta.length - 1;
    const gapSamples = !isLast ? Math.max(0, Math.round(((cm.pauseAfterMs ?? 250) / 1000) * sampleRate)) : 0;
    const xfReq = !isLast && gapSamples === 0 && (cm.crossfadeMs || 0) > 0
      ? Math.round((cm.crossfadeMs / 1000) * sampleRate)
      : 0;
    const xfLen = Math.min(xfReq, Math.floor(curLen / 4));

    if (xfLen > 0) {
      total += curLen - xfLen;
      pendingTailLen = xfLen;
    } else {
      total += curLen + gapSamples;
    }
  }
  return total + pendingTailLen;
}

/**
 * Unified streaming PCM joiner shared by WAV, MP3, and Split ZIP export (QA-03).
 * Guarantees:
 *  - Identical 14 ms symmetric raised-cosine crossfade across WAV, MP3, and Split ZIP.
 *  - Zero lost or duplicated samples (if incoming chunk is shorter than 4x tail, unblended
 *    prefix of pendingTail is emitted intact before blending the last xf samples).
 *  - Zero clipping / volume surge ((1 - w) + w === 1.0 across the overlap window).
 *  - Paragraph & custom pauses are preserved verbatim without crossfade.
 */
async function streamJoinedJobPcm(jobId, chunksMeta, gains, sampleRate, { onPcm, onSilence, onChunkDone, checkCancel = null }) {
  let totalSamples = 0;
  let pendingTail = null;

  for (let i = 0; i < chunksMeta.length; i++) {
    checkCancel?.();
    const cm = chunksMeta[i];
    if (i === 0 && (cm.pauseBeforeMs || 0) > 0) {
      const leadGap = Math.max(0, Math.round((cm.pauseBeforeMs / 1000) * sampleRate));
      if (leadGap > 0) {
        onSilence(leadGap);
        totalSamples += leadGap;
      }
    }
    const raw = await readChunkInt16(jobId, cm);
    let cur = applyGainInt16(raw, gains[i]);

    // Apply incoming crossfade if previous chunk handed over a continuation overlap tail
    if (pendingTail && pendingTail.length > 0) {
      const xf = Math.min(pendingTail.length, Math.floor(cur.length / 4));
      if (xf > 0) {
        const prefixLen = pendingTail.length - xf;
        if (prefixLen > 0) {
          const prefix = pendingTail.subarray(0, prefixLen);
          onPcm(prefix);
          totalSamples += prefix.length;
        }
        const tailOverlap = pendingTail.subarray(prefixLen);
        const blended = new Int16Array(xf);
        for (let k = 0; k < xf; k++) {
          const w = 0.5 - 0.5 * Math.cos((Math.PI * (k + 0.5)) / xf);
          const v = Math.round(tailOverlap[k] * (1 - w) + cur[k] * w);
          blended[k] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
        }
        onPcm(blended);
        totalSamples += blended.length;
        cur = cur.subarray(xf);
      } else {
        onPcm(pendingTail);
        totalSamples += pendingTail.length;
      }
      pendingTail = null;
    }

    const isLast = i === chunksMeta.length - 1;
    const gapSamples = !isLast ? Math.max(0, Math.round(((cm.pauseAfterMs ?? 250) / 1000) * sampleRate)) : 0;
    const xfReq = !isLast && gapSamples === 0 && (cm.crossfadeMs || 0) > 0
      ? Math.round((cm.crossfadeMs / 1000) * sampleRate)
      : 0;
    const xfLen = Math.min(xfReq, Math.floor(cur.length / 4));

    if (xfLen > 0) {
      const body = cur.subarray(0, cur.length - xfLen);
      pendingTail = cur.slice(cur.length - xfLen);
      if (body.length > 0) {
        onPcm(body);
        totalSamples += body.length;
      }
    } else {
      if (cur.length > 0) {
        onPcm(cur);
        totalSamples += cur.length;
      }
      if (gapSamples > 0) {
        onSilence(gapSamples);
        totalSamples += gapSamples;
      }
    }

    onChunkDone?.(i + 1, chunksMeta.length);
  }

  if (pendingTail && pendingTail.length > 0) {
    onPcm(pendingTail);
    totalSamples += pendingTail.length;
  }

  return totalSamples;
}

/**
 * Assemble a streaming WAV Blob from OPFS/IDB job chunks WITHOUT holding a giant Float32Array in RAM!
 */
async function buildStreamedWavBlob(jobId, chunksMeta, gains, sampleRate, onProgress, requestId = null, expectedTotalChunks = null) {
  if (!Array.isArray(chunksMeta) || chunksMeta.length === 0) {
    throw new Error('Daftar bagian audio kosong — tidak dapat menyusun WAV.');
  }
  if (typeof expectedTotalChunks === 'number' && expectedTotalChunks > 0) {
    if (chunksMeta.length !== expectedTotalChunks) {
      throw new Error(`Jumlah bagian audio tidak lengkap (${chunksMeta.length}/${expectedTotalChunks}).`);
    }
    for (let i = 0; i < expectedTotalChunks; i++) {
      if (chunksMeta[i]?.index !== i) {
        throw new Error(`Urutan bagian audio tidak kontigu pada indeks #${i + 1} (ditemukan #${(chunksMeta[i]?.index ?? -1) + 1}).`);
      }
    }
  }
  const checkCancel = () => checkExportCancelled(requestId);

  // F-07: For long audio (> 16 MiB, ~5.8 min mono 24 kHz), stream WAV directly into OPFS via SyncAccessHandle
  // so worker RAM stays flat (~1 chunk) instead of accumulating 100+ MB of Int16 buffers in memory!
  const estSamples = estimateJoinedSamples(chunksMeta, sampleRate);
  const estBytes = 44 + estSamples * 2;
  if (estBytes > 16 * 1024 * 1024 && canUseOpfsSyncHandle()) {
    const tmpName = `wav_${Date.now()}_${requestId ?? 0}.wav`;
    let access = null;
    let fh = null;
    let succeeded = false;
    try {
      const dir = await getExportsOpfsDir(true);
      fh = await dir.getFileHandle(tmpName, { create: true });
      access = await fh.createSyncAccessHandle();
      access.truncate(0);
      const placeholderHdr = buildWavHeader(0, sampleRate);
      access.write(placeholderHdr, { at: 0 });
      let writePos = 44;
      const zeroSlice = new Uint8Array(Math.min(sampleRate, 24000) * 2);

      const totalSamples = await streamJoinedJobPcm(jobId, chunksMeta, gains, sampleRate, {
        checkCancel,
        onPcm(pcm16) {
          checkCancel();
          const u8 = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
          access.write(u8, { at: writePos });
          writePos += u8.byteLength;
        },
        onSilence(samples) {
          let leftBytes = samples * 2;
          while (leftBytes > 0) {
            checkCancel();
            const take = Math.min(leftBytes, zeroSlice.byteLength);
            const view = take === zeroSlice.byteLength ? zeroSlice : zeroSlice.subarray(0, take);
            access.write(view, { at: writePos });
            writePos += take;
            leftBytes -= take;
          }
        },
        onChunkDone(done, total) {
          onProgress?.(Math.min(99, Math.round((done / total) * 100)));
        },
      });

      checkCancel();
      access.write(buildWavHeader(totalSamples, sampleRate), { at: 0 });
      access.flush();
      succeeded = true;
      access.close();
      access = null;
      const file = await fh.getFile();
      return { blob: file, totalSamples, tempExportFile: tmpName, usedOpfsStreaming: true };
    } catch (err) {
      if (access) { try { access.close(); } catch { /* ignore */ } access = null; }
      if (!succeeded) await deleteTempExportFile(tmpName).catch(() => {});
      if (err?.name === 'AbortError' || err?.code === 'aborted') throw err;
      console.warn('[export-worker] OPFS streaming WAV fallback to Blob:', err?.message);
    } finally {
      if (access) { try { access.close(); } catch { /* ignore */ } }
    }
  }

  const blobParts = [null]; // slot 0 reserved for 44-byte WAV header
  const totalSamples = await streamJoinedJobPcm(jobId, chunksMeta, gains, sampleRate, {
    checkCancel,
    onPcm(pcm16) {
      checkCancel();
      blobParts.push(new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength));
    },
    onSilence(samples) {
      checkCancel();
      blobParts.push(new Uint8Array(samples * 2));
    },
    onChunkDone(done, total) {
      onProgress?.(Math.min(99, Math.round((done / total) * 100)));
    },
  });

  checkCancel();
  blobParts[0] = buildWavHeader(totalSamples, sampleRate);
  return { blob: new Blob(blobParts, { type: 'audio/wav' }), totalSamples, tempExportFile: null, usedOpfsStreaming: false };
}

/**
 * Stream MP3 directly from OPFS/IDB job chunks using the EXACT same crossfade/gap joiner as WAV (QA-03)!
 */
async function exportMp3FromJob(jobId, chunksMeta, gains, sampleRate, meta, onProgress, requestId = null) {
  const estTotalSamples = estimateJoinedSamples(chunksMeta, sampleRate);
  const stream = encodeMp3FromInt16Stream(sampleRate, meta, onProgress);
  const checkCancel = () => checkExportCancelled(requestId);

  await streamJoinedJobPcm(jobId, chunksMeta, gains, sampleRate, {
    checkCancel,
    onPcm(pcm16) {
      checkCancel();
      stream.push(pcm16, estTotalSamples);
    },
    onSilence(samples) {
      checkCancel();
      stream.pushSilence(samples, estTotalSamples);
    },
  });
  checkCancel();
  return stream.finish();
}

async function exportMp3FromSingleBuffer(pcm16, sampleRate, meta, onProgress, requestId = null) {
  const stream = encodeMp3FromInt16Stream(sampleRate, meta, onProgress);
  const step = sampleRate * 4; // 4s slices for smooth progress updates
  for (let off = 0; off < pcm16.length; off += step) {
    checkExportCancelled(requestId);
    const slice = pcm16.subarray(off, Math.min(pcm16.length, off + step));
    stream.push(slice, pcm16.length);
  }
  checkExportCancelled(requestId);
  return stream.finish();
}

function groupSplitChunks(chunksMeta, gains, sampleRate, splitMode, partMinutes) {
  const groups = [];
  let curGroup = [];

  if (splitMode === 'paragraph') {
    for (let i = 0; i < chunksMeta.length; i++) {
      const cm = chunksMeta[i];
      curGroup.push({ cm, gain: gains[i] });
      if (cm.boundary === 'paragraph' && i < chunksMeta.length - 1) {
        groups.push(curGroup);
        curGroup = [];
      }
    }
    if (curGroup.length > 0) groups.push(curGroup);
    if (groups.length === 1 && chunksMeta.length > 1) {
      groups.length = 0;
      for (let i = 0; i < chunksMeta.length; i++) {
        groups.push([{ cm: chunksMeta[i], gain: gains[i] }]);
      }
    }
  } else {
    const mins = splitMode === '3m' ? 3 : splitMode === '10m' ? 10 : splitMode === '5m' ? 5 : (partMinutes || 5);
    const maxSecPerPart = Math.max(30, mins * 60);
    let curSec = 0;
    for (let i = 0; i < chunksMeta.length; i++) {
      const cm = chunksMeta[i];
      const chunkSec = (cm.samples || 0) / sampleRate;
      const gapSec = (cm.pauseAfterMs || 0) / 1000;
      const xfSec = gapSec === 0 && (cm.crossfadeMs || 0) > 0 && i < chunksMeta.length - 1
        ? Math.min(cm.crossfadeMs / 1000, chunkSec * 0.25)
        : 0;
      const dur = Math.max(0, chunkSec + gapSec - xfSec);
      if (curGroup.length > 0 && curSec + dur > maxSecPerPart) {
        groups.push(curGroup);
        curGroup = [];
        curSec = 0;
      }
      curGroup.push({ cm, gain: gains[i] });
      curSec += dur;
    }
    if (curGroup.length > 0) groups.push(curGroup);
  }
  return groups;
}

/**
 * QA-07B Primary Path: Single-pass streaming Split ZIP directly into OPFS via SyncAccessHandle.
 * Keeps peak worker RAM flat (~1–2 MiB regardless of WAV duration or part count) by writing each
 * PCM chunk directly to disk while updating CRC32 incrementally, then patching LFH in-place.
 * Returns a disk-backed OPFS File (`fh.getFile()`) + `tempExportFile` for safe post-download cleanup.
 */
async function exportSplitZipViaOpfs({
  requestId,
  jobId,
  groups,
  sampleRate,
  format,
  baseName,
  meta,
  onProgress,
}) {
  const enc = new TextEncoder();
  const tmpName = `zip_${Date.now()}_${requestId}.zip`;
  const dir = await getExportsOpfsDir(true);
  const fh = await dir.getFileHandle(tmpName, { create: true });
  const access = await fh.createSyncAccessHandle();
  const checkCancel = () => checkExportCancelled(requestId);

  let writePos = 0;
  const cdEntries = [];
  const writeBytes = (u8) => {
    if (!u8 || u8.byteLength === 0) return;
    if (writePos + u8.byteLength > ZIP32_MAX_BYTES) {
      throw new Error('Ukuran arsip ZIP melampaui batas standar ZIP32 (4 GB). Gunakan format MP3 untuk naskah ekstra panjang.');
    }
    access.write(u8, { at: writePos });
    writePos += u8.byteLength;
  };

  let succeeded = false;
  try {
    access.truncate(0);
    const silenceZeroSlice = new Uint8Array(Math.min(sampleRate, 24000) * 2);

    for (let g = 0; g < groups.length; g++) {
      checkCancel();
      const grp = groups[g];
      const grpMeta = grp.map((x) => x.cm);
      const grpGains = grp.map((x) => x.gain);
      const partLabel = String(g + 1).padStart(2, '0');
      const partName = `${baseName || 'ai-voice'}-bagian-${partLabel}.${format === 'mp3' ? 'mp3' : 'wav'}`;
      const nameBytes = enc.encode(partName);
      const partTitle = `${meta?.title || 'AI Voice Studio'} (Bagian ${g + 1}/${groups.length})`;

      const entryOffset = writePos;
      // Write placeholder Local File Header (CRC & size patched in-place after streaming finishes)
      writeBytes(buildLocalFileHeader(nameBytes, 0, 0));
      const dataStartOffset = writePos;

      let crcState = 0xffffffff;
      let entryBytes = 0;
      const writeDataSlice = (u8) => {
        if (!u8 || u8.byteLength === 0) return;
        crcState = crc32Update(crcState, u8);
        writeBytes(u8);
        entryBytes += u8.byteLength;
      };

      if (format === 'mp3') {
        ensureLame();
        const encoder = new lamejs.Mp3Encoder(1, sampleRate, 128);
        const blockSize = 1152;
        const estSamples = estimateJoinedSamples(grpMeta, sampleRate);
        let encodedSamples = 0;

        writeDataSlice(buildId3v2Header({ ...meta, title: partTitle }));

        const pushInt16ToMp3 = (pcm16) => {
          for (let i = 0; i < pcm16.length; i += blockSize) {
            const slice = pcm16.subarray(i, i + blockSize);
            const mp3buf = encoder.encodeBuffer(slice);
            if (mp3buf.length > 0) {
              writeDataSlice(new Uint8Array(mp3buf.buffer, mp3buf.byteOffset, mp3buf.byteLength));
            }
          }
          encodedSamples += pcm16.length;
          if (estSamples > 0) {
            const partFrac = Math.min(1, encodedSamples / estSamples);
            const overall = Math.min(95, Math.round(((g + partFrac) / groups.length) * 95));
            onProgress?.(overall, `Mengemas MP3 Bagian ${g + 1}/${groups.length}...`);
          }
        };

        await streamJoinedJobPcm(jobId, grpMeta, grpGains, sampleRate, {
          checkCancel,
          onPcm(pcm16) {
            pushInt16ToMp3(pcm16);
          },
          onSilence(samples) {
            const zeros = new Int16Array(Math.min(samples, sampleRate));
            let left = samples;
            while (left > 0) {
              checkCancel();
              const take = Math.min(left, zeros.length);
              pushInt16ToMp3(take === zeros.length ? zeros : zeros.subarray(0, take));
              left -= take;
            }
          },
        });

        const end = encoder.flush();
        if (end.length > 0) {
          writeDataSlice(new Uint8Array(end.buffer, end.byteOffset, end.byteLength));
        }
      } else {
        // WAV: stream 44-byte header + joined PCM chunks directly into OPFS ZIP without buffering whole WAV!
        const estSamples = estimateJoinedSamples(grpMeta, sampleRate);
        const wavHdr = buildWavHeader(estSamples, sampleRate);
        const wavHdrOffset = writePos;
        writeBytes(wavHdr); // CRC for WAV header computed after final sample count is confirmed
        let pcmCrcState = crc32Update(0xffffffff, wavHdr);
        let writtenSamples = 0;

        await streamJoinedJobPcm(jobId, grpMeta, grpGains, sampleRate, {
          checkCancel,
          onPcm(pcm16) {
            const u8 = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
            pcmCrcState = crc32Update(pcmCrcState, u8);
            writeBytes(u8);
            writtenSamples += pcm16.length;
          },
          onSilence(samples) {
            let leftBytes = samples * 2;
            while (leftBytes > 0) {
              checkCancel();
              const take = Math.min(leftBytes, silenceZeroSlice.byteLength);
              const view = take === silenceZeroSlice.byteLength ? silenceZeroSlice : silenceZeroSlice.subarray(0, take);
              pcmCrcState = crc32Update(pcmCrcState, view);
              writeBytes(view);
              leftBytes -= take;
            }
            writtenSamples += samples;
          },
          onChunkDone(done, total) {
            const overall = Math.min(95, Math.round(((g + done / total) / groups.length) * 95));
            onProgress?.(overall, `Mengemas WAV Bagian ${g + 1}/${groups.length} (OPFS streaming)...`);
          },
        });

        entryBytes = 44 + writtenSamples * 2;
        if (writtenSamples !== estSamples) {
          // Patch WAV header in-place and recompute CRC cleanly from OPFS if sample count differed
          const fixedHdr = buildWavHeader(writtenSamples, sampleRate);
          access.write(fixedHdr, { at: wavHdrOffset });
          let recomputed = crc32Update(0xffffffff, fixedHdr);
          const scanBuf = new Uint8Array(Math.min(512 * 1024, writtenSamples * 2));
          let pos = wavHdrOffset + 44;
          let rem = writtenSamples * 2;
          while (rem > 0) {
            const take = Math.min(rem, scanBuf.byteLength);
            const slice = take === scanBuf.byteLength ? scanBuf : scanBuf.subarray(0, take);
            access.read(slice, { at: pos });
            recomputed = crc32Update(recomputed, slice);
            pos += take;
            rem -= take;
          }
          crcState = recomputed;
        } else {
          crcState = pcmCrcState;
        }
      }

      const finalCrc = (crcState ^ 0xffffffff) >>> 0;
      // Patch LFH CRC + compressed size + uncompressed size in-place
      const patch = new Uint8Array(12);
      const pv = new DataView(patch.buffer);
      pv.setUint32(0, finalCrc, true);
      pv.setUint32(4, entryBytes >>> 0, true);
      pv.setUint32(8, entryBytes >>> 0, true);
      access.write(patch, { at: entryOffset + 14 });

      cdEntries.push({ nameBytes, crc: finalCrc, size: entryBytes, offset: entryOffset });
      if (writePos !== dataStartOffset + entryBytes) {
        throw new Error(`Inkonsistensi offset arsip ZIP pada ${partName}`);
      }
    }

    checkCancel();
    onProgress?.(98, 'Menyusun direktori arsip ZIP...');
    const cdOffset = writePos;
    let cdSize = 0;
    for (const cd of cdEntries) {
      const cdh = buildCentralDirectoryHeader(cd.nameBytes, cd.crc, cd.size, cd.offset);
      writeBytes(cdh);
      cdSize += cdh.byteLength;
    }
    writeBytes(buildEocd(cdEntries.length, cdSize, cdOffset));
    access.flush();
    succeeded = true;
  } finally {
    try { access.close(); } catch { /* ignore */ }
    if (!succeeded) {
      await deleteTempExportFile(tmpName).catch(() => {});
    }
  }

  const file = await fh.getFile();
  return { blob: file, tempExportFile: tmpName, usedOpfsStreaming: true, partCount: groups.length };
}

/**
 * QA-07B Fallback Path (no OPFS SyncAccessHandle): Zero-duplication Blob ZIP assembly.
 * Avoids `await partBlob.arrayBuffer()` copies by streaming PCM/MP3 slices directly into
 * ZIP parts while computing incremental CRC32 in-place (~50% lower RAM than v3.5.4).
 */
async function exportSplitZipViaBlobFallback({
  requestId,
  jobId,
  groups,
  sampleRate,
  format,
  baseName,
  meta,
  onProgress,
}) {
  const enc = new TextEncoder();
  const zipParts = [];
  const centralHeaders = [];
  let offset = 0;
  const checkCancel = () => checkExportCancelled(requestId);

  for (let g = 0; g < groups.length; g++) {
    checkCancel();
    const grp = groups[g];
    const grpMeta = grp.map((x) => x.cm);
    const grpGains = grp.map((x) => x.gain);
    const partLabel = String(g + 1).padStart(2, '0');
    const partName = `${baseName || 'ai-voice'}-bagian-${partLabel}.${format === 'mp3' ? 'mp3' : 'wav'}`;
    const nameBytes = enc.encode(partName);
    const partTitle = `${meta?.title || 'AI Voice Studio'} (Bagian ${g + 1}/${groups.length})`;

    const lfh = buildLocalFileHeader(nameBytes, 0, 0);
    const entryOffset = offset;
    zipParts.push(lfh);
    offset += lfh.byteLength;

    let crcState = 0xffffffff;
    let entryBytes = 0;
    const pushEntrySlice = (u8) => {
      if (!u8 || u8.byteLength === 0) return;
      crcState = crc32Update(crcState, u8);
      zipParts.push(u8);
      entryBytes += u8.byteLength;
      offset += u8.byteLength;
    };

    if (format === 'mp3') {
      ensureLame();
      const encoder = new lamejs.Mp3Encoder(1, sampleRate, 128);
      const blockSize = 1152;
      const estSamples = estimateJoinedSamples(grpMeta, sampleRate);
      let encodedSamples = 0;

      pushEntrySlice(buildId3v2Header({ ...meta, title: partTitle }));

      const pushInt16 = (pcm16) => {
        for (let i = 0; i < pcm16.length; i += blockSize) {
          const slice = pcm16.subarray(i, i + blockSize);
          const mp3buf = encoder.encodeBuffer(slice);
          if (mp3buf.length > 0) {
            pushEntrySlice(new Uint8Array(mp3buf.buffer, mp3buf.byteOffset, mp3buf.byteLength));
          }
        }
        encodedSamples += pcm16.length;
        if (estSamples > 0) {
          const overall = Math.min(95, Math.round(((g + Math.min(1, encodedSamples / estSamples)) / groups.length) * 95));
          onProgress?.(overall, `Mengemas MP3 Bagian ${g + 1}/${groups.length}...`);
        }
      };

      await streamJoinedJobPcm(jobId, grpMeta, grpGains, sampleRate, {
        checkCancel,
        onPcm: pushInt16,
        onSilence(samples) {
          const zeros = new Int16Array(Math.min(samples, sampleRate));
          let left = samples;
          while (left > 0) {
            checkCancel();
            const take = Math.min(left, zeros.length);
            pushInt16(take === zeros.length ? zeros : zeros.subarray(0, take));
            left -= take;
          }
        },
      });
      const end = encoder.flush();
      if (end.length > 0) pushEntrySlice(new Uint8Array(end.buffer, end.byteOffset, end.byteLength));
    } else {
      const estSamples = estimateJoinedSamples(grpMeta, sampleRate);
      const wavHdrIdx = zipParts.length;
      const wavHdr = buildWavHeader(estSamples, sampleRate);
      pushEntrySlice(wavHdr);
      let writtenSamples = 0;

      await streamJoinedJobPcm(jobId, grpMeta, grpGains, sampleRate, {
        checkCancel,
        onPcm(pcm16) {
          pushEntrySlice(new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength));
          writtenSamples += pcm16.length;
        },
        onSilence(samples) {
          pushEntrySlice(new Uint8Array(samples * 2));
          writtenSamples += samples;
        },
        onChunkDone(done, total) {
          const overall = Math.min(95, Math.round(((g + done / total) / groups.length) * 95));
          onProgress?.(overall, `Mengemas WAV Bagian ${g + 1}/${groups.length}...`);
        },
      });

      if (writtenSamples !== estSamples) {
        const fixedHdr = buildWavHeader(writtenSamples, sampleRate);
        zipParts[wavHdrIdx] = fixedHdr;
        crcState = 0xffffffff;
        for (let idx = wavHdrIdx; idx < zipParts.length; idx++) {
          crcState = crc32Update(crcState, zipParts[idx]);
        }
      }
    }

    const finalCrc = (crcState ^ 0xffffffff) >>> 0;
    const lv = new DataView(lfh.buffer);
    lv.setUint32(14, finalCrc, true);
    lv.setUint32(18, entryBytes >>> 0, true);
    lv.setUint32(22, entryBytes >>> 0, true);
    centralHeaders.push(buildCentralDirectoryHeader(nameBytes, finalCrc, entryBytes, entryOffset));
  }

  checkCancel();
  onProgress?.(98, 'Menyusun arsip ZIP...');
  let cdSize = 0;
  for (const ch of centralHeaders) cdSize += ch.byteLength;
  const eocd = buildEocd(centralHeaders.length, cdSize, offset);
  return {
    blob: new Blob([...zipParts, ...centralHeaders, eocd], { type: 'application/zip' }),
    tempExportFile: null,
    usedOpfsStreaming: false,
    partCount: groups.length,
  };
}

/**
 * Export split parts as a ZIP archive (WAV or MP3).
 * Uses OPFS SyncAccessHandle single-pass streaming when available (flat RAM on Safari iOS/Chrome),
 * and falls back cleanly to zero-duplication Blob assembly otherwise.
 */
async function exportSplitZipFromJob(jobId, chunksMeta, gains, sampleRate, format, partMinutes, baseName, meta, onProgress, splitMode = null, requestId = null) {
  const groups = groupSplitChunks(chunksMeta, gains, sampleRate, splitMode, partMinutes);
  const opts = { requestId, jobId, groups, sampleRate, format, baseName, meta, onProgress };

  if (canUseOpfsSyncHandle()) {
    try {
      return await exportSplitZipViaOpfs(opts);
    } catch (err) {
      if (err?.name === 'AbortError' || err?.code === 'aborted') throw err;
      console.warn('[export-worker] OPFS streaming ZIP unavailable, falling back to Blob:', err?.message);
    }
  }
  return await exportSplitZipViaBlobFallback(opts);
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (!msg) return;
  const { requestId } = msg;

  if (msg.type === 'cancel-export') {
    if (msg.targetRequestId != null) cancelledRequests.add(msg.targetRequestId);
    return;
  }
  if (msg.type === 'cleanup-export-temp') {
    if (msg.tempExportFile) await deleteTempExportFile(msg.tempExportFile);
    else await cleanupAllTempExportFiles(msg.preserveFiles || null);
    if (requestId != null) postMessage({ type: 'result', requestId, cleaned: true });
    return;
  }

  try {
    if (msg.type === 'assemble-wav') {
      const res = await buildStreamedWavBlob(
        msg.jobId,
        msg.chunksMeta,
        msg.gains,
        msg.sampleRate || 24000,
        (pct) => postMessage({ type: 'progress', requestId, percent: pct, detail: `Menyusun audio WAV (${pct}%)...` }),
        requestId,
        msg.expectedTotalChunks ?? null
      );
      postMessage({
        type: 'result',
        requestId,
        blob: res.blob,
        totalSamples: res.totalSamples,
        tempExportFile: res.tempExportFile || null,
        usedOpfsStreaming: !!res.usedOpfsStreaming,
      });
    } else if (msg.type === 'export-mp3-job') {
      const blob = await exportMp3FromJob(
        msg.jobId,
        msg.chunksMeta,
        msg.gains,
        msg.sampleRate || 24000,
        msg.meta,
        (pct) => postMessage({ type: 'progress', requestId, percent: pct, detail: `Mengkodekan MP3 (${pct}%)...` }),
        requestId
      );
      postMessage({ type: 'result', requestId, blob });
    } else if (msg.type === 'export-mp3-buffer') {
      let pcm16 = msg.pcm16;
      if (!pcm16 && msg.wavBlob) {
        const ab = await msg.wavBlob.arrayBuffer();
        if (ab.byteLength <= 44) {
          throw new Error('Data WAV terlalu pendek atau rusak untuk dikonversi ke MP3.');
        }
        // Skip standard 44-byte RIFF WAV header safely (even sample count avoids RangeError on odd trailing byte)
        const sampleCount = Math.floor((ab.byteLength - 44) / 2);
        pcm16 = new Int16Array(ab, 44, sampleCount);
      }
      if (!pcm16 || pcm16.length === 0) {
        throw new Error('Data audio kosong untuk ekspor MP3.');
      }
      const blob = await exportMp3FromSingleBuffer(
        pcm16,
        msg.sampleRate || 24000,
        msg.meta,
        (pct) => postMessage({ type: 'progress', requestId, percent: pct, detail: `Mengkodekan MP3 (${pct}%)...` }),
        requestId
      );
      postMessage({ type: 'result', requestId, blob });
    } else if (msg.type === 'export-zip-job') {
      const res = await exportSplitZipFromJob(
        msg.jobId,
        msg.chunksMeta,
        msg.gains,
        msg.sampleRate || 24000,
        msg.format || 'mp3',
        msg.partMinutes || 5,
        msg.baseName || 'ai-voice',
        msg.meta,
        (pct, detail) => postMessage({ type: 'progress', requestId, percent: pct, detail }),
        msg.splitMode || null,
        requestId
      );
      postMessage({
        type: 'result',
        requestId,
        blob: res.blob,
        tempExportFile: res.tempExportFile || null,
        usedOpfsStreaming: !!res.usedOpfsStreaming,
        partCount: res.partCount || 1,
      });
    }
  } catch (err) {
    postMessage({
      type: 'error',
      requestId,
      code: err?.code || (err?.name === 'AbortError' ? 'aborted' : 'export-failed'),
      message: err?.message || String(err),
    });
  } finally {
    if (requestId != null) cancelledRequests.delete(requestId);
  }
};
