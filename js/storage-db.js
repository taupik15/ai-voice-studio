/**
 * Persistent Local Storage (IndexedDB + Preferences)
 * - Custom Voice Studio profiles & Neural Cloned Voices (with Int32Array tokens)
 * - Persistent Audio Production History (survives page reload, supports rename & delete)
 */

const DB_NAME = 'AIVoiceStudio_Data_v1';
const DB_VERSION = 1;
const STORE_VOICES = 'voices';
const STORE_HISTORY = 'history';
const MAX_HISTORY_ITEMS = 25;

let dbPromise = null;

function openDataDb() {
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
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

function txRun(storeName, mode, fn) {
  return openDataDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        let result;
        try {
          result = fn(store);
        } catch (err) {
          reject(err);
          return;
        }
        tx.oncomplete = () => resolve(result?.result ?? result);
        tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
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

// ─── Persistent Audio History ───────────────────────────────────────────────

export async function listAudioHistory() {
  try {
    const db = await openDataDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_HISTORY, 'readonly');
      const req = tx.objectStore(STORE_HISTORY).getAll();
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

export async function saveAudioHistoryItem(entry) {
  const item = {
    id: entry.id || `audio-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title: entry.title || 'AI Voice Studio',
    text: entry.text || '',
    engine: entry.engine || 'arbo',
    duration: entry.duration || 0,
    sampleRate: entry.sampleRate || 24000,
    pcm: entry.pcm, // Float32Array
    peaks: entry.peaks, // Float32Array
    createdAt: entry.createdAt || Date.now(),
  };

  await txRun(STORE_HISTORY, 'readwrite', (store) => store.put(item));

  // Keep storage tidy: prune items beyond MAX_HISTORY_ITEMS
  const all = await listAudioHistory();
  if (all.length > MAX_HISTORY_ITEMS) {
    const toRemove = all.slice(MAX_HISTORY_ITEMS);
    await txRun(STORE_HISTORY, 'readwrite', (store) => {
      for (const old of toRemove) store.delete(old.id);
    });
  }

  return item;
}

export async function renameAudioHistoryItem(id, newTitle) {
  const all = await listAudioHistory();
  const target = all.find((x) => x.id === id);
  if (!target) return null;
  target.title = newTitle.trim() || target.title;
  await txRun(STORE_HISTORY, 'readwrite', (store) => store.put(target));
  return target;
}

export async function deleteAudioHistoryItem(id) {
  await txRun(STORE_HISTORY, 'readwrite', (store) => store.delete(id));
}

export async function clearAudioHistory() {
  await txRun(STORE_HISTORY, 'readwrite', (store) => store.clear());
}

// ─── Settings Preferences ───────────────────────────────────────────────────

const PREFS_KEY = 'ai_voice_studio_prefs_v1';

export function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    return {
      autoUnloadRam: false,
      omniQuality: 20,
      ...JSON.parse(raw || '{}'),
    };
  } catch {
    return { autoUnloadRam: false, omniQuality: 20 };
  }
}

export function savePrefs(partial) {
  const next = { ...loadPrefs(), ...partial };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  } catch { /* ignore */ }
  return next;
}
