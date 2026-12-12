/**
 * Persistent Local Storage V3 (IndexedDB v2 + Preferences)
 * - Custom Voice Studio profiles & Neural Cloned Voices (with Int32Array tokens & refInfo)
 * - Lazy-Load Audio History: metadata (`history`) separated from audio payloads (`history_audio`)
 *   stored as compact Int16Array PCM (50% smaller than Float32Array), so opening the app with
 *   25 long clips uses < 1 MB RAM instead of 500+ MB!
 * - Disk-backed fallback stores (`job_runs`, `job_chunks`) for Stop/Resume long-form synthesis.
 * - 100% backwards-compatible with v1/v2 records (auto-handles legacy inline Float32 `.pcm`).
 */

const DB_NAME = 'AIVoiceStudio_Data_v1';
const DB_VERSION = 5;
export const STORE_VOICES = 'voices';
export const STORE_HISTORY = 'history';
export const STORE_HISTORY_AUDIO = 'history_audio';
export const STORE_JOB_RUNS = 'job_runs';
export const STORE_JOB_CHUNKS = 'job_chunks';
export const STORE_JOB_TOKENS = 'job_tokens';
export const STORE_QUEUE = 'production_queue';

const MAX_HISTORY_ITEMS = 25;

let dbPromise = null;

export function openDataDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_VOICES)) {
        db.createObjectStore(STORE_VOICES, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_HISTORY)) {
        db.createObjectStore(STORE_HISTORY, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_HISTORY_AUDIO)) {
        db.createObjectStore(STORE_HISTORY_AUDIO, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_JOB_RUNS)) {
        db.createObjectStore(STORE_JOB_RUNS, { keyPath: 'id' });
      }
      const chunkStore = db.objectStoreNames.contains(STORE_JOB_CHUNKS)
        ? e.target.transaction.objectStore(STORE_JOB_CHUNKS)
        : db.createObjectStore(STORE_JOB_CHUNKS, { keyPath: 'key' });
      if (!chunkStore.indexNames.contains('by_jobId')) {
        chunkStore.createIndex('by_jobId', 'jobId', { unique: false });
      }
      const tokenStore = db.objectStoreNames.contains(STORE_JOB_TOKENS)
        ? e.target.transaction.objectStore(STORE_JOB_TOKENS)
        : db.createObjectStore(STORE_JOB_TOKENS, { keyPath: 'key' });
      if (!tokenStore.indexNames.contains('by_jobId')) {
        tokenStore.createIndex('by_jobId', 'jobId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_QUEUE)) {
        db.createObjectStore(STORE_QUEUE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

export function txRun(storeName, mode, fn) {
  return openDataDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        let settled = false;
        const done = (ok, val) => {
          if (settled) return;
          settled = true;
          ok ? resolve(val) : reject(val);
        };
        let result;
        try {
          result = fn(store);
        } catch (err) {
          done(false, err);
          return;
        }
        tx.oncomplete = () => done(true, result?.result ?? result);
        tx.onerror = () => {
          const err = tx.error || new Error('IndexedDB transaction failed');
          if (err.name === 'QuotaExceededError') err.code = 'disk-full';
          done(false, err);
        };
        // F-18: Handle transaction abort (e.g. QuotaExceededError on commit) so Promises never hang
        tx.onabort = () => {
          const err = tx.error || Object.assign(new Error('Transaksi penyimpanan dibatalkan (kuota penuh)'), { name: 'QuotaExceededError' });
          if (err.name === 'QuotaExceededError') err.code = 'disk-full';
          done(false, err);
        };
      })
  );
}

// ─── Saved Voices (Voice Studio + Cloned Voices) ────────────────────────────

export async function listSavedVoices() {
  try {
    const db = await openDataDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_VOICES, 'readonly');
      const req = tx.objectStore(STORE_VOICES).getAll();
      req.onsuccess = () => {
        const list = req.result || [];
        list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        resolve(list);
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveVoiceProfile(profile) {
  const item = {
    ...profile,
    id: profile.id || `voice-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: profile.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
  await txRun(STORE_VOICES, 'readwrite', (store) => store.put(item));
  return item;
}

export async function deleteVoiceProfile(id) {
  await txRun(STORE_VOICES, 'readwrite', (store) => store.delete(id));
}

function int32ToBase64(arr) {
  const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToInt32(b64) {
  const bin = atob(b64);
  if (bin.length === 0 || bin.length % 4 !== 0) return null;
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Int32Array(u8.buffer);
}

export function serializeVoiceProfilesForBackup(profiles) {
  const serialized = (profiles || []).map((p) => {
    const out = {
      name: String(p.name || 'Suara').slice(0, 80),
      description: String(p.description || '').slice(0, 240),
      engine: p.engine === 'omnivoice' ? 'omnivoice' : 'arbo',
      kind: ['neural-clone', 'acoustic-clone', 'studio'].includes(p.kind) ? p.kind : 'studio',
      defaultSpeed: Number.isFinite(Number(p.defaultSpeed)) ? Math.min(1.5, Math.max(0.6, Number(p.defaultSpeed))) : 1.0,
      baseSpeaker: p.baseSpeaker || undefined,
      dsp: p.dsp && typeof p.dsp === 'object' ? p.dsp : undefined,
      instruct: typeof p.instruct === 'string' ? p.instruct.slice(0, 200) : undefined,
      refText: typeof p.refText === 'string' ? p.refText.slice(0, 600) : undefined,
      refRateTokens: Number.isFinite(Number(p.refRateTokens)) && Number(p.refRateTokens) > 0 ? Math.floor(Number(p.refRateTokens)) : undefined,
      refInfo: p.refInfo && typeof p.refInfo === 'object' ? p.refInfo : undefined,
      createdAt: p.createdAt || Date.now(),
    };
    if (p.refTokens && p.refTokens.length > 0) {
      const i32 = p.refTokens instanceof Int32Array ? p.refTokens : new Int32Array(p.refTokens);
      out.refTokensB64 = int32ToBase64(i32);
    }
    return out;
  });
  return JSON.stringify(
    {
      format: 'ai-voice-studio-voices-v1',
      exportedAt: new Date().toISOString(),
      count: serialized.length,
      voices: serialized,
    },
    null,
    2
  );
}

export function parseImportedVoiceProfiles(jsonText) {
  if (typeof jsonText !== 'string' || jsonText.length > 8 * 1024 * 1024) {
    throw new Error('File backup terlalu besar (maks 8 MB) atau tidak valid.');
  }
  const parsed = JSON.parse(jsonText);
  const rawList = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.voices) ? parsed.voices : null;
  if (!rawList || rawList.length === 0) {
    throw new Error('Format backup tidak dikenali atau tidak berisi profil suara.');
  }
  const valid = [];
  for (const item of rawList.slice(0, 100)) {
    if (!item || typeof item !== 'object') continue;
    const engine = item.engine === 'omnivoice' ? 'omnivoice' : 'arbo';
    const kind = ['neural-clone', 'acoustic-clone', 'studio'].includes(item.kind) ? item.kind : 'studio';
    const profile = {
      name: String(item.name || 'Suara Impor').trim().slice(0, 80) || 'Suara Impor',
      description: String(item.description || '').trim().slice(0, 240),
      engine,
      kind,
      defaultSpeed: Number.isFinite(Number(item.defaultSpeed)) ? Math.min(1.5, Math.max(0.6, Number(item.defaultSpeed))) : 1.0,
    };
    if (item.baseSpeaker && typeof item.baseSpeaker === 'string') profile.baseSpeaker = item.baseSpeaker.slice(0, 32);
    if (item.dsp && typeof item.dsp === 'object') {
      const cleanDsp = {};
      for (const k of ['pitch_shift_semitones', 'highpass_cut_hz', 'formant_peak_hz', 'formant_gain', 'presence_boost_hz', 'presence_gain', 'lowpass_warmth_hz']) {
        if (typeof item.dsp[k] === 'number' && Number.isFinite(item.dsp[k])) cleanDsp[k] = item.dsp[k];
      }
      if (Object.keys(cleanDsp).length > 0) profile.dsp = cleanDsp;
    }
    if (typeof item.instruct === 'string' && item.instruct.trim()) profile.instruct = item.instruct.trim().slice(0, 200);
    if (typeof item.refText === 'string' && item.refText.trim()) profile.refText = item.refText.trim().slice(0, 600);
    if (Number.isFinite(Number(item.refRateTokens)) && Number(item.refRateTokens) > 0) {
      profile.refRateTokens = Math.min(2000, Math.floor(Number(item.refRateTokens)));
    }
    if (item.refInfo && typeof item.refInfo === 'object' && typeof item.refInfo.pitch === 'number') {
      profile.refInfo = { key: String(item.refInfo.key || ''), pitch: item.refInfo.pitch };
    }
    // F-12: Strictly validate refTokens shape (multiple of 8 codebooks) and token ID range [0, 1024]
    const validateRefTokens = (arr) => {
      if (!arr || arr.length < 8 || arr.length % 8 !== 0 || arr.length > 8 * 2000) return null;
      const out = arr instanceof Int32Array ? new Int32Array(arr.length) : new Int32Array(arr.length);
      for (let i = 0; i < arr.length; i++) {
        const v = Number(arr[i]);
        if (!Number.isInteger(v) || v < 0 || v > 1024) return null;
        out[i] = v;
      }
      return out;
    };
    if (typeof item.refTokensB64 === 'string' && item.refTokensB64.length > 0) {
      const decoded = base64ToInt32(item.refTokensB64);
      const checked = validateRefTokens(decoded);
      if (checked) profile.refTokens = checked;
    } else if (Array.isArray(item.refTokens) && item.refTokens.length >= 8) {
      const checked = validateRefTokens(item.refTokens);
      if (checked) profile.refTokens = checked;
    }
    if (kind === 'neural-clone' && !profile.refTokens) continue;
    valid.push(profile);
  }
  if (valid.length === 0) {
    throw new Error('Tidak ada profil suara valid yang dapat diimpor dari file ini.');
  }
  return valid;
}

export async function listQueueJobs() {
  try {
    const db = await openDataDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_QUEUE, 'readonly');
      const req = tx.objectStore(STORE_QUEUE).getAll();
      req.onsuccess = () => {
        const list = (req.result || []).map((j) => ({
          ...j,
          status: j.status === 'running' ? 'pending' : j.status || 'pending',
        }));
        list.sort((a, b) => (a.queuedAt || 0) - (b.queuedAt || 0));
        resolve(list);
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveQueueJob(job) {
  const rec = {
    ...job,
    queuedAt: job.queuedAt || Date.now(),
    refTokens: job.refTokens ? (job.refTokens instanceof Int32Array ? job.refTokens : new Int32Array(job.refTokens)) : null,
  };
  await txRun(STORE_QUEUE, 'readwrite', (store) => store.put(rec));
  return rec;
}

export async function deleteQueueJob(id) {
  await txRun(STORE_QUEUE, 'readwrite', (store) => store.delete(id));
}

export async function clearQueueJobs(keepIds = []) {
  const keep = new Set(keepIds);
  const db = await openDataDb();
  await new Promise((resolve) => {
    const tx = db.transaction(STORE_QUEUE, 'readwrite');
    const store = tx.objectStore(STORE_QUEUE);
    const req = store.openCursor();
    req.onsuccess = (e) => {
      const c = e.target.result;
      if (!c) return;
      if (!keep.has(c.value?.id)) c.delete();
      c.continue();
    };
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
  });
}

// ─── Lazy-Load Persistent Audio History (V3) ────────────────────────────────

export function float32ToInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

export function int16ToFloat32(i16) {
  const out = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) {
    out[i] = i16[i] / 32768;
  }
  return out;
}

/**
 * Lists lightweight audio history metadata ONLY (never retains bulky PCM in RAM!).
 * Uses cursor iteration so legacy v1 records with inline `.pcm` are stripped immediately
 * and never accumulate in memory at startup.
 */
export async function listAudioHistory() {
  try {
    const db = await openDataDb();
    return await new Promise((resolve) => {
      const list = [];
      const tx = db.transaction(STORE_HISTORY, 'readonly');
      const req = tx.objectStore(STORE_HISTORY).openCursor();
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) {
          list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
          resolve(list);
          return;
        }
        const v = cursor.value;
        list.push({
          id: v.id,
          title: v.title || 'AI Voice Studio',
          text: v.text || '',
          engine: v.engine || 'arbo',
          duration: v.duration || 0,
          sampleRate: v.sampleRate || 24000,
          peaks: v.peaks || null,
          chunkCount: v.chunkCount || 1,
          storageKind: v.storageKind || (v.pcm ? 'legacy-f32' : 'int16-store'),
          createdAt: v.createdAt || 0,
        });
        cursor.continue();
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

/**
 * Lazy-loads the audio payload for a single history entry when the user clicks Putar/Download.
 * Returns { pcm16?: Int16Array, wavBlob?: Blob, sampleRate } or null.
 */
export async function getAudioHistoryPayload(id) {
  try {
    const db = await openDataDb();
    // 1. Check V3 dedicated `history_audio` store first
    const audioRec = await new Promise((resolve) => {
      const tx = db.transaction(STORE_HISTORY_AUDIO, 'readonly');
      const req = tx.objectStore(STORE_HISTORY_AUDIO).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
    if (audioRec) return audioRec;

    // 2. Fallback: legacy v1/v2 inline `.pcm` in `history` store
    const legacy = await new Promise((resolve) => {
      const tx = db.transaction(STORE_HISTORY, 'readonly');
      const req = tx.objectStore(STORE_HISTORY).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
    if (legacy?.pcm) {
      return {
        id: legacy.id,
        sampleRate: legacy.sampleRate || 24000,
        pcm16: legacy.pcm instanceof Int16Array ? legacy.pcm : float32ToInt16(legacy.pcm),
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Saves a history item cleanly: metadata in `history`, compact audio (wavBlob or Int16Array)
 * in `history_audio`. Never stores bulky Float32Array inside `history`!
 */
export async function saveAudioHistoryItem(entry) {
  const id = entry.id || `audio-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const sampleRate = entry.sampleRate || 24000;

  const metaItem = {
    id,
    title: entry.title || 'AI Voice Studio',
    text: (entry.text || '').slice(0, 600), // keep metadata lean even for 10,000-word scripts
    engine: entry.engine || 'arbo',
    duration: entry.duration || 0,
    sampleRate,
    peaks: entry.peaks || null,
    chunkCount: entry.chunkCount || 1,
    storageKind: entry.wavBlob ? 'wav-blob' : 'int16-store',
    createdAt: entry.createdAt || Date.now(),
  };

  let audioPayload = null;
  if (entry.wavBlob instanceof Blob) {
    audioPayload = { id, sampleRate, wavBlob: entry.wavBlob };
  } else if (entry.pcm16 instanceof Int16Array) {
    audioPayload = { id, sampleRate, pcm16: entry.pcm16 };
  } else if (entry.pcm instanceof Float32Array) {
    audioPayload = { id, sampleRate, pcm16: float32ToInt16(entry.pcm) };
  }

  const db = await openDataDb();
  const putHistory = () =>
    new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_HISTORY, STORE_HISTORY_AUDIO], 'readwrite');
      tx.objectStore(STORE_HISTORY).put(metaItem);
      if (audioPayload) tx.objectStore(STORE_HISTORY_AUDIO).put(audioPayload);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('Gagal menyimpan riwayat audio'));
      tx.onabort = () => reject(tx.error || Object.assign(new Error('Transaksi penyimpanan dibatalkan (kuota penuh)'), { name: 'QuotaExceededError' }));
    });

  try {
    await putHistory();
  } catch (err) {
    const isQuota = err?.name === 'QuotaExceededError' || /quota|space|penuh/i.test(err?.message || '');
    if (!isQuota) throw err;
    // Auto-prune oldest 3 history records to free space and retry once (BUG-12)
    const existing = await listAudioHistory();
    const oldest = existing.slice(-3);
    if (oldest.length === 0) throw err;
    await new Promise((resolve) => {
      const tx = db.transaction([STORE_HISTORY, STORE_HISTORY_AUDIO], 'readwrite');
      const sMeta = tx.objectStore(STORE_HISTORY);
      const sAud = tx.objectStore(STORE_HISTORY_AUDIO);
      for (const old of oldest) {
        sMeta.delete(old.id);
        sAud.delete(old.id);
      }
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
    await putHistory();
  }

  // Prune items beyond MAX_HISTORY_ITEMS from BOTH stores
  const all = await listAudioHistory();
  if (all.length > MAX_HISTORY_ITEMS) {
    const toRemove = all.slice(MAX_HISTORY_ITEMS);
    await new Promise((resolve) => {
      const tx = db.transaction([STORE_HISTORY, STORE_HISTORY_AUDIO], 'readwrite');
      const sMeta = tx.objectStore(STORE_HISTORY);
      const sAud = tx.objectStore(STORE_HISTORY_AUDIO);
      for (const old of toRemove) {
        sMeta.delete(old.id);
        sAud.delete(old.id);
      }
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  }

  return metaItem;
}

export async function renameAudioHistoryItem(id, newTitle) {
  const db = await openDataDb();
  const target = await new Promise((resolve) => {
    const tx = db.transaction(STORE_HISTORY, 'readonly');
    const req = tx.objectStore(STORE_HISTORY).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => resolve(null);
  });
  if (!target) return null;
  target.title = newTitle.trim() || target.title;
  await txRun(STORE_HISTORY, 'readwrite', (store) => store.put(target));
  return target;
}

export async function deleteAudioHistoryItem(id) {
  const db = await openDataDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_HISTORY, STORE_HISTORY_AUDIO], 'readwrite');
    tx.objectStore(STORE_HISTORY).delete(id);
    tx.objectStore(STORE_HISTORY_AUDIO).delete(id);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearAudioHistory() {
  const db = await openDataDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_HISTORY, STORE_HISTORY_AUDIO], 'readwrite');
    tx.objectStore(STORE_HISTORY).clear();
    tx.objectStore(STORE_HISTORY_AUDIO).clear();
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

// ─── Settings Preferences ───────────────────────────────────────────────────

const PREFS_KEY = 'ai_voice_studio_prefs_v1';

export const DEFAULT_PREFS = {
  autoUnloadRam: false,
  omniQuality: 20,
  notifyComplete: false,
  // V3.3 Advanced Performance Settings
  useWebGpu: true,
  gpuPacing: 'auto',         // 'auto' | 'safe' | 'fast'
  isolatedDecoder: 'auto',   // 'auto' | 'on' | 'off'
  chunkBudgetMode: 'balanced', // 'eco' | 'balanced' | 'fast'
  waveSize: 18,              // 8 | 18 | 30
  arboWorkers: 0,            // 0 (auto) | 1 | 2 | 3 | 4
  exportSplitMode: 'none',   // 'none' | '3m' | '5m' | '10m' | 'paragraph'
  exportZipFormat: 'mp3',    // 'mp3' | 'wav'
};

export function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    return {
      ...DEFAULT_PREFS,
      ...JSON.parse(raw || '{}'),
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function savePrefs(partial) {
  const next = { ...loadPrefs(), ...partial };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  } catch { /* ignore */ }
  return next;
}

export function resetPerfPrefs() {
  const cur = loadPrefs();
  return savePrefs({
    ...DEFAULT_PREFS,
    omniQuality: cur.omniQuality,
  });
}
