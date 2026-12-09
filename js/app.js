/**
 * AI Voice Studio v1.0 — Main Application Controller (Phases 0–9)
 * - Dual Browser AI Engine (ArboTTS WASM SIMD + OmniVoice WebGPU f16)
 * - Voice Studio & Persistent Personal Voice Profiles (IndexedDB)
 * - Neural Zero-Shot Voice Cloning (HiggsAudioV2 622 MB + Trim Editor + Optional Whisper 936 MB)
 * - Audio Production Studio (Job Queue, Persistent History + Rename, WAV/MP3 + ID3v2)
 * - iPhone/Mobile RAM Optimization & Offline PWA
 */

import { detectDeviceCapabilities, getStorageEstimate, formatBytes } from './device.js';
import {
  MODEL_CATALOG,
  inspectModels,
  downloadArboModel,
  cancelModelDownload,
  deleteModel,
} from './model-manager.js';
import {
  EngineManager,
  ARBO_VOICES,
  OMNIVOICE_VOICES,
  OMNIVOICE_LANGUAGES,
} from './engine-manager.js';
import {
  encodeWav,
  encodeMp3,
  computeWaveformPeaks,
  drawWaveform,
} from './audio-utils.js';
import {
  listSavedVoices,
  saveVoiceProfile,
  deleteVoiceProfile,
  listAudioHistory,
  saveAudioHistoryItem,
  renameAudioHistoryItem,
  deleteAudioHistoryItem,
  clearAudioHistory,
  loadPrefs,
  savePrefs,
} from './storage-db.js';
import { TrimEditor } from './trim-editor.js';
import { analyzeReferenceAudio } from './arbo/dsp.js';

// ─── App State ──────────────────────────────────────────────────────────────

let capabilities = null;
let engineManager = null;
let modelStates = {};
let prefs = loadPrefs();
let activeEngine = 'arbo';
let isGenerating = false;

let savedVoices = [];
let audioHistory = [];
let productionQueue = [];
let currentAudio = null; // { pcm, sampleRate, wavBlob, wavUrl, peaks, title, duration }
let voiceFilter = 'all';

// Voice Cloning state
let cloneMode = 'neural'; // 'neural' | 'acoustic'
let trimEditor = null;
let hasCloneAudio = false;
let isCloningBusy = false;
let mediaRecorder = null;
let recordedChunks = [];

const SAMPLES = {
  id: 'Halo! Selamat datang di AI Voice Studio. Seluruh suara ini dihasilkan langsung secara lokal di perangkat kamu tanpa server dan tanpa biaya API.',
  en: 'Welcome to AI Voice Studio. This speech is generated completely locally inside your browser with zero server cost and full privacy.',
  story:
    'Di pagi yang cerah, udara terasa sejuk menyapa jendela kamar. [pause 0.8s]\n\nHari ini kita memulai eksperimen baru: menjalankan kecerdasan buatan pembuat suara langsung dari browser di genggaman tangan, tanpa bergantung pada server mana pun.',
};

// ─── DOM Helpers ────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3400);
}

function showErrorBox(boxId, message) {
  const el = $(boxId);
  if (!el) return;
  if (!message) {
    el.classList.add('hidden');
    el.textContent = '';
  } else {
    el.textContent = message;
    el.classList.remove('hidden');
  }
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ─── Navigation ─────────────────────────────────────────────────────────────

function switchView(viewId) {
  document.querySelectorAll('.view').forEach((v) => v.classList.add('hidden'));
  const target = $(`view-${viewId}`);
  if (target) target.classList.remove('hidden');

  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-view') === viewId);
  });

  if (viewId === 'settings') refreshModelManagerUI();
  if (viewId === 'voices') renderVoiceStudioAndLibrary();
  if (viewId === 'cloning' && hasCloneAudio) trimEditor?.render();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

// ─── Engine & Voice Dropdowns ───────────────────────────────────────────────

function selectEngine(engineId, preferredVoiceId = null) {
  activeEngine = engineId;
  $('btn-engine-arbo').classList.toggle('active', engineId === 'arbo');
  $('btn-engine-omni').classList.toggle('active', engineId === 'omnivoice');

  // Compatibility warning for OmniVoice (never silently degrade)
  const warnEl = $('omni-compat-warning');
  if (engineId === 'omnivoice' && capabilities && !capabilities.canRunOmniVoiceWebGPU) {
    warnEl.classList.remove('hidden');
    if (capabilities.lowMemory) {
      warnEl.innerHTML =
        '<strong>Perangkat belum mendukung OmniVoice WebGPU:</strong> Browser HP ini tidak memiliki fitur WebGPU <code>shader-f16</code> (butuh Safari iOS 26+ atau Chrome Android 121+). Gunakan <strong>ArboTTS Fast (9 MB)</strong>.';
    } else {
      warnEl.innerHTML =
        '<strong>WebGPU f16 tidak terdeteksi:</strong> Di desktop, OmniVoice akan berjalan via fallback CPU (ONNX WASM) yang lebih lambat. Untuk hasil instan ID/EN, gunakan <strong>ArboTTS Fast</strong>.';
    }
  } else {
    warnEl.classList.add('hidden');
  }

  // Languages
  const langSelect = $('tts-lang');
  const prevLang = langSelect.value;
  langSelect.innerHTML = '';
  const langs =
    engineId === 'arbo'
      ? [
          { code: 'id', label: 'Indonesia (Native G2P)' },
          { code: 'en', label: 'Inggris (English)' },
        ]
      : OMNIVOICE_LANGUAGES.map((l) => ({ code: l.code, label: `${l.label} (${l.native})` }));

  for (const l of langs) {
    const opt = document.createElement('option');
    opt.value = l.code;
    opt.textContent = l.label;
    langSelect.appendChild(opt);
  }
  if (langs.some((l) => l.code === prevLang)) langSelect.value = prevLang;

  // Voices (Saved Personal/Cloned for this engine + Built-in)
  const voiceSelect = $('tts-voice');
  voiceSelect.innerHTML = '';

  const personalForEngine = savedVoices.filter((v) => v.engine === engineId);
  if (personalForEngine.length > 0) {
    const grp = document.createElement('optgroup');
    grp.label = 'Suara Saya (Pribadi & Clone)';
    for (const pv of personalForEngine) {
      const opt = document.createElement('option');
      opt.value = `saved:${pv.id}`;
      const tag = pv.kind === 'neural-clone' ? 'Neural Clone' : pv.kind === 'acoustic-clone' ? 'Acoustic Clone' : 'Profil Pribadi';
      opt.textContent = `★ ${pv.name} — ${tag}`;
      grp.appendChild(opt);
    }
    voiceSelect.appendChild(grp);
  }

  const builtInGrp = document.createElement('optgroup');
  builtInGrp.label = 'Suara Bawaan';
  const builtIns = engineId === 'arbo' ? ARBO_VOICES : OMNIVOICE_VOICES;
  for (const v of builtIns) {
    const opt = document.createElement('option');
    opt.value = v.id;
    const tag = v.gender === 'male' ? 'Pria' : v.gender === 'female' ? 'Wanita' : 'Kustom';
    opt.textContent = `${v.name} — ${tag}`;
    builtInGrp.appendChild(opt);
  }
  voiceSelect.appendChild(builtInGrp);

  if (preferredVoiceId) {
    const targetVal = savedVoices.some((s) => s.id === preferredVoiceId)
      ? `saved:${preferredVoiceId}`
      : preferredVoiceId;
    if ([...voiceSelect.options].some((o) => o.value === targetVal)) {
      voiceSelect.value = targetVal;
    }
  }

  updateVoiceSelectionDetails();
  updateEngineStatusBadges();
}

function getSelectedVoiceConfig() {
  const val = $('tts-voice').value;
  if (val.startsWith('saved:')) {
    const id = val.slice(6);
    const profile = savedVoices.find((v) => v.id === id);
    if (profile) return { isSaved: true, profile };
  }
  const builtIns = activeEngine === 'arbo' ? ARBO_VOICES : OMNIVOICE_VOICES;
  const builtIn = builtIns.find((v) => v.id === val) || builtIns[0];
  return { isSaved: false, builtIn };
}

function updateVoiceSelectionDetails() {
  const wrap = $('omni-extra-wrap');
  const instructInput = $('tts-instruct');
  const sel = getSelectedVoiceConfig();

  if (activeEngine === 'omnivoice') {
    wrap.classList.remove('hidden');
    if (sel.isSaved && sel.profile.kind === 'neural-clone') {
      instructInput.value = `(Menggunakan embedding Voice Clone: ${sel.profile.name})`;
      instructInput.disabled = true;
    } else if (sel.isSaved) {
      instructInput.disabled = false;
      instructInput.value = sel.profile.instruct || 'female, moderate pitch';
    } else {
      instructInput.disabled = false;
      if (sel.builtIn && sel.builtIn.id !== 'omni-custom') {
        instructInput.value = sel.builtIn.instruct;
      }
    }
  } else {
    wrap.classList.add('hidden');
  }

  if (sel.isSaved && sel.profile.defaultSpeed) {
    $('tts-speed').value = String(sel.profile.defaultSpeed);
    $('tts-speed-val').textContent = `${Number(sel.profile.defaultSpeed).toFixed(2)}x`;
  }
}

function updateEngineStatusBadges() {
  const arboState = modelStates['arbo-paradee-8m'];
  const omniState = modelStates['omnivoice-core'];

  const arboBadge = $('badge-arbo-state');
  if (arboState?.installed) {
    arboBadge.textContent = 'Terpasang';
    arboBadge.className = 'badge green';
  } else {
    arboBadge.textContent = '9 MB';
    arboBadge.className = 'badge accent';
  }

  const omniBadge = $('badge-omni-state');
  if (omniState?.installed) {
    omniBadge.textContent = 'Terpasang';
    omniBadge.className = 'badge green';
  } else if (omniState?.partial) {
    omniBadge.textContent = 'Resume';
    omniBadge.className = 'badge amber';
  } else {
    omniBadge.textContent = '1.2 GB';
    omniBadge.className = 'badge accent';
  }

  const statusBadge = $('tts-engine-status-badge');
  if (activeEngine === 'arbo') {
    statusBadge.textContent = engineManager?.arboReady
      ? 'WASM SIMD Aktif'
      : arboState?.installed
      ? 'Tersimpan di Browser'
      : 'Unduh Otomatis (9 MB)';
    statusBadge.className = engineManager?.arboReady ? 'badge green' : 'badge accent';
  } else {
    statusBadge.textContent = engineManager?.omniReady
      ? `Aktif (${engineManager.omniBackend})`
      : omniState?.installed
      ? 'Tersimpan di Browser'
      : 'Perlu Unduh (~1.2 GB)';
    statusBadge.className = engineManager?.omniReady ? 'badge green' : 'badge amber';
  }
}

// ─── TTS Synthesis & Production Queue (Phase 7) ─────────────────────────────

function setProgress(visible, detail = '', percent = null) {
  const wrap = $('tts-progress');
  wrap.classList.toggle('hidden', !visible);
  if (!visible) return;
  $('tts-progress-detail').textContent = detail;
  if (percent !== null && Number.isFinite(percent)) {
    $('tts-progress-pct').textContent = `${percent}%`;
    $('tts-progress-bar').style.width = `${Math.max(4, percent)}%`;
  } else {
    $('tts-progress-pct').textContent = '...';
    $('tts-progress-bar').style.width = '35%';
  }
}

function buildCurrentJobSpec(overrides = {}) {
  const sel = getSelectedVoiceConfig();
  const engine = overrides.engine || activeEngine;
  const lang = overrides.lang ?? ($('tts-lang').value || 'id');
  const speed = overrides.speed ?? (parseFloat($('tts-speed').value) || 1.0);
  const pauseMs = overrides.pauseMs ?? (parseInt($('tts-pause').value, 10) || 300);
  const numStep = overrides.numStep ?? (parseInt($('tts-quality').value, 10) || 20);
  const text = (overrides.text ?? $('tts-text').value).trim();

  let voiceLabel = 'AI Voice';
  let speakerId = 'arbo';
  let customDsp = null;
  let instruct = $('tts-instruct').value.trim();
  let refTokens = null;
  let refText = null;

  if (overrides.savedProfile) {
    const p = overrides.savedProfile;
    voiceLabel = p.name;
    speakerId = p.baseSpeaker || 'arbo';
    customDsp = p.dsp || null;
    instruct = p.instruct || 'female, moderate pitch';
    refTokens = p.refTokens || null;
    refText = p.refText || null;
  } else if (sel.isSaved) {
    const p = sel.profile;
    voiceLabel = p.name;
    speakerId = p.baseSpeaker || 'arbo';
    customDsp = p.dsp || null;
    instruct = p.instruct || 'female, moderate pitch';
    refTokens = p.refTokens || null;
    refText = p.refText || null;
  } else if (sel.builtIn) {
    voiceLabel = sel.builtIn.name;
    speakerId = sel.builtIn.id;
  }

  return {
    id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    text,
    engine,
    lang,
    speed,
    pauseMs,
    numStep,
    speakerId,
    customDsp,
    instruct,
    refTokens,
    refText,
    title: overrides.title || `${voiceLabel} • ${engine === 'arbo' ? 'ArboTTS' : 'OmniVoice'}`,
    status: 'pending',
  };
}

async function executeJob(job, { autoPlay = true } = {}) {
  if (job.engine === 'omnivoice' && !modelStates['omnivoice-core']?.installed) {
    const ok = window.confirm(
      'OmniVoice Pro membutuhkan unduhan ~1.2 GB dari Hugging Face (disimpan lokal di perangkat). Lanjutkan mengunduh sekarang?'
    );
    if (!ok) throw new Error('Unduhan dibatalkan oleh pengguna.');
  }

  let result;
  if (job.engine === 'arbo') {
    result = await engineManager.synthesizeArbo({
      text: job.text,
      lang: job.lang,
      speakerId: job.speakerId,
      customDsp: job.customDsp,
      speed: job.speed,
      pauseMs: job.pauseMs,
      onProgress: (p) => setProgress(true, p.detail, p.percent),
    });
  } else {
    result = await engineManager.synthesizeOmniVoice({
      text: job.text,
      lang: job.lang,
      instruct: job.instruct,
      refTokens: job.refTokens,
      refText: job.refText,
      speed: job.speed,
      pauseMs: job.pauseMs,
      numStep: job.numStep,
      onProgress: (p) => setProgress(true, p.detail, p.percent),
    });
  }

  const peaks = computeWaveformPeaks(result.pcm, 72);
  const duration = result.pcm.length / result.sampleRate;

  const savedItem = await saveAudioHistoryItem({
    title: job.title,
    text: job.text,
    engine: result.engine,
    duration,
    sampleRate: result.sampleRate,
    pcm: result.pcm,
    peaks,
  });

  await refreshHistoryFromDb();
  loadAudioIntoPlayer({ ...savedItem, latencyMs: result.latencyMs, autoPlay });

  modelStates = await inspectModels();
  updateEngineStatusBadges();
  return savedItem;
}

async function handleGenerate(overrides = {}) {
  if (isGenerating) return;
  showErrorBox('tts-error-box', null);

  const job = buildCurrentJobSpec(overrides);
  if (!job.text) {
    showToast('Masukkan naskah terlebih dahulu.');
    return;
  }

  isGenerating = true;
  $('btn-generate').disabled = true;
  $('btn-add-queue').disabled = true;
  $('btn-cancel-gen').classList.remove('hidden');
  setProgress(true, 'Menyiapkan mesin AI...', 5);

  try {
    await executeJob(job, { autoPlay: true });
    showToast('Audio selesai dibuat & tersimpan di riwayat!');
    if (prefs.autoUnloadRam) {
      engineManager.unload('all');
      updateEngineStatusBadges();
    }
  } catch (err) {
    console.error('[TTS]', err);
    showErrorBox('tts-error-box', err.message || 'Gagal menghasilkan audio.');
    showToast('Terjadi kesalahan saat generate audio.');
  } finally {
    isGenerating = false;
    $('btn-generate').disabled = false;
    $('btn-add-queue').disabled = false;
    $('btn-cancel-gen').classList.add('hidden');
    setProgress(false);
  }
}

function renderQueue() {
  const card = $('queue-card');
  const list = $('queue-list');
  $('queue-count').textContent = String(productionQueue.length);

  if (productionQueue.length === 0) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  list.innerHTML = '';

  for (const job of productionQueue) {
    const badgeClass =
      job.status === 'done'
        ? 'green'
        : job.status === 'running'
        ? 'accent'
        : job.status === 'error'
        ? 'red'
        : '';
    const statusLabel =
      job.status === 'done'
        ? 'Selesai'
        : job.status === 'running'
        ? 'Diproses...'
        : job.status === 'error'
        ? 'Gagal'
        : 'Menunggu';

    const row = document.createElement('div');
    row.className = 'queue-item';
    row.innerHTML = `
      <div style="min-width:0;">
        <div class="history-text">${escapeHtml(job.text)}</div>
        <div class="history-sub">${escapeHtml(job.title)}</div>
      </div>
      <div class="btn-row">
        <span class="badge ${badgeClass}">${statusLabel}</span>
        ${job.status !== 'running' ? `<button class="chip" data-qdel="${job.id}">✕</button>` : ''}
      </div>
    `;
    list.appendChild(row);
  }
}

async function runProductionQueue() {
  if (isGenerating || productionQueue.length === 0) return;
  showErrorBox('tts-error-box', null);

  isGenerating = true;
  $('btn-generate').disabled = true;
  $('btn-run-queue').disabled = true;
  $('btn-cancel-gen').classList.remove('hidden');

  let completed = 0;
  try {
    for (const job of productionQueue) {
      if (job.status === 'done') continue;
      if (engineManager.activeSynthesisAbort) break;

      job.status = 'running';
      renderQueue();
      try {
        await executeJob(job, { autoPlay: false });
        job.status = 'done';
        completed++;
      } catch (err) {
        job.status = 'error';
        showErrorBox('tts-error-box', `Antrean gagal pada "${job.text.slice(0, 32)}...": ${err.message}`);
        if (engineManager.activeSynthesisAbort) break;
      }
      renderQueue();
    }
    if (completed > 0) showToast(`${completed} pekerjaan antrean selesai diproduksi!`);
    if (prefs.autoUnloadRam) {
      engineManager.unload('all');
      updateEngineStatusBadges();
    }
  } finally {
    isGenerating = false;
    $('btn-generate').disabled = false;
    $('btn-run-queue').disabled = false;
    $('btn-cancel-gen').classList.add('hidden');
    setProgress(false);
  }
}

// ─── Studio Waveform Player & Persistent History ────────────────────────────

function loadAudioIntoPlayer({ pcm, sampleRate = 24000, peaks, title, duration, latencyMs, engine, autoPlay = true }) {
  if (currentAudio?.wavUrl) URL.revokeObjectURL(currentAudio.wavUrl);
  const wavBlob = encodeWav(pcm, sampleRate);
  const wavUrl = URL.createObjectURL(wavBlob);
  const finalPeaks = peaks || computeWaveformPeaks(pcm, 72);
  const dur = duration || pcm.length / sampleRate;

  currentAudio = { pcm, sampleRate, wavBlob, wavUrl, peaks: finalPeaks, title, duration: dur, engine };

  const audioEl = $('audio-el');
  audioEl.src = wavUrl;
  audioEl.currentTime = 0;

  $('player-card').classList.remove('hidden');
  $('player-title').textContent = title;
  $('player-metrics').textContent = `${dur.toFixed(1)}s${latencyMs ? ` • ${latencyMs} ms` : ''}`;
  $('player-time').textContent = `0:00 / ${fmtTime(dur)}`;

  drawWaveform($('waveform-canvas'), finalPeaks, 0);
  if (autoPlay) audioEl.play().catch(() => {});
}

async function refreshHistoryFromDb() {
  audioHistory = await listAudioHistory();
  renderHistory();
}

function renderHistory() {
  const card = $('history-card');
  const list = $('history-list');
  if (audioHistory.length === 0) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  list.innerHTML = '';

  for (const item of audioHistory) {
    const timeStr = new Date(item.createdAt || Date.now()).toLocaleTimeString('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
    });
    const row = document.createElement('div');
    row.className = 'history-item';
    row.innerHTML = `
      <div style="min-width:0;">
        <div class="history-text" style="font-weight:600;">${escapeHtml(item.title)}</div>
        <div class="history-sub">${escapeHtml(item.text.slice(0, 60))}${item.text.length > 60 ? '…' : ''} • ${Number(item.duration || 0).toFixed(1)}s • ${timeStr}</div>
      </div>
      <div class="btn-row">
        <button class="btn btn-secondary btn-sm" data-hplay="${item.id}">Putar</button>
        <button class="btn btn-secondary btn-sm" data-hrename="${item.id}">Rename</button>
        <button class="btn btn-danger btn-sm" data-hdel="${item.id}">Hapus</button>
      </div>
    `;
    list.appendChild(row);
  }
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ─── Voice Studio & Voice Library (Phase 5) ─────────────────────────────────

async function refreshSavedVoices() {
  savedVoices = await listSavedVoices();
  selectEngine(activeEngine, $('tts-voice').value.replace(/^saved:/, ''));
  renderVoiceStudioAndLibrary();
}

function renderVoiceStudioAndLibrary() {
  // 1. Saved Personal & Cloned Voices
  $('saved-voices-count').textContent = String(savedVoices.length);
  const savedGrid = $('saved-voices-grid');
  if (savedVoices.length === 0) {
    savedGrid.innerHTML =
      '<p style="font-size:13px;color:var(--text-muted);margin:0;">Belum ada profil suara pribadi. Buat di Voice Studio di atas atau di tab Voice Cloning.</p>';
  } else {
    savedGrid.innerHTML = '';
    for (const pv of savedVoices) {
      const tag =
        pv.kind === 'neural-clone'
          ? 'Neural Clone'
          : pv.kind === 'acoustic-clone'
          ? 'Acoustic Clone'
          : 'Voice Studio';
      const engLabel = pv.engine === 'omnivoice' ? 'OmniVoice Pro' : 'ArboTTS Fast';
      const card = document.createElement('div');
      card.className = 'voice-card';
      card.innerHTML = `
        <div class="voice-card-top">
          <div>
            <div class="voice-name">★ ${escapeHtml(pv.name)}</div>
            <div style="font-size:12px;color:var(--text-dim);">${escapeHtml(engLabel)} • Kecepatan ${Number(pv.defaultSpeed || 1).toFixed(2)}x</div>
          </div>
          <span class="badge ${pv.kind === 'neural-clone' ? 'accent' : 'green'}">${tag}</span>
        </div>
        <p class="voice-desc">${escapeHtml(pv.description || pv.refText || pv.instruct || 'Profil suara tersimpan lokal.')}</p>
        <div class="btn-row" style="margin-top:auto;">
          <button class="btn btn-primary btn-sm" data-svuse="${pv.id}">Pakai Suara</button>
          <button class="btn btn-secondary btn-sm" data-svpreview="${pv.id}">Preview</button>
          <button class="btn btn-danger btn-sm" data-svdel="${pv.id}">Hapus</button>
        </div>
      `;
      savedGrid.appendChild(card);
    }
  }

  // 2. Built-in Voice Library
  const grid = $('voice-library-grid');
  grid.innerHTML = '';

  const allVoices = [
    ...ARBO_VOICES.map((v) => ({ ...v, engine: 'arbo', engineLabel: 'ArboTTS Fast (9 MB)' })),
    ...OMNIVOICE_VOICES.filter((v) => v.id !== 'omni-custom').map((v) => ({
      ...v,
      engine: 'omnivoice',
      engineLabel: 'OmniVoice Pro (WebGPU)',
    })),
  ];

  const filtered = allVoices.filter((v) => {
    if (voiceFilter === 'all') return true;
    if (voiceFilter === 'arbo' || voiceFilter === 'omnivoice') return v.engine === voiceFilter;
    return v.gender === voiceFilter;
  });

  for (const v of filtered) {
    const card = document.createElement('div');
    card.className = 'voice-card';
    const genderBadge = v.gender === 'male' ? 'Pria' : 'Wanita';
    card.innerHTML = `
      <div class="voice-card-top">
        <div>
          <div class="voice-name">${escapeHtml(v.name)}</div>
          <div style="font-size:12px;color:var(--text-dim);">${escapeHtml(v.engineLabel)}</div>
        </div>
        <span class="badge ${v.gender === 'male' ? 'accent' : 'green'}">${genderBadge}</span>
      </div>
      <p class="voice-desc">${escapeHtml(v.desc || v.persona || '')}</p>
      <div class="btn-row" style="margin-top:auto;">
        <button class="btn btn-secondary btn-sm" data-vpreview="${v.id}" data-vengine="${v.engine}">Preview</button>
        <button class="btn btn-primary btn-sm" data-vuse="${v.id}" data-vengine="${v.engine}">Pakai Suara</button>
      </div>
    `;
    grid.appendChild(card);
  }
}

// ─── Voice Cloning Workflow (Phase 6) ───────────────────────────────────────

function setCloneMode(mode) {
  cloneMode = mode;
  $('btn-clone-mode-neural').classList.toggle('active', mode === 'neural');
  $('btn-clone-mode-acoustic').classList.toggle('active', mode === 'acoustic');
  $('clone-neural-fields').classList.toggle('hidden', mode !== 'neural');
  $('clone-acoustic-metrics').classList.toggle('hidden', mode !== 'acoustic');
  showErrorBox('clone-error-box', null);
}

function setCloneProgress(visible, detail = '', percent = null) {
  $('clone-progress').classList.toggle('hidden', !visible);
  if (!visible) return;
  $('clone-progress-detail').textContent = detail;
  $('clone-progress-pct').textContent = percent != null ? `${percent}%` : '...';
  $('clone-progress-bar').style.width = `${Math.max(5, percent ?? 25)}%`;
}

async function handleCloneAudioLoaded(blob, label) {
  showErrorBox('clone-error-box', null);
  try {
    $('clone-file-label').textContent = `Memuat ${label}...`;
    const audioBuf = await trimEditor.loadBlob(blob);
    hasCloneAudio = true;

    $('clone-source-badge').textContent = `${audioBuf.duration.toFixed(1)} dtk`;
    $('clone-source-badge').className = 'badge green';
    $('clone-file-label').textContent = `Siap: ${label} (ketuk untuk ganti)`;
    $('clone-trim-card').classList.remove('hidden');
    $('clone-save-card').classList.remove('hidden');

    // Run lightweight acoustic analysis right away so acoustic mode metrics are ready
    const analysis = analyzeReferenceAudio(audioBuf);
    $('clone-f0').textContent = `${analysis.f0} Hz`;
    $('clone-gender').textContent = analysis.gender === 'female' ? 'Wanita' : 'Pria';
    $('clone-semi').textContent = `${analysis.semitones > 0 ? '+' : ''}${analysis.semitones} st`;

    trimEditor.render();
    showToast('Audio dimuat ke Trim Editor. Pilih potongan 5–15 detik terbaik.');
  } catch (err) {
    showErrorBox('clone-error-box', `Gagal membaca file audio: ${err.message}`);
    $('clone-file-label').textContent = 'Ketuk untuk unggah audio (WAV, MP3, M4A)';
  }
}

async function handleWhisperTranscribe() {
  if (!hasCloneAudio || isCloningBusy) return;
  showErrorBox('clone-error-box', null);

  const ok = window.confirm(
    'Auto-transkrip menggunakan Whisper large-v3-turbo (~936 MB dari Hugging Face). Kamu juga bisa ketik transkrip manual agar lebih cepat dan hemat storage. Tetap jalankan Whisper?'
  );
  if (!ok) return;

  isCloningBusy = true;
  $('btn-whisper-asr').disabled = true;
  $('btn-create-clone').disabled = true;
  $('btn-cancel-clone').classList.remove('hidden');
  setCloneProgress(true, 'Menyiapkan audio 16 kHz untuk Whisper...', 5);

  try {
    const pcm16k = await trimEditor.getTrimmedPcm(16000);
    const res = await engineManager.transcribeReferenceAudio(pcm16k, (p) => {
      setCloneProgress(true, p.detail, p.percent);
    });
    $('clone-ref-text').value = res.text.trim();
    showToast('Transkrip otomatis selesai! Periksa kembali ketepatan teksnya.');
  } catch (err) {
    showErrorBox('clone-error-box', err.message || 'Gagal menjalankan Whisper.');
  } finally {
    isCloningBusy = false;
    $('btn-whisper-asr').disabled = false;
    $('btn-create-clone').disabled = false;
    $('btn-cancel-clone').classList.add('hidden');
    setCloneProgress(false);
  }
}

async function handleCreateCloneProfile() {
  if (!hasCloneAudio || isCloningBusy) return;
  showErrorBox('clone-error-box', null);

  const name = ($('clone-profile-name').value || '').trim() || `Suara Clone ${savedVoices.length + 1}`;
  const description = ($('clone-profile-desc').value || '').trim();

  if (cloneMode === 'acoustic') {
    try {
      const trimmedBuf = await trimEditor.getTrimmedAudioBuffer();
      const analysis = analyzeReferenceAudio(trimmedBuf);
      const profile = await saveVoiceProfile({
        name,
        description: description || `Acoustic clone (${analysis.gender === 'female' ? 'Wanita' : 'Pria'}, ${analysis.f0} Hz)`,
        engine: 'arbo',
        kind: 'acoustic-clone',
        baseSpeaker: analysis.baseSpeakerId === 1 ? 'arba' : 'arbo',
        dsp: analysis.recipe,
        defaultSpeed: 1.0,
      });
      await refreshSavedVoices();
      showToast(`Profil "${profile.name}" disimpan!`);
      selectEngine('arbo', profile.id);
      switchView('tts');
    } catch (err) {
      showErrorBox('clone-error-box', err.message || 'Gagal membuat profil acoustic clone.');
    }
    return;
  }

  // Neural Zero-Shot Voice Cloning (HiggsAudioV2 622 MB Encoder)
  const refText = ($('clone-ref-text').value || '').trim();
  if (!refText) {
    showErrorBox(
      'clone-error-box',
      'Masukkan transkrip kata-kata yang diucapkan di potongan audio (atau klik Auto-Transkrip Whisper) agar hasil cloning akurat.'
    );
    return;
  }

  const ok = window.confirm(
    'Neural Zero-Shot Cloning menggunakan HiggsAudioV2 Voice Encoder (~622 MB dari Hugging Face, disimpan di browser). Model TTS akan dilepas sementara dari RAM agar aman di iPhone. Lanjutkan?'
  );
  if (!ok) return;

  isCloningBusy = true;
  $('btn-create-clone').disabled = true;
  $('btn-whisper-asr').disabled = true;
  $('btn-cancel-clone').classList.remove('hidden');
  setCloneProgress(true, 'Menyiapkan potongan audio 24 kHz...', 5);

  try {
    const pcm24k = await trimEditor.getTrimmedPcm(24000);
    const enc = await engineManager.encodeVoiceReference(pcm24k, (p) => {
      setCloneProgress(true, p.detail, p.percent);
    });

    const profile = await saveVoiceProfile({
      name,
      description: description || `Neural Clone (${enc.duration.toFixed(1)} dtk • ${enc.tokenCount} token)`,
      engine: 'omnivoice',
      kind: 'neural-clone',
      refTokens: enc.tokens, // Int32Array stored locally in IndexedDB
      refText,
      defaultSpeed: 1.0,
    });

    await refreshSavedVoices();
    showToast(`Profil Neural Voice Clone "${profile.name}" berhasil disimpan!`);
    selectEngine('omnivoice', profile.id);
    switchView('tts');
  } catch (err) {
    console.error('[Clone]', err);
    showErrorBox('clone-error-box', err.message || 'Gagal mengekstrak voice embedding.');
  } finally {
    isCloningBusy = false;
    $('btn-create-clone').disabled = false;
    $('btn-whisper-asr').disabled = false;
    $('btn-cancel-clone').classList.add('hidden');
    setCloneProgress(false);
  }
}

// ─── Model Manager & Diagnostics UI ─────────────────────────────────────────

async function refreshModelManagerUI() {
  modelStates = await inspectModels();
  updateEngineStatusBadges();

  const est = await getStorageEstimate();
  const usedBytes =
    (modelStates['arbo-paradee-8m']?.cachedBytes || 0) +
    (modelStates['omnivoice-core']?.cachedBytes || 0);
  $('storage-usage-text').textContent = `Model terpasang: ${formatBytes(usedBytes)} (Total situs: ${formatBytes(est.usage)})`;
  $('storage-quota-text').textContent = est.quota ? `Kuota: ${formatBytes(est.quota)}` : '';
  const pct = est.quota ? Math.min(100, Math.round((est.usage / est.quota) * 100)) : 0;
  $('storage-bar').style.width = `${Math.max(usedBytes > 0 ? 3 : 0, pct)}%`;

  const container = $('model-manager-list');
  container.innerHTML = '';

  for (const m of MODEL_CATALOG) {
    const st = modelStates[m.id] || { installed: false, partial: false, cachedBytes: 0, totalBytes: m.sizeBytes };
    const statusBadge = st.installed
      ? '<span class="badge green">Terpasang</span>'
      : st.partial
      ? `<span class="badge amber">Sebagian (${formatBytes(st.cachedBytes)})</span>`
      : '<span class="badge">Belum Diunduh</span>';

    const card = document.createElement('div');
    card.className = 'model-card';
    card.innerHTML = `
      <div class="card-header" style="margin-bottom:6px;">
        <div>
          <div style="font-weight:700;font-size:15.5px;">${escapeHtml(m.name)}</div>
          <div style="font-size:12px;color:var(--text-muted);">${escapeHtml(m.badge)}</div>
        </div>
        ${statusBadge}
      </div>
      <p style="font-size:13px;color:var(--text-muted);margin:6px 0 10px;">${escapeHtml(m.description)}</p>
      <div class="model-meta-grid">
        <div class="meta-pill"><span>Ukuran</span><strong>${escapeHtml(m.sizeLabel)}</strong></div>
        <div class="meta-pill"><span>Runtime</span><strong>${escapeHtml(m.runtime)}</strong></div>
        <div class="meta-pill"><span>Sumber</span><strong>${escapeHtml(m.sourceLabel)}</strong></div>
        <div class="meta-pill"><span>Lisensi</span><strong>${escapeHtml(m.license)}</strong></div>
      </div>
      <div class="progress-wrap hidden" id="dl-wrap-${m.id}" style="margin-bottom:10px;">
        <div class="progress-head">
          <span id="dl-detail-${m.id}">Mengunduh...</span>
          <span id="dl-pct-${m.id}">0%</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" id="dl-bar-${m.id}"></div>
        </div>
      </div>
      <div class="btn-row">
        <button class="btn btn-primary btn-sm" data-dl-model="${m.id}">
          ${st.installed ? 'Unduh Ulang' : st.partial ? 'Lanjutkan Unduhan' : 'Unduh Model'}
        </button>
        <button class="btn btn-danger btn-sm hidden" id="btn-cancel-dl-${m.id}" data-cancel-model="${m.id}">Batalkan</button>
        ${st.installed || st.partial ? `<button class="btn btn-danger btn-sm" data-del-model="${m.id}">Hapus Model</button>` : ''}
      </div>
    `;
    container.appendChild(card);
  }

  if (capabilities) {
    const plat = capabilities.isIOS ? 'iOS / iPadOS' : capabilities.isAndroid ? 'Android' : 'Desktop';
    $('diag-platform').textContent = `${plat}${capabilities.isSafari ? ' • Safari' : ''}`;
    $('diag-grid').innerHTML = `
      <div class="meta-pill"><span>WebGPU</span><strong>${capabilities.hasWebGPU ? 'Tersedia' : 'Tidak Ada'}</strong></div>
      <div class="meta-pill"><span>Shader F16</span><strong>${capabilities.hasShaderF16 ? 'Didukung' : 'Tidak'}</strong></div>
      <div class="meta-pill"><span>WASM SIMD</span><strong>${capabilities.hasWasmSimd ? 'Aktif' : 'Standar'}</strong></div>
      <div class="meta-pill"><span>OPFS Disk</span><strong>${capabilities.hasOPFS ? 'Tersedia' : 'Cache API'}</strong></div>
    `;
  }
}

async function handleModelDownload(modelId) {
  const wrap = $(`dl-wrap-${modelId}`);
  const detail = $(`dl-detail-${modelId}`);
  const pctEl = $(`dl-pct-${modelId}`);
  const bar = $(`dl-bar-${modelId}`);
  const cancelBtn = $(`btn-cancel-dl-${modelId}`);

  wrap?.classList.remove('hidden');
  cancelBtn?.classList.remove('hidden');

  try {
    if (modelId === 'arbo-paradee-8m') {
      await downloadArboModel((p) => {
        if (detail) detail.textContent = p.detail;
        if (pctEl) pctEl.textContent = `${p.percent}%`;
        if (bar) bar.style.width = `${p.percent}%`;
      });
      showToast('ArboTTS Paradee-8M berhasil diunduh!');
    } else if (modelId === 'omnivoice-core') {
      await engineManager.ensureOmniVoiceReady({
        onStatus: (p) => {
          if (detail) detail.textContent = p.detail;
          const pct = p.percent ?? 15;
          if (pctEl) pctEl.textContent = p.percent != null ? `${p.percent}%` : '...';
          if (bar) bar.style.width = `${pct}%`;
        },
      });
      showToast('OmniVoice Multilingual siap digunakan!');
    }
  } catch (err) {
    if (err.name === 'AbortError') showToast('Unduhan dibatalkan.');
    else showToast(err.message || 'Unduhan gagal. Coba lagi.');
  } finally {
    await refreshModelManagerUI();
  }
}

// ─── Initialization & Event Wiring ──────────────────────────────────────────

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  capabilities = {
    isIOS: false,
    isAndroid: false,
    isMobile: false,
    isSafari: false,
    lowMemory: false,
    hasWebGPU: false,
    hasShaderF16: false,
    hasWasmSimd: true,
    hasOPFS: false,
    canRunOmniVoiceWebGPU: false,
    canRunOmniVoice: true,
  };
  engineManager = new EngineManager(capabilities);
  trimEditor = new TrimEditor({
    canvas: $('trim-canvas'),
    startSlider: $('trim-start'),
    endSlider: $('trim-end'),
    infoEl: $('trim-info'),
  });

  // Restore saved preferences
  $('pref-auto-unload').checked = !!prefs.autoUnloadRam;
  $('tts-quality').value = String(prefs.omniQuality || 20);

  selectEngine('arbo');
  renderVoiceStudioAndLibrary();
  updateCharCount();

  // Navigation
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.getAttribute('data-view')));
  });

  // Engine & TTS Controls
  $('btn-engine-arbo').addEventListener('click', () => selectEngine('arbo'));
  $('btn-engine-omni').addEventListener('click', () => selectEngine('omnivoice'));
  $('tts-voice').addEventListener('change', updateVoiceSelectionDetails);
  $('tts-quality').addEventListener('change', (e) => {
    prefs = savePrefs({ omniQuality: parseInt(e.target.value, 10) || 20 });
  });

  $('tts-speed').addEventListener('input', (e) => {
    $('tts-speed-val').textContent = `${parseFloat(e.target.value).toFixed(2)}x`;
  });
  $('tts-pause').addEventListener('input', (e) => {
    $('tts-pause-val').textContent = `${e.target.value} ms`;
  });
  $('tts-text').addEventListener('input', updateCharCount);

  document.querySelectorAll('[data-sample]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.getAttribute('data-sample');
      $('tts-text').value = SAMPLES[k] || '';
      $('tts-lang').value = k === 'en' ? 'en' : 'id';
      updateCharCount();
    });
  });
  $('btn-insert-pause').addEventListener('click', () => {
    const ta = $('tts-text');
    const pos = ta.selectionStart ?? ta.value.length;
    ta.value = `${ta.value.slice(0, pos)} [pause 0.8s] ${ta.value.slice(pos)}`;
    updateCharCount();
    ta.focus();
  });
  $('btn-clear-text').addEventListener('click', () => {
    $('tts-text').value = '';
    updateCharCount();
  });

  $('btn-preview-voice').addEventListener('click', () => {
    const lang = $('tts-lang').value;
    const sample =
      lang === 'en'
        ? 'Hello, this is a voice preview from AI Voice Studio.'
        : 'Halo, ini adalah contoh suara dari AI Voice Studio.';
    handleGenerate({ text: sample, title: 'Preview Suara' });
  });
  $('btn-generate').addEventListener('click', () => handleGenerate());
  $('btn-cancel-gen').addEventListener('click', () => {
    engineManager.cancelSynthesis();
    showToast('Membatalkan proses...');
  });

  // Production Queue
  $('btn-add-queue').addEventListener('click', () => {
    const job = buildCurrentJobSpec();
    if (!job.text) return showToast('Masukkan naskah sebelum menambah ke antrean.');
    productionQueue.push(job);
    renderQueue();
    showToast(`Ditambahkan ke antrean (#${productionQueue.length})`);
  });
  $('btn-run-queue').addEventListener('click', runProductionQueue);
  $('btn-clear-queue').addEventListener('click', () => {
    productionQueue = productionQueue.filter((j) => j.status === 'running');
    renderQueue();
  });
  $('queue-list').addEventListener('click', (e) => {
    const delId = e.target.getAttribute('data-qdel');
    if (delId) {
      productionQueue = productionQueue.filter((j) => j.id !== delId);
      renderQueue();
    }
  });

  // Audio Player & Export
  const audioEl = $('audio-el');
  $('btn-play-pause').addEventListener('click', () => {
    if (audioEl.paused) audioEl.play().catch(() => {});
    else audioEl.pause();
  });
  audioEl.addEventListener('play', () => {
    $('icon-play').classList.add('hidden');
    $('icon-pause').classList.remove('hidden');
  });
  audioEl.addEventListener('pause', () => {
    $('icon-play').classList.remove('hidden');
    $('icon-pause').classList.add('hidden');
  });
  audioEl.addEventListener('timeupdate', () => {
    if (!currentAudio) return;
    const dur = audioEl.duration || currentAudio.duration || 1;
    const prog = Math.min(1, audioEl.currentTime / dur);
    $('player-time').textContent = `${fmtTime(audioEl.currentTime)} / ${fmtTime(dur)}`;
    drawWaveform($('waveform-canvas'), currentAudio.peaks, prog);
  });
  $('waveform-canvas').addEventListener('click', (e) => {
    if (!currentAudio || !audioEl.duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    audioEl.currentTime = ratio * audioEl.duration;
  });

  $('btn-dl-wav').addEventListener('click', () => {
    if (!currentAudio) return;
    const safeName = currentAudio.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32);
    triggerDownload(currentAudio.wavBlob, `${safeName || 'ai-voice'}-${Date.now()}.wav`);
  });
  $('btn-dl-mp3').addEventListener('click', () => {
    if (!currentAudio) return;
    try {
      const mp3Blob = encodeMp3(currentAudio.pcm, currentAudio.sampleRate, {
        title: currentAudio.title,
        artist: 'AI Voice Studio',
      });
      const safeName = currentAudio.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32);
      triggerDownload(mp3Blob, `${safeName || 'ai-voice'}-${Date.now()}.mp3`);
    } catch (err) {
      showToast(`Export MP3 gagal: ${err.message}`);
    }
  });

  // Persistent History Actions
  $('history-list').addEventListener('click', async (e) => {
    const playId = e.target.getAttribute('data-hplay');
    const renameId = e.target.getAttribute('data-hrename');
    const delId = e.target.getAttribute('data-hdel');
    if (playId) {
      const item = audioHistory.find((x) => x.id === playId);
      if (item) loadAudioIntoPlayer({ ...item, autoPlay: true });
    } else if (renameId) {
      const item = audioHistory.find((x) => x.id === renameId);
      if (!item) return;
      const next = window.prompt('Ubah nama audio:', item.title);
      if (next && next.trim()) {
        await renameAudioHistoryItem(renameId, next.trim());
        await refreshHistoryFromDb();
        showToast('Nama audio diperbarui.');
      }
    } else if (delId) {
      await deleteAudioHistoryItem(delId);
      await refreshHistoryFromDb();
    }
  });
  $('btn-clear-history').addEventListener('click', async () => {
    if (!window.confirm('Hapus seluruh riwayat audio tersimpan?')) return;
    await clearAudioHistory();
    await refreshHistoryFromDb();
    showToast('Riwayat audio dibersihkan.');
  });

  // Voice Studio Form (Phase 5)
  $('btn-toggle-studio-form').addEventListener('click', () => {
    $('studio-form-wrap').classList.toggle('hidden');
  });
  $('vs-engine').addEventListener('change', (e) => {
    const isOmni = e.target.value === 'omnivoice';
    $('vs-omni-opts').classList.toggle('hidden', !isOmni);
    $('vs-arbo-opts').classList.toggle('hidden', isOmni);
  });
  $('vs-speed').addEventListener('input', (e) => {
    $('vs-speed-val').textContent = `${parseFloat(e.target.value).toFixed(2)}x`;
  });
  $('vs-arbo-pitch').addEventListener('input', (e) => {
    const v = parseFloat(e.target.value);
    $('vs-arbo-pitch-val').textContent = `${v > 0 ? '+' : ''}${v.toFixed(1)} st`;
  });
  $('btn-save-studio-voice').addEventListener('click', async () => {
    const name = ($('vs-name').value || '').trim();
    if (!name) return showToast('Masukkan nama profil suara.');
    const engine = $('vs-engine').value;
    const description = ($('vs-desc').value || '').trim();
    const defaultSpeed = parseFloat($('vs-speed').value) || 1.0;

    let extra = {};
    if (engine === 'omnivoice') {
      extra = {
        instruct: `${$('vs-gender').value}, ${$('vs-pitch').value}`,
      };
    } else {
      const pitch = parseFloat($('vs-arbo-pitch').value) || 0;
      const tone = $('vs-arbo-tone').value;
      const dsp = {};
      if (pitch !== 0) dsp.pitch_shift_semitones = pitch;
      if (tone === 'warm') dsp.lowpass_warmth_hz = 5500;
      if (tone === 'bright') {
        dsp.presence_boost_hz = 3800;
        dsp.presence_gain = 0.3;
      }
      extra = { baseSpeaker: 'arbo', dsp };
    }

    await saveVoiceProfile({
      name,
      description,
      engine,
      kind: 'studio',
      defaultSpeed,
      ...extra,
    });
    $('vs-name').value = '';
    $('vs-desc').value = '';
    $('studio-form-wrap').classList.add('hidden');
    await refreshSavedVoices();
    showToast(`Profil "${name}" berhasil disimpan!`);
  });

  // Saved Voices Actions
  $('saved-voices-grid').addEventListener('click', async (e) => {
    const useId = e.target.getAttribute('data-svuse');
    const prevId = e.target.getAttribute('data-svpreview');
    const delId = e.target.getAttribute('data-svdel');
    if (useId) {
      const p = savedVoices.find((v) => v.id === useId);
      if (!p) return;
      selectEngine(p.engine, p.id);
      switchView('tts');
      showToast(`Menggunakan suara "${p.name}"`);
    } else if (prevId) {
      const p = savedVoices.find((v) => v.id === prevId);
      if (!p) return;
      selectEngine(p.engine, p.id);
      switchView('tts');
      handleGenerate({
        text: 'Halo, ini adalah preview profil suara pribadi saya di AI Voice Studio.',
        engine: p.engine,
        savedProfile: p,
        title: `Preview • ${p.name}`,
      });
    } else if (delId) {
      if (!window.confirm('Hapus profil suara ini secara permanen?')) return;
      await deleteVoiceProfile(delId);
      await refreshSavedVoices();
      showToast('Profil suara dihapus.');
    }
  });

  // Built-in Voice Library Filters & Actions
  document.querySelectorAll('[data-vfilter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      voiceFilter = btn.getAttribute('data-vfilter');
      document.querySelectorAll('[data-vfilter]').forEach((b) => {
        b.style.borderColor = b === btn ? 'var(--accent)' : '';
        b.style.color = b === btn ? 'var(--text)' : '';
      });
      renderVoiceStudioAndLibrary();
    });
  });
  $('voice-library-grid').addEventListener('click', (e) => {
    const useId = e.target.getAttribute('data-vuse');
    const prevId = e.target.getAttribute('data-vpreview');
    const eng = e.target.getAttribute('data-vengine');
    if (useId && eng) {
      selectEngine(eng, useId);
      switchView('tts');
      showToast('Suara dipilih!');
    } else if (prevId && eng) {
      selectEngine(eng, prevId);
      switchView('tts');
      handleGenerate({
        text: 'Halo, ini adalah contoh suara dari AI Voice Studio.',
        engine: eng,
        title: 'Preview Library',
      });
    }
  });

  // Voice Cloning Events (Phase 6)
  $('btn-clone-mode-neural').addEventListener('click', () => setCloneMode('neural'));
  $('btn-clone-mode-acoustic').addEventListener('click', () => setCloneMode('acoustic'));

  const dropzone = $('clone-dropzone');
  const fileInput = $('clone-file');
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer.files?.[0]) handleCloneAudioLoaded(e.dataTransfer.files[0], e.dataTransfer.files[0].name);
  });
  fileInput.addEventListener('change', (e) => {
    if (e.target.files?.[0]) handleCloneAudioLoaded(e.target.files[0], e.target.files[0].name);
  });

  $('btn-rec-start').addEventListener('click', async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recordedChunks = [];
      mediaRecorder = new MediaRecorder(stream);
      mediaRecorder.ondataavailable = (ev) => { if (ev.data.size > 0) recordedChunks.push(ev.data); };
      mediaRecorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(recordedChunks, { type: mediaRecorder.mimeType || 'audio/webm' });
        handleCloneAudioLoaded(blob, 'Rekaman Mikrofon');
      };
      mediaRecorder.start();
      $('btn-rec-start').classList.add('hidden');
      $('btn-rec-stop').classList.remove('hidden');
      $('rec-status').classList.remove('hidden');
    } catch (err) {
      showErrorBox('clone-error-box', `Mikrofon tidak dapat diakses: ${err.message}`);
    }
  });
  $('btn-rec-stop').addEventListener('click', () => {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
    $('btn-rec-start').classList.remove('hidden');
    $('btn-rec-stop').classList.add('hidden');
    $('rec-status').classList.add('hidden');
  });

  $('btn-trim-play').addEventListener('click', () => trimEditor?.playSelection());
  $('btn-whisper-asr').addEventListener('click', handleWhisperTranscribe);
  $('btn-create-clone').addEventListener('click', handleCreateCloneProfile);
  $('btn-cancel-clone').addEventListener('click', () => {
    engineManager.unload('encoder');
    engineManager.unload('asr');
    showToast('Proses cloning dibatalkan.');
  });

  // Model Manager & Settings Events
  $('btn-refresh-storage').addEventListener('click', refreshModelManagerUI);
  $('pref-auto-unload').addEventListener('change', (e) => {
    prefs = savePrefs({ autoUnloadRam: e.target.checked });
    showToast(e.target.checked ? 'Auto-unload RAM aktif.' : 'Auto-unload RAM dimatikan.');
  });
  $('btn-unload-ram').addEventListener('click', () => {
    engineManager.unload('all');
    updateEngineStatusBadges();
    showToast('Semua model aktif dilepas dari RAM/GPU.');
  });
  $('model-manager-list').addEventListener('click', async (e) => {
    const dlId = e.target.getAttribute('data-dl-model');
    const cancelId = e.target.getAttribute('data-cancel-model');
    const delId = e.target.getAttribute('data-del-model');

    if (dlId) {
      handleModelDownload(dlId);
    } else if (cancelId) {
      cancelModelDownload(cancelId);
      if (cancelId === 'omnivoice-core') engineManager.unload('omnivoice');
      showToast('Unduhan dibatalkan.');
      refreshModelManagerUI();
    } else if (delId) {
      if (!window.confirm('Hapus file model ini dari penyimpanan browser?')) return;
      engineManager.unload(delId === 'arbo-paradee-8m' ? 'arbo' : 'omnivoice');
      await deleteModel(delId);
      showToast('Model dihapus dari penyimpanan lokal.');
      refreshModelManagerUI();
    }
  });

  // Non-blocking async initialization (hardware + IndexedDB voices/history + cached models)
  try {
    const [caps, models, voices, hist] = await Promise.all([
      detectDeviceCapabilities(),
      inspectModels(),
      listSavedVoices(),
      listAudioHistory(),
    ]);
    capabilities = caps;
    engineManager.capabilities = caps;
    modelStates = models;
    savedVoices = voices;
    audioHistory = hist;

    const dot = $('sidebar-dot');
    const statusText = $('sidebar-status-text');
    if (capabilities.canRunOmniVoiceWebGPU) {
      dot.classList.add('ready');
      statusText.textContent = 'WebGPU f16 & WASM Siap';
      $('mobile-engine-badge').textContent = 'WebGPU + WASM Ready';
    } else {
      dot.classList.add('warn');
      statusText.textContent = 'WASM SIMD Aktif (No WebGPU f16)';
      $('mobile-engine-badge').textContent = 'WASM SIMD Ready';
    }

    selectEngine(activeEngine);
    renderVoiceStudioAndLibrary();
    renderHistory();
  } catch (err) {
    console.warn('[init] async warning:', err);
  }
}

function updateCharCount() {
  const len = ($('tts-text').value || '').length;
  $('tts-char-count').textContent = `${len} karakter`;
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
