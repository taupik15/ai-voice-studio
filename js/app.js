/**
 * AI Voice Studio — Main Application Controller (MVP v0.1)
 * Connects mobile-first UI, Model Manager, Dual AI Engine (ArboTTS + OmniVoice),
 * Studio Waveform Player (WAV/MP3), Acoustic Voice Cloning, and Voice Library.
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
import { analyzeReferenceAudio } from './arbo/dsp.js';

// ─── App State ──────────────────────────────────────────────────────────────

let capabilities = null;
let engineManager = null;
let modelStates = {};
let activeEngine = 'arbo';
let isGenerating = false;

let currentAudio = null; // { pcm, sampleRate, wavBlob, wavUrl, peaks, title, duration }
let audioHistory = [];
let voiceFilter = 'all';

// Voice Cloning state
let cloneAnalysis = null;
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
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

// ─── Navigation ─────────────────────────────────────────────────────────────

function switchView(viewId) {
  document.querySelectorAll('.view').forEach((v) => v.classList.add('hidden'));
  const target = $(`view-${viewId}`);
  if (target) target.classList.remove('hidden');

  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-view') === viewId);
  });

  if (viewId === 'settings') {
    refreshModelManagerUI();
  }
  window.scrollTo({ top: 0, behavior: 'instant' });
}

// ─── Engine & Controls UI ───────────────────────────────────────────────────

function selectEngine(engineId) {
  activeEngine = engineId;
  $('btn-engine-arbo').classList.toggle('active', engineId === 'arbo');
  $('btn-engine-omni').classList.toggle('active', engineId === 'omnivoice');

  // Compatibility warning for OmniVoice (never silently degrade)
  const warnEl = $('omni-compat-warning');
  if (engineId === 'omnivoice' && capabilities && !capabilities.canRunOmniVoiceWebGPU) {
    warnEl.classList.remove('hidden');
    if (capabilities.lowMemory) {
      warnEl.innerHTML =
        '<strong>Perangkat belum mendukung OmniVoice WebGPU:</strong> Browser HP ini tidak memiliki fitur WebGPU <code>shader-f16</code> (membutuhkan Safari iOS 26+ atau Chrome Android 121+). Gunakan <strong>ArboTTS Fast (9 MB)</strong> yang berjalan lancar di perangkat ini.';
    } else {
      warnEl.innerHTML =
        '<strong>WebGPU f16 tidak terdeteksi:</strong> Di desktop, OmniVoice dapat berjalan dengan mode fallback CPU (ONNX WASM), namun prosesnya jauh lebih lambat. Untuk hasil instan Bahasa Indonesia/Inggris, gunakan <strong>ArboTTS Fast</strong>.';
    }
  } else {
    warnEl.classList.add('hidden');
  }

  // Populate Languages (verified only per engine)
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

  // Populate Voices
  const voiceSelect = $('tts-voice');
  voiceSelect.innerHTML = '';
  const voices = engineId === 'arbo' ? ARBO_VOICES : OMNIVOICE_VOICES;
  for (const v of voices) {
    const opt = document.createElement('option');
    opt.value = v.id;
    const tag = v.gender === 'male' ? 'Pria' : v.gender === 'female' ? 'Wanita' : 'Kustom';
    opt.textContent = `${v.name} — ${tag}`;
    voiceSelect.appendChild(opt);
  }

  updateInstructVisibility();
  updateEngineStatusBadges();
}

function updateInstructVisibility() {
  const wrap = $('omni-instruct-wrap');
  if (activeEngine === 'omnivoice') {
    wrap.classList.remove('hidden');
    const selected = OMNIVOICE_VOICES.find((v) => v.id === $('tts-voice').value);
    if (selected && selected.id !== 'omni-custom') {
      $('tts-instruct').value = selected.instruct;
    }
  } else {
    wrap.classList.add('hidden');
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

// ─── TTS Synthesis ──────────────────────────────────────────────────────────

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

async function handleGenerate({ overrideText = null, overrideEngine = null, overrideVoiceId = null, customDsp = null, titlePrefix = null } = {}) {
  if (isGenerating) return;

  const text = (overrideText ?? $('tts-text').value).trim();
  if (!text) {
    showToast('Masukkan teks terlebih dahulu.');
    return;
  }

  const engineToUse = overrideEngine || activeEngine;
  const lang = $('tts-lang').value || 'id';
  const voiceId = overrideVoiceId || $('tts-voice').value;
  const speed = parseFloat($('tts-speed').value) || 1.0;
  const pauseMs = parseInt($('tts-pause').value, 10) || 300;
  const instruct = $('tts-instruct').value.trim();

  // Confirm before downloading the 1.2 GB OmniVoice model automatically
  if (engineToUse === 'omnivoice' && !modelStates['omnivoice-core']?.installed) {
    const ok = window.confirm(
      'OmniVoice Pro membutuhkan unduhan ~1.2 GB dari Hugging Face (disimpan lokal di perangkat). Lanjutkan mengunduh sekarang?'
    );
    if (!ok) return;
  }

  isGenerating = true;
  $('btn-generate').disabled = true;
  $('btn-cancel-gen').classList.remove('hidden');
  setProgress(true, 'Menyiapkan mesin AI...', 5);

  try {
    let result;
    if (engineToUse === 'arbo') {
      result = await engineManager.synthesizeArbo({
        text,
        lang,
        speakerId: voiceId,
        customDsp,
        speed,
        pauseMs,
        onProgress: (p) => setProgress(true, p.detail, p.percent),
      });
    } else {
      result = await engineManager.synthesizeOmniVoice({
        text,
        lang,
        instruct,
        speed,
        pauseMs,
        onProgress: (p) => setProgress(true, p.detail, p.percent),
      });
    }

    const voiceObj = (engineToUse === 'arbo' ? ARBO_VOICES : OMNIVOICE_VOICES).find((v) => v.id === voiceId);
    const title = titlePrefix || `${voiceObj?.name || 'AI Voice'} • ${engineToUse === 'arbo' ? 'ArboTTS' : 'OmniVoice'}`;

    loadAudioIntoPlayer({
      pcm: result.pcm,
      sampleRate: result.sampleRate,
      latencyMs: result.latencyMs,
      title,
      text,
      engine: result.engine,
    });

    modelStates = await inspectModels();
    updateEngineStatusBadges();
    showToast('Audio berhasil dibuat!');
  } catch (err) {
    console.error('[TTS]', err);
    showToast(err.message || 'Gagal menghasilkan audio');
  } finally {
    isGenerating = false;
    $('btn-generate').disabled = false;
    $('btn-cancel-gen').classList.add('hidden');
    setProgress(false);
  }
}

// ─── Studio Waveform Player & Export ────────────────────────────────────────

function loadAudioIntoPlayer({ pcm, sampleRate, latencyMs, title, text, engine, addToHistory = true }) {
  const wavBlob = encodeWav(pcm, sampleRate);
  const wavUrl = URL.createObjectURL(wavBlob);
  const duration = pcm.length / sampleRate;
  const peaks = computeWaveformPeaks(pcm, 72);

  currentAudio = { pcm, sampleRate, wavBlob, wavUrl, peaks, title, duration, text, engine };

  const audioEl = $('audio-el');
  audioEl.src = wavUrl;
  audioEl.currentTime = 0;

  $('player-card').classList.remove('hidden');
  $('player-title').textContent = title;
  $('player-metrics').textContent = `${duration.toFixed(1)}s • ${latencyMs ? `${latencyMs} ms` : engine}`;
  $('player-time').textContent = `0:00 / ${fmtTime(duration)}`;

  drawWaveform($('waveform-canvas'), peaks, 0);
  audioEl.play().catch(() => {});

  if (addToHistory) {
    audioHistory.unshift({
      id: Date.now(),
      title,
      text,
      duration,
      pcm,
      sampleRate,
      wavBlob,
      wavUrl,
      peaks,
      engine,
      createdAt: new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }),
    });
    if (audioHistory.length > 15) {
      const removed = audioHistory.pop();
      URL.revokeObjectURL(removed.wavUrl);
    }
    renderHistory();
  }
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
    const row = document.createElement('div');
    row.className = 'history-item';
    row.innerHTML = `
      <div style="min-width:0;">
        <div class="history-text">${escapeHtml(item.text)}</div>
        <div class="history-sub">${escapeHtml(item.title)} • ${item.duration.toFixed(1)}s • ${item.createdAt}</div>
      </div>
      <div class="btn-row">
        <button class="btn btn-secondary btn-sm" data-hplay="${item.id}">Putar</button>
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

// ─── Voice Library UI ───────────────────────────────────────────────────────

function renderVoiceLibrary() {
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

// ─── Model Manager & Diagnostics UI ─────────────────────────────────────────

async function refreshModelManagerUI() {
  modelStates = await inspectModels();
  updateEngineStatusBadges();

  // Storage bar
  const est = await getStorageEstimate();
  const usedBytes =
    (modelStates['arbo-paradee-8m']?.cachedBytes || 0) +
    (modelStates['omnivoice-core']?.cachedBytes || 0);
  $('storage-usage-text').textContent = `Model terpasang: ${formatBytes(usedBytes)} (Total situs: ${formatBytes(est.usage)})`;
  $('storage-quota-text').textContent = est.quota ? `Kuota: ${formatBytes(est.quota)}` : '';
  const pct = est.quota ? Math.min(100, Math.round((est.usage / est.quota) * 100)) : 0;
  $('storage-bar').style.width = `${Math.max(usedBytes > 0 ? 3 : 0, pct)}%`;

  // Model cards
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
    card.id = `model-card-${m.id}`;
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

  // Diagnostics
  if (capabilities) {
    const plat = capabilities.isIOS
      ? 'iOS / iPadOS'
      : capabilities.isAndroid
      ? 'Android'
      : 'Desktop';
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
      showToast('ArboTTS Paradee-8M berhasil diunduh & diverifikasi!');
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
    if (err.name === 'AbortError') {
      showToast('Unduhan dibatalkan.');
    } else {
      showToast(err.message || 'Unduhan gagal. Coba lagi.');
    }
  } finally {
    await refreshModelManagerUI();
  }
}

// ─── Voice Cloning (ArboTTS Acoustic Analysis + Mic Recording) ──────────────

async function analyzeCloneAudioBlob(blob, label) {
  try {
    $('clone-file-label').textContent = `Menganalisis ${label}...`;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    const buf = await blob.arrayBuffer();
    const audioBuffer = await ctx.decodeAudioData(buf);
    cloneAnalysis = analyzeReferenceAudio(audioBuffer);
    await ctx.close().catch(() => {});

    $('clone-f0').textContent = `${cloneAnalysis.f0} Hz`;
    $('clone-gender').textContent = cloneAnalysis.gender === 'female' ? 'Wanita' : 'Pria';
    $('clone-dur').textContent = `${audioBuffer.duration.toFixed(1)} dtk`;
    $('clone-semi').textContent = `${cloneAnalysis.semitones > 0 ? '+' : ''}${cloneAnalysis.semitones} st`;
    $('clone-ref-audio').src = URL.createObjectURL(blob);
    $('clone-analysis').classList.remove('hidden');
    $('btn-clone-generate').disabled = false;
    $('clone-file-label').textContent = `Siap: ${label}`;
    showToast('Karakteristik suara berhasil dianalisis secara lokal.');
  } catch (err) {
    showToast(`Gagal membaca audio: ${err.message}`);
    $('clone-file-label').textContent = 'Ketuk untuk unggah audio (WAV, MP3, M4A)';
  }
}

// ─── Utilities ──────────────────────────────────────────────────────────────

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ─── Initialization & Event Wiring ──────────────────────────────────────────

async function init() {
  // Register PWA Service Worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // Wire UI immediately so navigation, dropdowns, and controls are responsive right away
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
  selectEngine('arbo');
  renderVoiceLibrary();
  updateCharCount();

  // Navigation listeners
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.getAttribute('data-view')));
  });

  // Engine switcher
  $('btn-engine-arbo').addEventListener('click', () => selectEngine('arbo'));
  $('btn-engine-omni').addEventListener('click', () => selectEngine('omnivoice'));
  $('tts-voice').addEventListener('change', updateInstructVisibility);

  // Sliders
  $('tts-speed').addEventListener('input', (e) => {
    $('tts-speed-val').textContent = `${parseFloat(e.target.value).toFixed(2)}x`;
  });
  $('tts-pause').addEventListener('input', (e) => {
    $('tts-pause-val').textContent = `${e.target.value} ms`;
  });
  $('clone-speed').addEventListener('input', (e) => {
    $('clone-speed-val').textContent = `${parseFloat(e.target.value).toFixed(2)}x`;
  });

  // Text editor helpers
  $('tts-text').addEventListener('input', updateCharCount);
  document.querySelectorAll('[data-sample]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.getAttribute('data-sample');
      $('tts-text').value = SAMPLES[k] || '';
      if (k === 'en') $('tts-lang').value = 'en';
      else $('tts-lang').value = 'id';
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

  // Preview & Generate
  $('btn-preview-voice').addEventListener('click', () => {
    const lang = $('tts-lang').value;
    const sample = lang === 'en'
      ? 'Hello, this is a voice preview from AI Voice Studio.'
      : 'Halo, ini adalah contoh suara dari AI Voice Studio.';
    handleGenerate({ overrideText: sample, titlePrefix: 'Preview Suara' });
  });
  $('btn-generate').addEventListener('click', () => handleGenerate());
  $('btn-cancel-gen').addEventListener('click', () => {
    engineManager.cancelSynthesis();
    showToast('Membatalkan proses...');
  });

  // Audio Player & Waveform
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

  // Download WAV & MP3
  $('btn-dl-wav').addEventListener('click', () => {
    if (!currentAudio) return;
    triggerDownload(currentAudio.wavBlob, `ai-voice-studio-${Date.now()}.wav`);
  });
  $('btn-dl-mp3').addEventListener('click', () => {
    if (!currentAudio) return;
    try {
      const mp3Blob = encodeMp3(currentAudio.pcm, currentAudio.sampleRate, {
        title: currentAudio.title,
        artist: 'AI Voice Studio',
      });
      triggerDownload(mp3Blob, `ai-voice-studio-${Date.now()}.mp3`);
    } catch (err) {
      showToast(`Export MP3 gagal: ${err.message}`);
    }
  });

  // History actions
  $('history-list').addEventListener('click', (e) => {
    const playId = e.target.getAttribute('data-hplay');
    const delId = e.target.getAttribute('data-hdel');
    if (playId) {
      const item = audioHistory.find((x) => String(x.id) === playId);
      if (item) loadAudioIntoPlayer({ ...item, addToHistory: false });
    } else if (delId) {
      const idx = audioHistory.findIndex((x) => String(x.id) === delId);
      if (idx >= 0) {
        URL.revokeObjectURL(audioHistory[idx].wavUrl);
        audioHistory.splice(idx, 1);
        renderHistory();
      }
    }
  });
  $('btn-clear-history').addEventListener('click', () => {
    audioHistory.forEach((x) => URL.revokeObjectURL(x.wavUrl));
    audioHistory = [];
    renderHistory();
  });

  // Voice Library filters & actions
  document.querySelectorAll('[data-vfilter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      voiceFilter = btn.getAttribute('data-vfilter');
      document.querySelectorAll('[data-vfilter]').forEach((b) => {
        b.style.borderColor = b === btn ? 'var(--accent)' : '';
        b.style.color = b === btn ? 'var(--text)' : '';
      });
      renderVoiceLibrary();
    });
  });
  $('voice-library-grid').addEventListener('click', (e) => {
    const useId = e.target.getAttribute('data-vuse');
    const prevId = e.target.getAttribute('data-vpreview');
    const eng = e.target.getAttribute('data-vengine');
    if (useId && eng) {
      selectEngine(eng);
      $('tts-voice').value = useId;
      updateInstructVisibility();
      switchView('tts');
      showToast('Suara dipilih!');
    } else if (prevId && eng) {
      switchView('tts');
      selectEngine(eng);
      $('tts-voice').value = prevId;
      updateInstructVisibility();
      handleGenerate({
        overrideText: 'Halo, ini adalah contoh suara dari AI Voice Studio.',
        overrideEngine: eng,
        overrideVoiceId: prevId,
        titlePrefix: 'Preview Library',
      });
    }
  });

  // Model Manager actions
  $('btn-refresh-storage').addEventListener('click', refreshModelManagerUI);
  $('btn-unload-ram').addEventListener('click', () => {
    engineManager.unload('all');
    updateEngineStatusBadges();
    showToast('Model aktif telah dilepas dari RAM/GPU.');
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

  // Voice Cloning (Upload + Mic)
  const dropzone = $('clone-dropzone');
  const fileInput = $('clone-file');
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer.files?.[0]) analyzeCloneAudioBlob(e.dataTransfer.files[0], e.dataTransfer.files[0].name);
  });
  fileInput.addEventListener('change', (e) => {
    if (e.target.files?.[0]) analyzeCloneAudioBlob(e.target.files[0], e.target.files[0].name);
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
        analyzeCloneAudioBlob(blob, 'Rekaman Mikrofon');
      };
      mediaRecorder.start();
      $('btn-rec-start').classList.add('hidden');
      $('btn-rec-stop').classList.remove('hidden');
      $('rec-status').classList.remove('hidden');
    } catch (err) {
      showToast(`Mikrofon tidak dapat diakses: ${err.message}`);
    }
  });
  $('btn-rec-stop').addEventListener('click', () => {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      mediaRecorder.stop();
    }
    $('btn-rec-start').classList.remove('hidden');
    $('btn-rec-stop').classList.add('hidden');
    $('rec-status').classList.add('hidden');
  });

  $('btn-clone-generate').addEventListener('click', () => {
    if (!cloneAnalysis) return;
    const text = $('clone-text').value.trim();
    if (!text) return showToast('Masukkan teks terlebih dahulu.');
    const lang = $('clone-lang').value;
    const speed = parseFloat($('clone-speed').value) || 1.0;
    const baseSpeaker = cloneAnalysis.baseSpeakerId === 1 ? 'arba' : 'arbo';
    switchView('tts');
    selectEngine('arbo');
    $('tts-lang').value = lang;
    $('tts-speed').value = String(speed);
    $('tts-speed-val').textContent = `${speed.toFixed(2)}x`;
    handleGenerate({
      overrideText: text,
      overrideEngine: 'arbo',
      overrideVoiceId: baseSpeaker,
      customDsp: cloneAnalysis.recipe,
      titlePrefix: `Voice Clone (${cloneAnalysis.gender === 'female' ? 'Wanita' : 'Pria'}, ${cloneAnalysis.f0} Hz)`,
    });
  });

  // Async hardware & cached model detection (non-blocking)
  try {
    capabilities = await detectDeviceCapabilities();
    engineManager.capabilities = capabilities;
    modelStates = await inspectModels();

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
    updateEngineStatusBadges();
  } catch (err) {
    console.warn('[init] async detect warning:', err);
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
