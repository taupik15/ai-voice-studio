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
const DB_NAME = 'AIVoiceStudio_Data_v1';
const STORE_JOB_CHUNKS = 'job_chunks';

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

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Build a standard STORE (method 0) ZIP Blob from [{ name, bytes: Uint8Array }]. */
function buildZipBlob(entries) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const data = entry.bytes;
    const crc = crc32(data);
    const size = data.byteLength;

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8
    lv.setUint16(8, 0, true);      // STORE
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);

    parts.push(lfh, data);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    central.push(cdh);
    offset += lfh.byteLength + size;
  }

  let cdSize = 0;
  for (const c of central) cdSize += c.byteLength;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  return new Blob([...parts, ...central, eocd], { type: 'application/zip' });
}

// ─── Chunk Readers (OPFS + IndexedDB Fallback) ──────────────────────────────

let idbCache = null;
function openJobIdb() {
  if (idbCache) return idbCache;
  idbCache = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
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
 * Assemble a streaming WAV Blob from OPFS/IDB job chunks WITHOUT holding a giant Float32Array in RAM!
 * Applies per-chunk RMS gains & smooth silence gaps (with cosine crossfade on continuation joins).
 */
async function buildStreamedWavBlob(jobId, chunksMeta, gains, sampleRate, onProgress) {
  const blobParts = [null]; // slot 0 reserved for 44-byte WAV header
  let totalSamples = 0;
  let pendingTail = null; // Int16Array held only if crossfade is requested on next chunk

  for (let i = 0; i < chunksMeta.length; i++) {
    const cm = chunksMeta[i];
    const raw = await readChunkInt16(jobId, cm);
    let cur = applyGainInt16(raw, gains[i]);

    // Apply incoming crossfade if previous chunk handed over an overlap tail
    if (pendingTail && pendingTail.length > 0) {
      const xf = Math.min(pendingTail.length, Math.floor(cur.length / 4));
      if (xf > 0) {
        const blended = new Int16Array(xf);
        for (let k = 0; k < xf; k++) {
          const w = 0.5 - 0.5 * Math.cos((Math.PI * k) / xf);
          const v = Math.round(pendingTail[k] * (1 - w) + cur[k] * w);
          blended[k] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
        }
        blobParts.push(new Uint8Array(blended.buffer, blended.byteOffset, blended.byteLength));
        totalSamples += blended.length;
        cur = cur.subarray(xf);
      } else {
        blobParts.push(new Uint8Array(pendingTail.buffer, pendingTail.byteOffset, pendingTail.byteLength));
        totalSamples += pendingTail.length;
      }
      pendingTail = null;
    }

    const isLast = i === chunksMeta.length - 1;
    const gapSamples = !isLast ? Math.max(0, Math.round(((cm.pauseAfterMs ?? 250) / 1000) * sampleRate)) : 0;
    const xfReq = !isLast && gapSamples === 0 && cm.crossfadeMs > 0 ? Math.round((cm.crossfadeMs / 1000) * sampleRate) : 0;
    const xfLen = Math.min(xfReq, Math.floor(cur.length / 4));

    if (xfLen > 0) {
      const body = cur.subarray(0, cur.length - xfLen);
      pendingTail = cur.slice(cur.length - xfLen);
      blobParts.push(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
      totalSamples += body.length;
    } else {
      blobParts.push(new Uint8Array(cur.buffer, cur.byteOffset, cur.byteLength));
      totalSamples += cur.length;
      if (gapSamples > 0) {
        blobParts.push(new Uint8Array(gapSamples * 2)); // zero-filled Int16 silence
        totalSamples += gapSamples;
      }
    }

    onProgress?.(Math.min(99, Math.round(((i + 1) / chunksMeta.length) * 100)));
  }

  if (pendingTail && pendingTail.length > 0) {
    blobParts.push(new Uint8Array(pendingTail.buffer, pendingTail.byteOffset, pendingTail.byteLength));
    totalSamples += pendingTail.length;
  }

  blobParts[0] = buildWavHeader(totalSamples, sampleRate);
  return { blob: new Blob(blobParts, { type: 'audio/wav' }), totalSamples };
}

/**
 * Stream MP3 directly from OPFS/IDB job chunks OR from a single Int16Array / WAV Blob!
 */
async function exportMp3FromJob(jobId, chunksMeta, gains, sampleRate, meta, onProgress) {
  let estTotalSamples = 0;
  for (let i = 0; i < chunksMeta.length; i++) {
    estTotalSamples += chunksMeta[i].samples || 0;
    if (i < chunksMeta.length - 1) {
      estTotalSamples += Math.max(0, Math.round(((chunksMeta[i].pauseAfterMs ?? 250) / 1000) * sampleRate));
    }
  }

  const stream = encodeMp3FromInt16Stream(sampleRate, meta, onProgress);
  for (let i = 0; i < chunksMeta.length; i++) {
    const cm = chunksMeta[i];
    const raw = await readChunkInt16(jobId, cm);
    const cur = applyGainInt16(raw, gains[i]);
    stream.push(cur, estTotalSamples);
    if (i < chunksMeta.length - 1) {
      const gapSamples = Math.max(0, Math.round(((cm.pauseAfterMs ?? 250) / 1000) * sampleRate));
      stream.pushSilence(gapSamples, estTotalSamples);
    }
  }
  return stream.finish();
}

async function exportMp3FromSingleBuffer(pcm16, sampleRate, meta, onProgress) {
  const stream = encodeMp3FromInt16Stream(sampleRate, meta, onProgress);
  const step = sampleRate * 4; // 4s slices for smooth progress updates
  for (let off = 0; off < pcm16.length; off += step) {
    const slice = pcm16.subarray(off, Math.min(pcm16.length, off + step));
    stream.push(slice, pcm16.length);
  }
  return stream.finish();
}

/**
 * Export split parts as a ZIP archive (e.g. every ~5 minutes or N chunks per part)
 * for extra-long audiobooks & multi-chapter narration.
 */
async function exportSplitZipFromJob(jobId, chunksMeta, gains, sampleRate, format, partMinutes, baseName, meta, onProgress, splitMode = null) {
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
    // If script had no blank-line paragraph breaks at all, split per chunk so ZIP still has separate parts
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
      const dur = (cm.samples || 0) / sampleRate + ((cm.pauseAfterMs || 0) / 1000);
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

  const zipEntries = [];
  for (let g = 0; g < groups.length; g++) {
    const grp = groups[g];
    const grpMeta = grp.map((x) => x.cm);
    const grpGains = grp.map((x) => x.gain);
    const partLabel = String(g + 1).padStart(2, '0');
    const partTitle = `${meta?.title || 'AI Voice Studio'} (Bagian ${g + 1}/${groups.length})`;
    let partBlob;
    if (format === 'mp3') {
      partBlob = await exportMp3FromJob(jobId, grpMeta, grpGains, sampleRate, { ...meta, title: partTitle }, (p) => {
        const overall = Math.round(((g + p / 100) / groups.length) * 95);
        onProgress?.(overall, `Mengemas MP3 Bagian ${g + 1}/${groups.length}...`);
      });
    } else {
      const res = await buildStreamedWavBlob(jobId, grpMeta, grpGains, sampleRate, (p) => {
        const overall = Math.round(((g + p / 100) / groups.length) * 95);
        onProgress?.(overall, `Mengemas WAV Bagian ${g + 1}/${groups.length}...`);
      });
      partBlob = res.blob;
    }
    const bytes = new Uint8Array(await partBlob.arrayBuffer());
    zipEntries.push({
      name: `${baseName || 'ai-voice'}-bagian-${partLabel}.${format === 'mp3' ? 'mp3' : 'wav'}`,
      bytes,
    });
  }

  onProgress?.(98, 'Menyusun arsip ZIP...');
  return buildZipBlob(zipEntries);
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (!msg) return;
  const { requestId } = msg;

  try {
    if (msg.type === 'assemble-wav') {
      const { blob, totalSamples } = await buildStreamedWavBlob(
        msg.jobId,
        msg.chunksMeta,
        msg.gains,
        msg.sampleRate || 24000,
        (pct) => postMessage({ type: 'progress', requestId, percent: pct, detail: `Menyusun audio WAV (${pct}%)...` })
      );
      postMessage({ type: 'result', requestId, blob, totalSamples });
    } else if (msg.type === 'export-mp3-job') {
      const blob = await exportMp3FromJob(
        msg.jobId,
        msg.chunksMeta,
        msg.gains,
        msg.sampleRate || 24000,
        msg.meta,
        (pct) => postMessage({ type: 'progress', requestId, percent: pct, detail: `Mengkodekan MP3 (${pct}%)...` })
      );
      postMessage({ type: 'result', requestId, blob });
    } else if (msg.type === 'export-mp3-buffer') {
      let pcm16 = msg.pcm16;
      if (!pcm16 && msg.wavBlob) {
        const ab = await msg.wavBlob.arrayBuffer();
        // Skip standard 44-byte RIFF WAV header
        pcm16 = new Int16Array(ab, 44);
      }
      const blob = await exportMp3FromSingleBuffer(
        pcm16,
        msg.sampleRate || 24000,
        msg.meta,
        (pct) => postMessage({ type: 'progress', requestId, percent: pct, detail: `Mengkodekan MP3 (${pct}%)...` })
      );
      postMessage({ type: 'result', requestId, blob });
    } else if (msg.type === 'export-zip-job') {
      const blob = await exportSplitZipFromJob(
        msg.jobId,
        msg.chunksMeta,
        msg.gains,
        msg.sampleRate || 24000,
        msg.format || 'mp3',
        msg.partMinutes || 5,
        msg.baseName || 'ai-voice',
        msg.meta,
        (pct, detail) => postMessage({ type: 'progress', requestId, percent: pct, detail }),
        msg.splitMode || null
      );
      postMessage({ type: 'result', requestId, blob });
    }
  } catch (err) {
    postMessage({ type: 'error', requestId, message: err?.message || String(err) });
  }
};
