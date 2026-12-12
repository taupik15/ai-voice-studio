/**
 * AI Voice Studio v2.0 — Main Application Controller (Model Manager V2)
 *
 * Architecture:
 *   Download != Install Runtime != Load Model != Generate Audio
 */

import {
  detectDeviceCapabilities,
  getStorageEstimate,
  requestPersistentStorage,
  formatBytes,
} from './device.js';
import {
  MODEL_CATALOG,
  MODEL_STATUS,
  STATUS_META,
  getModelSpec,
  inspectModels,
  downloadModel,
  updateModel,
  isModelUpdating,
  cleanupOrphanedStagedUpdates,
  verifyModel,
  cancelModelDownload,
  deleteModel,
  migrateLegacyStorage,
  classifyModelError,
  getDownloadQueueState,
  onModelStateChange,
} from './model-manager.js';
import {
  EngineManager,
  ARBO_VOICES,
  OMNIVOICE_VOICES,
  OMNIVOICE_LANGUAGES,
} from './engine-manager.js';
import {
  encodeWav,
  computeWaveformPeaks,
  drawWaveform,
} from './audio-utils.js';
import {
  listSavedVoices,
  saveVoiceProfile,
  listAudioHistory,
  getAudioHistoryPayload,
  saveAudioHistoryItem,
  renameAudioHistoryItem,
  deleteAudioHistoryItem,
  clearAudioHistory,
  listQueueJobs,
  saveQueueJob,
  deleteQueueJob,
  clearQueueJobs,
  loadPrefs,
  savePrefs,
} from './storage-db.js';
import { createPerfModalController } from './ui-perf-modal.js';
import { createVoicesController } from './ui-voices.js';
import {
  readJobChunk,
  getJobRunById,
  getLatestIncompleteJob,
  deleteJobData,
  pruneStaleJobStores,
} from './job-store.js';
import {
  StreamAudioPlayer,
  setupMediaSession,
  notifyRenderComplete,
  restoreDocumentTitle,
} from './stream-player.js';
import { TrimEditor } from './trim-editor.js';
import { analyzeReferenceAudio } from './arbo/dsp.js';
import { prepareReference } from '../vendor/audio-postprocess.js';
import { calculateTotalWeight } from '../vendor/duration-estimator.js';

// ─── App State ──────────────────────────────────────────────────────────────

let capabilities = null;
let engineManager = null;
let modelStates = {};
let prefs = loadPrefs();
let activeEngine = 'arbo';
let isGenerating = false;
let screenWakeLock = null;

async function acquireDownloadWakeLock() {
  try {
    if ('wakeLock' in navigator && navigator.wakeLock && !screenWakeLock) {
      screenWakeLock = await navigator.wakeLock.request('screen');
      screenWakeLock.addEventListener('release', () => {
        screenWakeLock = null;
      });
    }
  } catch { /* Wake Lock optional / unsupported */ }
}

async function releaseDownloadWakeLockIfIdle() {
  const q = getDownloadQueueState();
  if (!isGenerating && !isCloningBusy && q.active.length === 0 && q.queued.length === 0 && screenWakeLock) {
    try { await screenWakeLock.release(); } catch { /* ignore */ }
    screenWakeLock = null;
  }
}

let savedVoices = [];
let audioHistory = [];
let productionQueue = [];
let currentAudio = null;
let pendingResumableJob = null;
let streamPlayer = null;
let perfModal = null;
let voicesUI = null;
let isExporting = false;

let cloneMode = 'neural';
let trimEditor = null;
let hasCloneAudio = false;
let isCloningBusy = false;
let mediaRecorder = null;
let recordedChunks = [];
let recMaxTimer = null;
const MAX_CLONE_UPLOAD_BYTES = 80 * 1024 * 1024; // 80 MB safety limit (BUG-06)
const MAX_MIC_REC_MS = 60 * 1000;                // 60 s safety limit (BUG-07)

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
  toastTimer = setTimeout(() => el.classList.remove('show'), 3600);
}

function showErrorBox(boxId, message, recovery = null) {
  const el = $(boxId);
  if (!el) return;
  if (!message) {
    el.classList.add('hidden');
    el.innerHTML = '';
  } else {
    el.innerHTML = recovery
      ? `<strong>${escapeHtml(message)}</strong><div style="margin-top:4px;font-size:12px;opacity:0.92;">${escapeHtml(recovery)}</div>`
      : escapeHtml(message);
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
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderStatusBadge(status, extra = '') {
  const meta = STATUS_META[status] || { label: 'Belum Diunduh', badgeClass: '' };
  const text = extra ? `${meta.label} (${extra})` : meta.label;
  return `<span class="badge ${meta.badgeClass}">${escapeHtml(text)}</span>`;
}

function engineToModelId(engineId) {
  return engineId === 'omnivoice' ? 'omnivoice-core' : 'arbo-paradee-8m';
}

function isModelUsable(st) {
  return (
    st &&
    (st.status === MODEL_STATUS.READY ||
      st.status === MODEL_STATUS.ACTIVE ||
      st.status === MODEL_STATUS.LOADING ||
      st.status === MODEL_STATUS.STORED)
  );
}

// ─── Navigation ─────────────────────────────────────────────────────────────

function switchView(viewId) {
  document.querySelectorAll('.view').forEach((v) => v.classList.add('hidden'));
  const target = $(`view-${viewId}`);
  if (target) target.classList.remove('hidden');

  document.querySelectorAll('[data-view]').forEach((btn) => {
    const isActive = btn.getAttribute('data-view') === viewId;
    btn.classList.toggle('active', isActive);
    if (isActive) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  if (viewId === 'settings') refreshAllModelUI();
  if (viewId === 'voices') renderVoiceStudioAndLibrary();
  if (viewId === 'cloning') {
    renderCloneReadiness();
    if (hasCloneAudio) trimEditor?.render();
  }
  if (viewId === 'tts') updateEngineStatusUI();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

function updateNetworkStatusUI() {
  const online = navigator.onLine !== false;
  if (capabilities) capabilities.isOnline = online;
  const sideNet = $('sidebar-net-status');
  if (sideNet) {
    sideNet.textContent = online ? 'Jaringan: Online' : 'Mode Offline (Model lokal siap)';
    sideNet.style.color = online ? 'var(--text-dim)' : '#fbbf24';
  }
  const mobOff = $('mobile-offline-pill');
  if (mobOff) mobOff.classList.toggle('hidden', online);
}

// ─── Unified Model Inspection & Live Progress Sync ──────────────────────────

let _refreshRunning = false;
let _refreshPending = false;
async function refreshAllModelUI() {
  if (_refreshRunning) {
    _refreshPending = true;
    return;
  }
  _refreshRunning = true;
  try {
    do {
      _refreshPending = false;
      modelStates = await inspectModels({
        capabilities,
        runtimeStates: engineManager ? engineManager.getRuntimeStates() : {},
      });
      updateEngineStatusUI();
      renderCloneReadiness();
      await renderModelManagerView();
      updateActiveRamBadge();
    } while (_refreshPending);
  } finally {
    _refreshRunning = false;
  }
}

function updateActiveRamBadge() {
  const badge = $('ram-active-badge');
  if (!badge || !engineManager) return;
  const rt = engineManager.getRuntimeStates();
  const activeNames = [];
  if (rt['arbo-paradee-8m'] === 'active') activeNames.push('ArboTTS');
  if (rt['omnivoice-core'] === 'active') activeNames.push('OmniVoice');
  if (rt['higgs-audio-encoder'] === 'active') activeNames.push('Encoder');
  if (rt['whisper-large-v3-turbo'] === 'active') activeNames.push('Whisper');

  if (activeNames.length > 0) {
    badge.textContent = `Aktif di RAM: ${activeNames.join(', ')}`;
    badge.className = 'badge green';
  } else {
    badge.textContent = 'Tidak ada model di RAM';
    badge.className = 'badge';
  }
}

function syncProgressBars(modelId, progress) {
  const pct = progress?.percent ?? 0;
  const loadedText =
    progress?.loadedBytes != null && progress?.totalBytes
      ? `${formatBytes(progress.loadedBytes)} / ${formatBytes(progress.totalBytes)}`
      : '';
  const detailText = [progress?.detail || 'Mengunduh...', loadedText].filter(Boolean).join(' • ');

  const prefixes = ['dl', 'tts-dl', 'clone-dl'];
  for (const pfx of prefixes) {
    const wrap = $(`${pfx}-wrap-${modelId}`);
    const det = $(`${pfx}-detail-${modelId}`);
    const pctEl = $(`${pfx}-pct-${modelId}`);
    const bar = $(`${pfx}-bar-${modelId}`);
    if (!wrap) continue;
    wrap.classList.remove('hidden');
    if (det) det.textContent = detailText;
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (bar) bar.style.width = `${Math.max(3, pct)}%`;
  }
}

function renderDownloadQueueBanner() {
  const banner = $('model-queue-banner');
  if (!banner) return;
  const q = getDownloadQueueState();
  if (q.active.length === 0 && q.queued.length === 0) {
    banner.classList.add('hidden');
    return;
  }
  const activeLabels = q.active.map((a) => `${getModelSpec(a.modelId)?.shortName || a.modelId} (${a.percent ?? 0}%)`);
  const queuedLabels = q.queued.map((id) => getModelSpec(id)?.shortName || id);
  const parts = [];
  if (activeLabels.length) parts.push(`<strong>Sedang mengunduh:</strong> ${escapeHtml(activeLabels.join(', '))}`);
  if (queuedLabels.length) parts.push(`<strong>Dalam antrean:</strong> ${escapeHtml(queuedLabels.join(', '))}`);
  banner.innerHTML = parts.join(' &nbsp;•&nbsp; ');
  banner.classList.remove('hidden');
}

// ─── Core Independent Model Actions ─────────────────────────────────────────

async function checkStorageBeforeBigDownload(modelId, { isUpdate = false } = {}) {
  const spec = getModelSpec(modelId);
  if (!spec || spec.estimatedBytes < 100 * 1024 * 1024) return true;

  const est = await getStorageEstimate();
  const st = modelStates[modelId];
  // QA-06: Staged update keeps old model intact during download, so it needs full model size in temporary free space!
  const remainingNeed = isUpdate
    ? (st?.totalBytes || spec.estimatedBytes)
    : Math.max(0, (st?.totalBytes || spec.estimatedBytes) - (st?.cachedBytes || 0));

  if (est.quota > 0 && est.remaining > 0 && est.remaining < remainingNeed * 1.12) {
    const msg =
      `Peringatan Ruang Penyimpanan:\n` +
      `${isUpdate ? 'Pembaruan aman (staging)' : 'Unduhan'} ${spec.shortName} membutuhkan ruang kosong sementara sekitar ${formatBytes(remainingNeed)}, ` +
      `sedangkan estimasi ruang kosong browser saat ini sekitar ${formatBytes(est.remaining)} ` +
      `(estimasi browser tidak selalu sama persis dengan kapasitas fisik perangkat).\n\n` +
      `Tetap lanjutkan ${isUpdate ? 'pembaruan' : 'unduhan'}?`;
    return window.confirm(msg);
  }
  return true;
}

async function triggerIndependentDownload(modelId) {
  const spec = getModelSpec(modelId);
  if (!spec) return false;

  const st = modelStates[modelId];
  if (st && !st.compatible) {
    showToast(st.compatReason || `${spec.shortName} tidak kompatibel dengan perangkat ini.`);
    return false;
  }

  if (navigator.onLine === false) {
    showToast('Perangkat sedang offline. Sambungkan internet untuk mengunduh model.');
    return false;
  }

  const okSpace = await checkStorageBeforeBigDownload(modelId);
  if (!okSpace) return false;

  requestPersistentStorage().catch(() => {});
  acquireDownloadWakeLock();
  showToast(st?.partial ? `Melanjutkan unduhan ${spec.shortName}...` : `Memulai unduhan ${spec.shortName} (Download Only)...`);

  try {
    const dlPromise = downloadModel(modelId, {
      capabilities,
      onProgress: (p) => {
        syncProgressBars(modelId, p);
        renderDownloadQueueBanner();
      },
    });
    await refreshAllModelUI();
    await dlPromise;
    showToast(`${spec.shortName} berhasil diunduh & siap digunakan!`);
    await refreshAllModelUI();
    return true;
  } catch (err) {
    const info = classifyModelError(err);
    showToast(`${info.title}: ${info.message}`);
    await refreshAllModelUI();
    return false;
  } finally {
    releaseDownloadWakeLockIfIdle();
  }
}

async function handleUpdateModel(modelId) {
  const spec = getModelSpec(modelId);
  if (!spec) return false;

  const st = modelStates[modelId];
  if (!st || !st.updateAvailable) {
    showToast(`Tidak ada pembaruan tersedia untuk ${spec.shortName}.`);
    return false;
  }
  if (isModelUpdating(modelId)) {
    showToast(`Pembaruan ${spec.shortName} sudah sedang berjalan.`);
    return false;
  }
  if (navigator.onLine === false) {
    showToast('Perangkat sedang offline. Sambungkan internet untuk memperbarui model.');
    return false;
  }

  const okSpace = await checkStorageBeforeBigDownload(modelId, { isUpdate: true });
  if (!okSpace) return false;

  requestPersistentStorage().catch(() => {});
  acquireDownloadWakeLock();
  showToast(`Memulai pembaruan ${spec.shortName} (v${st.installedVersion} → v${st.catalogVersion})...`);

  try {
    const updPromise = updateModel(modelId, {
      capabilities,
      onProgress: (p) => {
        syncProgressBars(modelId, p);
        renderDownloadQueueBanner();
      },
      beforeActivate: async () => {
        if (modelId === 'omnivoice-core') {
          await engineManager.releaseOmniWorkerCleanly(0).catch(() => {});
        }
        engineManager.unloadModel(modelId);
      },
    });
    await refreshAllModelUI();
    await updPromise;
    showToast(`${spec.shortName} berhasil diperbarui ke v${spec.version}!`);
    await refreshAllModelUI();
    return true;
  } catch (err) {
    const info = classifyModelError(err);
    if (info.code === 'aborted') {
      showToast(`Update ${spec.shortName} dibatalkan. Model lama tetap siap digunakan.`);
    } else {
      showToast(`Gagal memperbarui ${spec.shortName}: ${info.message}`);
    }
    await refreshAllModelUI();
    return false;
  } finally {
    releaseDownloadWakeLockIfIdle();
  }
}

async function handleVerifyModel(modelId) {
  const spec = getModelSpec(modelId);
  if (!spec) return;
  showToast(`Memverifikasi integritas ${spec.shortName}...`);
  await refreshAllModelUI();
  try {
    const { report, state } = await verifyModel(modelId, { capabilities });
    if (report.verified) {
      const files = report.files || [];
      const allSha = files.length > 0 && files.every((f) => f.integrityStatus === 'sha256_verified');
      showToast(
        allSha
          ? `${spec.shortName} lolos verifikasi SHA-256 & siap digunakan.`
          : `${spec.shortName} ukuran & struktur valid & siap digunakan.`
      );
    } else {
      showToast(`${spec.shortName} belum lengkap: ${report.reason || 'Silakan lanjutkan unduhan.'}`);
    }
    modelStates[modelId] = state;
  } catch (err) {
    const info = classifyModelError(err);
    showToast(`Verifikasi gagal: ${info.message}`);
  } finally {
    await refreshAllModelUI();
  }
}

async function handleLoadModelIntoRam(modelId) {
  const spec = getModelSpec(modelId);
  if (!spec) return false;

  const st = modelStates[modelId];
  if (!isModelUsable(st)) {
    showToast(`${spec.shortName} belum diunduh. Unduh model terlebih dahulu.`);
    return false;
  }

  showToast(`Memuat ${spec.shortName} ke RAM/GPU...`);
  try {
    await engineManager.loadModel(modelId, {
      onStatus: (p) => {
        setProgress(true, p.detail || `Memuat ${spec.shortName}...`, p.percent);
      },
    });
    setProgress(false);
    showToast(`${spec.shortName} aktif di memori & siap digunakan!`);
    await refreshAllModelUI();
    return true;
  } catch (err) {
    setProgress(false);
    const info = classifyModelError(err);
    showErrorBox('tts-error-box', `${info.title}: ${info.message}`, info.recovery);
    showToast(info.title);
    await refreshAllModelUI();
    return false;
  }
}

function handleUnloadModel(modelId) {
  engineManager.unloadModel(modelId);
  const label = modelId === 'all' ? 'Semua model aktif' : getModelSpec(modelId)?.shortName || modelId;
  showToast(`${label} dilepas dari RAM/GPU (file di penyimpanan browser tetap aman).`);
  refreshAllModelUI();
}

async function handleDeleteModel(modelId) {
  const spec = getModelSpec(modelId);
  if (!spec) return;
  if (isGenerating || isCloningBusy) {
    showToast('Batalkan proses audio atau cloning yang sedang berjalan sebelum menghapus model.');
    return;
  }
  const ok = window.confirm(
    `Hapus file "${spec.name}" dari penyimpanan browser?\n\nModel lain tidak akan ikut terhapus.`
  );
  if (!ok) return;

  engineManager.unloadModel(modelId);
  await deleteModel(modelId);
  showToast(`${spec.shortName} dihapus secara independen.`);
  await refreshAllModelUI();
}

// ─── Phase 8: Engine Switcher, Inline Controls & Voice Dropdowns ────────────

function selectEngine(engineId, preferredVoiceId = null) {
  activeEngine = engineId;
  $('btn-engine-arbo').classList.toggle('active', engineId === 'arbo');
  $('btn-engine-omni').classList.toggle('active', engineId === 'omnivoice');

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

  const voiceSelect = $('tts-voice');
  voiceSelect.innerHTML = '';

  const personalForEngine = savedVoices.filter((v) => v.engine === engineId);
  if (personalForEngine.length > 0) {
    const grp = document.createElement('optgroup');
    grp.label = 'Suara Saya (Pribadi & Clone)';
    for (const pv of personalForEngine) {
      const opt = document.createElement('option');
      opt.value = `saved:${pv.id}`;
      const tag =
        pv.kind === 'neural-clone'
          ? 'Neural Clone'
          : pv.kind === 'acoustic-clone'
          ? 'Acoustic Clone'
          : 'Profil Pribadi';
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
  updateEngineStatusUI();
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

function applyAutoAccent(baseInstruct, langCode) {
  const base = (baseInstruct || '').trim();
  if (!base || /accent/i.test(base)) return base;
  const langMeta = OMNIVOICE_LANGUAGES.find((l) => l.code === langCode);
  return langMeta?.accent ? `${base}, ${langMeta.accent}` : base;
}

function updateVoiceSelectionDetails() {
  const wrap = $('omni-extra-wrap');
  const instructInput = $('tts-instruct');
  const sel = getSelectedVoiceConfig();
  const langCode = $('tts-lang')?.value ?? '';

  const denoiseWrap = $('tts-denoise-wrap');
  if (activeEngine === 'omnivoice') {
    wrap.classList.remove('hidden');
    if (sel.isSaved && sel.profile.kind === 'neural-clone') {
      instructInput.value = `(Menggunakan suara terkunci: ${sel.profile.name})`;
      instructInput.disabled = true;
      denoiseWrap?.classList.remove('hidden');
    } else if (sel.isSaved) {
      instructInput.disabled = false;
      instructInput.value = applyAutoAccent(sel.profile.instruct || 'female, moderate pitch', langCode);
      denoiseWrap?.classList.add('hidden');
    } else {
      instructInput.disabled = false;
      if (sel.builtIn && sel.builtIn.id !== 'omni-custom') {
        instructInput.value = applyAutoAccent(sel.builtIn.instruct, langCode);
      }
      denoiseWrap?.classList.add('hidden');
    }
  } else {
    wrap.classList.add('hidden');
    denoiseWrap?.classList.add('hidden');
  }

  if (sel.isSaved && sel.profile.defaultSpeed) {
    $('tts-speed').value = String(sel.profile.defaultSpeed);
    $('tts-speed-val').textContent = `${Number(sel.profile.defaultSpeed).toFixed(2)}x`;
  }
}

function buildInlineEngineButtons(modelId, engineId, st) {
  if (!st) return '';
  const btns = [];

  if (st.status === MODEL_STATUS.INCOMPATIBLE) {
    return `<span style="font-size:11px;color:#fca5a5;">Tidak didukung perangkat ini</span>`;
  }

  if (st.downloading) {
    btns.push(`<button type="button" class="btn btn-danger btn-xs" data-tts-cancel="${modelId}">Batalkan</button>`);
    return btns.join('');
  }

  if (isModelUsable(st)) {
    if (st.status === MODEL_STATUS.ACTIVE) {
      btns.push(`<button type="button" class="btn btn-secondary btn-xs" data-tts-unload="${modelId}">Lepas Memori</button>`);
    } else {
      btns.push(`<button type="button" class="btn btn-primary btn-xs" data-tts-use="${modelId}" data-tts-eng="${engineId}">Gunakan</button>`);
    }
    btns.push(`<button type="button" class="btn btn-danger btn-xs" data-tts-del="${modelId}">Hapus</button>`);
  } else {
    const label = st.partial ? 'Lanjutkan' : 'Unduh';
    btns.push(`<button type="button" class="btn btn-primary btn-xs" data-tts-dl="${modelId}">${label}</button>`);
    if (st.partial) {
      btns.push(`<button type="button" class="btn btn-danger btn-xs" data-tts-del="${modelId}">Hapus</button>`);
    }
  }
  return btns.join('');
}

function updateEngineStatusUI() {
  const arboSt = modelStates['arbo-paradee-8m'];
  const omniSt = modelStates['omnivoice-core'];

  if (arboSt) {
    const b = $('badge-arbo-state');
    b.textContent = arboSt.statusMeta.label;
    b.className = `badge ${arboSt.statusMeta.badgeClass}`;
    $('tts-arbo-meta').textContent = `ID & EN • ${arboSt.backendLabel} • ${formatBytes(arboSt.totalBytes)}`;
    $('tts-actions-arbo').innerHTML = buildInlineEngineButtons('arbo-paradee-8m', 'arbo', arboSt);
    if (!arboSt.downloading) $('tts-dl-wrap-arbo-paradee-8m')?.classList.add('hidden');
    else if (arboSt.downloadProgress) syncProgressBars('arbo-paradee-8m', arboSt.downloadProgress);
  }

  if (omniSt) {
    const b = $('badge-omni-state');
    b.textContent = omniSt.statusMeta.label;
    b.className = `badge ${omniSt.statusMeta.badgeClass}`;
    $('tts-omni-meta').textContent = `Multilingual • ${omniSt.backendLabel} • ${formatBytes(omniSt.totalBytes)}`;
    $('tts-actions-omni').innerHTML = buildInlineEngineButtons('omnivoice-core', 'omnivoice', omniSt);
    if (!omniSt.downloading) $('tts-dl-wrap-omnivoice-core')?.classList.add('hidden');
    else if (omniSt.downloadProgress) syncProgressBars('omnivoice-core', omniSt.downloadProgress);
  }

  const curModelId = engineToModelId(activeEngine);
  const curSt = modelStates[curModelId];
  const statusBadge = $('tts-engine-status-badge');
  if (curSt) {
    statusBadge.textContent = `${curSt.statusMeta.label}${curSt.status === MODEL_STATUS.ACTIVE ? ` (${curSt.backendLabel})` : ''}`;
    statusBadge.className = `badge ${curSt.statusMeta.badgeClass}`;
  }

  const warnEl = $('omni-compat-warning');
  if (activeEngine === 'omnivoice' && omniSt && !omniSt.compatible) {
    warnEl.classList.remove('hidden');
    warnEl.innerHTML = `<strong>Perangkat tidak kompatibel dengan OmniVoice:</strong> ${escapeHtml(omniSt.compatReason || '')}`;
  } else if (activeEngine === 'omnivoice' && capabilities && !capabilities.canRunOmniVoiceWebGPU && !capabilities.lowMemory) {
    warnEl.classList.remove('hidden');
    warnEl.innerHTML =
      '<strong>Mode ONNX Desktop:</strong> WebGPU <code>shader-f16</code> tidak terdeteksi; OmniVoice menggunakan paket ONNX Desktop (lebih lambat di CPU). Untuk hasil instan ID/EN, gunakan <strong>ArboTTS Fast</strong>.';
  } else {
    warnEl.classList.add('hidden');
  }

  const noticeEl = $('tts-model-notice');
  if (curSt && curSt.compatible && !isModelUsable(curSt) && !curSt.downloading) {
    const spec = getModelSpec(curModelId);
    const btnLabel = curSt.partial ? `Lanjutkan Unduhan ${spec.shortName}` : `Unduh ${spec.shortName} (${spec.sizeLabel})`;
    noticeEl.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
        <div>
          <strong>${escapeHtml(spec.shortName)} ${escapeHtml(curSt.statusMeta.label)}.</strong>
          Unduh model terlebih dahulu sebelum membuat audio.
        </div>
        <div class="btn-row">
          <button type="button" class="btn btn-primary btn-xs" data-tts-dl="${curModelId}">${escapeHtml(btnLabel)}</button>
          <button type="button" class="btn btn-secondary btn-xs" data-view="settings">Model Manager</button>
        </div>
      </div>
    `;
    noticeEl.classList.remove('hidden');
  } else {
    noticeEl.classList.add('hidden');
  }
}

// ─── TTS Synthesis & Production Queue ───────────────────────────────────────

function setProgress(visible, detail = '', percent = null, extra = null) {
  const wrap = $('tts-progress');
  wrap.classList.toggle('hidden', !visible);
  if (!visible) {
    const etaEl = $('tts-progress-eta');
    if (etaEl) {
      etaEl.textContent = '';
      etaEl.classList.add('hidden');
    }
    return;
  }
  $('tts-progress-detail').textContent = detail;
  const etaEl = $('tts-progress-eta');
  if (etaEl) {
    const etaSec = extra?.etaSec;
    if (etaSec && Number.isFinite(etaSec) && etaSec > 1) {
      const m = Math.floor(etaSec / 60);
      const s = Math.round(etaSec % 60);
      etaEl.textContent = m > 0 ? `Sisa ~${m}m ${s}d` : `Sisa ~${s} dtk`;
      etaEl.classList.remove('hidden');
    } else {
      etaEl.textContent = '';
      etaEl.classList.add('hidden');
    }
  }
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
  const rawLang = $('tts-lang')?.value;
  const lang = overrides.lang !== undefined ? (overrides.lang || null) : (rawLang === '' ? null : rawLang || 'id');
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
  let refRateTokens = null;
  let refInfo = null;
  let savedProfileId = null;
  const denoiseRef = !!$('tts-denoise-ref')?.checked;

  if (overrides.resumeJob) {
    speakerId = overrides.speakerId ?? 'arbo';
    customDsp = overrides.customDsp ?? null;
    instruct = overrides.instruct ?? 'female, moderate pitch';
    refTokens = overrides.refTokens ?? null;
    refText = overrides.refText ?? null;
    refRateTokens = overrides.refRateTokens ?? null;
    refInfo = overrides.refInfo ?? null;
  } else if (overrides.savedProfile) {
    const p = overrides.savedProfile;
    voiceLabel = p.name;
    speakerId = p.baseSpeaker || 'arbo';
    customDsp = p.dsp || null;
    instruct = p.kind === 'neural-clone'
      ? ''
      : applyAutoAccent(p.instruct || 'female, moderate pitch', lang || '');
    refTokens = p.refTokens || null;
    refText = p.refText || null;
    refRateTokens = p.refRateTokens ?? null;
    refInfo = p.refInfo || null;
    savedProfileId = p.id || null;
  } else if (sel.isSaved) {
    const p = sel.profile;
    voiceLabel = p.name;
    speakerId = p.baseSpeaker || 'arbo';
    customDsp = p.dsp || null;
    instruct = p.kind === 'neural-clone'
      ? ''
      : ($('tts-instruct')?.value.trim() || applyAutoAccent(p.instruct || 'female, moderate pitch', lang || ''));
    refTokens = p.refTokens || null;
    refText = p.refText || null;
    refRateTokens = p.refRateTokens ?? null;
    refInfo = p.refInfo || null;
    savedProfileId = p.id || null;
  } else if (sel.builtIn) {
    voiceLabel = sel.builtIn.name;
    speakerId = sel.builtIn.id;
  }

  const jobId = overrides.resumeJob?.id || `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  return {
    id: jobId,
    checkpointJobId: jobId,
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
    refRateTokens,
    refInfo,
    savedProfileId,
    denoiseRef: overrides.denoiseRef ?? denoiseRef,
    resumeJob: overrides.resumeJob || null,
    title: overrides.title || `${voiceLabel} • ${engine === 'arbo' ? 'ArboTTS' : 'OmniVoice'}`,
    status: 'pending',
  };
}

async function executeJob(job, { autoPlay = true } = {}) {
  const modelId = engineToModelId(job.engine);
  const spec = getModelSpec(modelId);
  const st = modelStates[modelId];

  if (st && !st.compatible) {
    throw Object.assign(new Error(st.compatReason || `${spec.shortName} tidak kompatibel dengan perangkat ini.`), {
      code: 'incompatible',
    });
  }

  if (!isModelUsable(st)) {
    const wantDownload = window.confirm(
      `${spec.shortName} (${spec.sizeLabel}) belum diunduh atau belum lengkap di browser.\n\nUnduh model sekarang terlebih dahulu?`
    );
    if (!wantDownload) {
      throw Object.assign(
        new Error(`Model ${spec.shortName} belum diunduh. Unduh melalui tombol "Unduh" di menu TTS atau Model Manager.`),
        { code: 'aborted' }
      );
    }
    const ok = await triggerIndependentDownload(modelId);
    if (!ok) throw new Error(`Unduhan ${spec.shortName} belum selesai.`);
  }

  streamPlayer?.reset(24000);
  $('stream-play-row')?.classList.add('hidden');

  // BUG-04 + QA-03: Pass ONLY lightweight metadata (~64 B/chunk) + crossfadeMs to disk-backed StreamAudioPlayer
  const handleChunkReady = ({ jobId, chunkIndex, totalChunks, pauseAfterMs, crossfadeMs = 0, meta }) => {
    if (totalChunks > 1 && streamPlayer) {
      streamPlayer.pushChunkMeta({
        jobId,
        chunkIndex,
        storage: meta?.storage || null,
        duration: meta?.duration || 0,
        pauseAfterMs,
        crossfadeMs: meta?.crossfadeMs ?? crossfadeMs ?? 0,
      });
      $('stream-play-row')?.classList.remove('hidden');
    }
  };

  let result;
  const stableJobId = job.checkpointJobId || job.id;
  if (job.engine === 'arbo') {
    result = await engineManager.synthesizeArbo({
      jobId: stableJobId,
      title: job.title,
      text: job.text,
      lang: job.lang,
      speakerId: job.speakerId,
      customDsp: job.customDsp,
      speed: job.speed,
      pauseMs: job.pauseMs,
      perfPrefs: prefs,
      resumeJob: job.resumeJob || null,
      onChunkReady: handleChunkReady,
      onProgress: (p) => setProgress(true, p.detail, p.percent, p),
    });
  } else {
    result = await engineManager.synthesizeOmniVoice({
      jobId: stableJobId,
      title: job.title,
      text: job.text,
      lang: job.lang,
      instruct: job.instruct,
      refTokens: job.refTokens,
      refText: job.refText,
      refRateTokens: job.refRateTokens ?? null,
      refInfo: job.refInfo,
      denoiseRef: job.denoiseRef,
      speed: job.speed,
      pauseMs: job.pauseMs,
      numStep: job.numStep,
      perfPrefs: prefs,
      resumeJob: job.resumeJob || null,
      onChunkReady: handleChunkReady,
      onRefInfo: async (measured) => {
        if (!job.savedProfileId || !measured) return;
        const existing = savedVoices.find((v) => v.id === job.savedProfileId);
        if (existing && existing.refInfo?.key !== measured.key) {
          existing.refInfo = measured;
          await saveVoiceProfile(existing).catch(() => {});
        }
      },
      onProgress: (p) => setProgress(true, p.detail, p.percent, p),
    });
  }

  streamPlayer?.markStreamComplete();
  streamPlayer?.stop();
  $('stream-play-row')?.classList.add('hidden');

  // BUG-12: Even if storage quota is completely exhausted, NEVER discard the finished render — still load it into Player!
  let savedItem = {
    id: `temp-${Date.now()}`,
    title: job.title,
    text: job.text,
    engine: result.engine,
    duration: result.duration,
    sampleRate: result.sampleRate,
    peaks: result.peaks,
    chunkCount: result.chunksMeta?.length || 1,
  };
  try {
    let historyBlob = result.wavBlob;
    // v3.8.0: Compress long audio (>=5 min, >12 MiB WAV) to MP3 128 kbps for IndexedDB history (~9x smaller, iOS quota safe)
    if (
      result.duration >= 300 &&
      result.wavBlob?.size > 12 * 1024 * 1024 &&
      result.jobId &&
      result.chunksMeta?.length
    ) {
      try {
        setProgress(true, 'Mengompresi arsip riwayat (MP3 hemat storage)...', 99);
        historyBlob = await engineManager.exportMp3FromJob({
          jobId: result.jobId,
          chunksMeta: result.chunksMeta,
          sampleRate: result.sampleRate,
          meta: { title: job.title, artist: 'AI Voice Studio' },
        });
      } catch (mp3Err) {
        console.warn('[History] Kompresi MP3 riwayat dilewati, menyimpan WAV:', mp3Err?.message);
        historyBlob = result.wavBlob;
      }
    }
    savedItem = await saveAudioHistoryItem({
      title: job.title,
      text: job.text,
      engine: result.engine,
      duration: result.duration,
      sampleRate: result.sampleRate,
      wavBlob: historyBlob,
      peaks: result.peaks,
      chunkCount: result.chunksMeta?.length || 1,
    });
    await refreshHistoryFromDb();
  } catch (histErr) {
    console.warn('[History] Gagal menyimpan riwayat:', histErr);
    showToast('Penyimpanan hampir penuh — audio tidak masuk riwayat, tetapi tetap siap diputar & diunduh.');
  }

  loadAudioIntoPlayer({
    ...savedItem,
    jobId: result.jobId,
    chunksMeta: result.chunksMeta,
    wavBlob: result.wavBlob,
    tempWavFile: result.tempWavFile || null,
    latencyMs: result.latencyMs,
    voiceCapture: result.voiceCapture || null,
    autoPlay,
  });
  await refreshResumableJobBanner();
  const keepIds = [result.jobId, ...productionQueue.map((q) => q.checkpointJobId || q.id)];
  pruneStaleJobStores(keepIds).catch(() => {});
  // Lightweight UI badge update only — never wake up model-download-worker right after heavy TTS!
  updateEngineStatusUI();
  updateActiveRamBadge();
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
  acquireDownloadWakeLock();
  $('btn-generate').disabled = true;
  $('btn-add-queue').disabled = true;
  if ($('btn-run-queue')) $('btn-run-queue').disabled = true;
  if ($('btn-preview-voice')) $('btn-preview-voice').disabled = true;
  $('btn-cancel-gen').classList.remove('hidden');
  setProgress(true, 'Memeriksa kesiapan model...', 5);

  try {
    const saved = await executeJob(job, { autoPlay: true });
    showToast('Audio selesai dibuat & tersimpan di riwayat!');
    notifyRenderComplete({ ok: true, enabled: !!prefs.notifyComplete, label: `${saved.title} (${Number(saved.duration || 0).toFixed(1)} dtk) selesai.` });
    if (prefs.autoUnloadRam) {
      engineManager.unload('all');
      updateEngineStatusUI();
      updateActiveRamBadge();
    }
  } catch (err) {
    console.error('[TTS]', err);
    streamPlayer?.stop();
    $('stream-play-row')?.classList.add('hidden');
    const info = classifyModelError(err);
    if (info.code === 'gpu-lost') {
      engineManager.unload('omnivoice');
      updateEngineStatusUI();
      updateActiveRamBadge();
    }
    if (info.code !== 'aborted') {
      const recovery = info.code === 'gpu-lost' && err?.resumable
        ? 'Progres tersimpan. Klik "Lanjutkan Render" di atas untuk melanjutkan tanpa mengulang dari awal, atau pilih Mode Pacing Ketat di Pengaturan Performa.'
        : info.recovery;
      showErrorBox('tts-error-box', `${info.title}: ${info.message}`, recovery);
    }
    notifyRenderComplete({ ok: false, enabled: !!prefs.notifyComplete, label: info.title });
    showToast(info.title);
    await refreshResumableJobBanner();
  } finally {
    isGenerating = false;
    $('btn-generate').disabled = false;
    $('btn-add-queue').disabled = false;
    if ($('btn-preview-voice')) $('btn-preview-voice').disabled = false;
    $('btn-cancel-gen').classList.add('hidden');
    setProgress(false);
    renderQueue();
    releaseDownloadWakeLockIfIdle();
  }
}

function renderQueue() {
  const card = $('queue-card');
  const list = $('queue-list');
  const runBtn = $('btn-run-queue');
  const clearBtn = $('btn-clear-queue');
  $('queue-count').textContent = String(productionQueue.length);

  if (!card || !list) return;
  card.classList.remove('hidden');

  if (productionQueue.length === 0) {
    if (runBtn) runBtn.disabled = true;
    if (clearBtn) clearBtn.classList.add('hidden');
    list.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-title">Antrean masih kosong</div>
        <div>Tekan <strong>Tambah ke Antrean</strong> untuk memproses beberapa naskah secara berurutan.</div>
      </div>`;
    return;
  }

  const hasPending = productionQueue.some((j) => j.status !== 'done');
  if (runBtn) runBtn.disabled = isGenerating || !hasPending;
  if (clearBtn) clearBtn.classList.remove('hidden');
  list.innerHTML = '';

  for (const job of productionQueue) {
    const badgeClass = job.status === 'done' ? 'green' : job.status === 'running' ? 'accent' : job.status === 'error' ? 'red' : '';
    const statusLabel = job.status === 'done' ? 'Selesai' : job.status === 'running' ? 'Sedang Diproses' : job.status === 'error' ? 'Gagal' : 'Menunggu';

    const row = document.createElement('div');
    row.className = 'queue-item';
    row.innerHTML = `
      <div class="item-main">
        <div class="history-text">${escapeHtml(job.text)}</div>
        <div class="history-sub">${escapeHtml(job.title)}</div>
      </div>
      <div class="btn-row">
        <span class="badge ${badgeClass}">${statusLabel}</span>
        ${job.status !== 'running' ? `<button type="button" class="btn btn-ghost btn-xs" data-qdel="${escapeHtml(job.id)}" aria-label="Hapus dari antrean">Hapus</button>` : ''}
      </div>
    `;
    list.appendChild(row);
  }
}

async function runProductionQueue() {
  if (isGenerating || productionQueue.length === 0) return;
  showErrorBox('tts-error-box', null);

  engineManager.activeSynthesisAbort = false;
  isGenerating = true;
  acquireDownloadWakeLock();
  $('btn-generate').disabled = true;
  $('btn-add-queue').disabled = true;
  $('btn-run-queue').disabled = true;
  if ($('btn-preview-voice')) $('btn-preview-voice').disabled = true;
  $('btn-cancel-gen').classList.remove('hidden');

  let completed = 0;
  let wasAborted = false;
  try {
    for (const job of productionQueue) {
      if (job.status === 'done') continue;
      if (engineManager.activeSynthesisAbort) {
        wasAborted = true;
        break;
      }

      job.checkpointJobId = job.checkpointJobId || job.id;
      job.status = 'running';
      renderQueue();
      try {
        // F-04: Resume from saved checkpoint if this queued job was previously interrupted/stopped
        const savedCp = await getJobRunById(job.checkpointJobId);
        const canResumeCp = savedCp && (savedCp.status === 'paused' || savedCp.status === 'running') &&
          ((savedCp.completedChunks?.length || 0) > 0 || (savedCp.completedTokenIndices?.length || 0) > 0);
        await executeJob(canResumeCp ? { ...job, resumeJob: savedCp } : job, { autoPlay: false });
        job.status = 'done';
        await deleteQueueJob(job.id).catch(() => {});
        completed++;
      } catch (err) {
        const info = classifyModelError(err);
        if (info.code === 'gpu-lost') {
          engineManager.unload('omnivoice');
          updateEngineStatusUI();
          updateActiveRamBadge();
        }
        if (info.code === 'aborted' || engineManager.activeSynthesisAbort) {
          wasAborted = true;
          job.status = 'pending';
          await saveQueueJob(job).catch(() => {});
          streamPlayer?.stop();
          $('stream-play-row')?.classList.add('hidden');
          await refreshResumableJobBanner();
          break;
        }
        job.status = 'error';
        await saveQueueJob(job).catch(() => {});
        showErrorBox('tts-error-box', `Antrean gagal pada "${job.text.slice(0, 32)}...": ${info.message}`, info.recovery);
      }
      renderQueue();
    }
    if (wasAborted) {
      showToast('Antrean dibatalkan.');
    } else if (completed > 0) {
      showToast(`${completed} pekerjaan antrean selesai diproduksi!`);
    }
    if (prefs.autoUnloadRam) {
      engineManager.unload('all');
      updateEngineStatusUI();
      updateActiveRamBadge();
    }
  } finally {
    isGenerating = false;
    $('btn-generate').disabled = false;
    $('btn-add-queue').disabled = false;
    if ($('btn-preview-voice')) $('btn-preview-voice').disabled = false;
    $('btn-cancel-gen').classList.add('hidden');
    setProgress(false);
    renderQueue();
    releaseDownloadWakeLockIfIdle();
  }
}

// ─── Studio Waveform Player & Persistent History ────────────────────────────

function setExportProgress(visible, detail = '', percent = 0) {
  const wrap = $('export-progress');
  if (!wrap) return;
  wrap.classList.toggle('hidden', !visible);
  if (!visible) return;
  $('export-progress-detail').textContent = detail;
  $('export-progress-pct').textContent = `${percent}%`;
  $('export-progress-bar').style.width = `${Math.max(4, percent)}%`;
}

function loadAudioIntoPlayer({
  pcm = null,
  pcm16 = null,
  wavBlob = null,
  tempWavFile = null,
  jobId = null,
  chunksMeta = null,
  sampleRate = 24000,
  peaks = null,
  title = 'Hasil Audio',
  duration = 0,
  latencyMs = 0,
  engine = 'arbo',
  voiceCapture = null,
  autoPlay = true,
}) {
  if (currentAudio?.wavUrl) URL.revokeObjectURL(currentAudio.wavUrl);
  if (currentAudio?.tempWavFile && currentAudio.tempWavFile !== tempWavFile) {
    engineManager?.cleanupExportTemp(currentAudio.tempWavFile).catch(() => {});
  }
  engineManager?.setProtectedTempWav(tempWavFile || null);
  let finalWav = wavBlob;
  if (!finalWav && pcm) {
    finalWav = encodeWav(pcm, sampleRate);
  } else if (!finalWav && pcm16) {
    const f32 = new Float32Array(pcm16.length);
    for (let i = 0; i < pcm16.length; i++) f32[i] = pcm16[i] / 32768;
    finalWav = encodeWav(f32, sampleRate);
  }
  if (!finalWav) return;

  const wavUrl = URL.createObjectURL(finalWav);
  const finalPeaks = peaks || (pcm ? computeWaveformPeaks(pcm, 72) : new Float32Array(72).fill(0.35));
  const dur = duration || Math.max(0.1, (finalWav.size - 44) / (sampleRate * 2));

  currentAudio = { jobId, chunksMeta, pcm16, sampleRate, wavBlob: finalWav, tempWavFile: tempWavFile || null, wavUrl, peaks: finalPeaks, title, duration: dur, engine, voiceCapture, voiceLocked: false };

  const lockBtn = $('btn-lock-voice');
  if (lockBtn) {
    const canLock = !!(voiceCapture && voiceCapture.tokens && voiceCapture.refText);
    lockBtn.classList.toggle('hidden', !canLock);
    lockBtn.disabled = false;
    lockBtn.textContent = 'Kunci Suara Ini';
  }

  const audioEl = $('audio-el');
  audioEl.src = wavUrl;
  audioEl.currentTime = 0;

  $('player-card').classList.remove('hidden');
  $('player-title').textContent = title;
  const speedHint = latencyMs > 0 && dur > 0 ? ` • ${(dur / (latencyMs / 1000)).toFixed(1)}x RT` : '';
  $('player-metrics').textContent = `${fmtTime(dur)}${latencyMs ? ` • ${(latencyMs / 1000).toFixed(1)} dtk` : ''}${speedHint}`;
  $('player-time').textContent = `0:00 / ${fmtTime(dur)}`;

  perfModal?.updateZipExportButtonUI();

  drawWaveform($('waveform-canvas'), finalPeaks, 0);
  if (autoPlay) audioEl.play().catch(() => {});
}

async function refreshResumableJobBanner() {
  const banner = $('resume-job-banner');
  if (!banner) return;
  // F-04: Never duplicate an interrupted Queue item in the standalone Resume banner
  const queueJobIds = productionQueue.filter((q) => q.status !== 'done').map((q) => q.checkpointJobId || q.id);
  pendingResumableJob = await getLatestIncompleteJob({ excludeIds: queueJobIds });
  if (!pendingResumableJob) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  const decodedDone = pendingResumableJob.completedChunks?.length || 0;
  const tokenDone = Array.isArray(pendingResumableJob.completedTokenIndices)
    ? pendingResumableJob.completedTokenIndices.length
    : pendingResumableJob.completedTokens
    ? Object.keys(pendingResumableJob.completedTokens).length
    : 0;
  const done = Math.min(pendingResumableJob.totalChunks || 0, decodedDone + tokenDone);
  const total = pendingResumableJob.totalChunks || 0;
  const engLabel = pendingResumableJob.engine === 'omnivoice' ? 'OmniVoice Pro' : 'ArboTTS Fast';
  banner.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
      <div>
        <strong>Render naskah panjang tersimpan (${done}/${total} bagian selesai • ${escapeHtml(engLabel)})</strong>
        <div style="font-size:12px;margin-top:2px;opacity:0.9;">"${escapeHtml((pendingResumableJob.text || '').slice(0, 70))}…"</div>
      </div>
      <div class="btn-row">
        <button type="button" class="btn btn-primary btn-xs" id="btn-resume-saved-job">Lanjutkan Render</button>
        <button type="button" class="btn btn-danger btn-xs" id="btn-discard-saved-job">Buang</button>
      </div>
    </div>
  `;
  banner.classList.remove('hidden');
}

async function handleResumeSavedJob() {
  if (!pendingResumableJob || isGenerating) return;
  const rj = pendingResumableJob;
  selectEngine(rj.engine);
  await handleGenerate({
    engine: rj.engine,
    title: rj.title,
    text: rj.text,
    lang: rj.lang !== undefined ? rj.lang : (rj.engine === 'arbo' ? 'id' : null),
    speed: rj.speed || 1.0,
    pauseMs: rj.pauseMs ?? 300,
    numStep: rj.numStep || 20,
    speakerId: rj.speakerId || 'arbo',
    customDsp: rj.customDsp || null,
    instruct: rj.instruct || 'female, moderate pitch',
    refTokens: rj.refTokens || null,
    refText: rj.refText || null,
    refRateTokens: rj.refRateTokens ?? null,
    refInfo: rj.knownRefInfo || null,
    denoiseRef: !!rj.denoiseRef,
    resumeJob: rj,
  });
}

async function refreshHistoryFromDb() {
  audioHistory = await listAudioHistory();
  renderHistory();
}

function renderHistory() {
  const card = $('history-card');
  const list = $('history-list');
  const clearBtn = $('btn-clear-history');
  if (!card || !list) return;
  card.classList.remove('hidden');

  if (audioHistory.length === 0) {
    if (clearBtn) clearBtn.classList.add('hidden');
    list.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-title">Belum ada riwayat audio</div>
        <div>Audio yang selesai dibuat otomatis tersimpan di sini agar bisa diputar atau diunduh kembali.</div>
      </div>`;
    return;
  }

  if (clearBtn) clearBtn.classList.remove('hidden');
  list.innerHTML = '';

  for (const item of audioHistory) {
    const d = new Date(item.createdAt || Date.now());
    const dateStr = d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' });
    const timeStr = d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
    const engLabel = item.engine === 'omnivoice' ? 'OmniVoice Pro' : 'ArboTTS Fast';
    const durStr = `${Number(item.duration || 0).toFixed(1)} dtk`;
    const safeId = escapeHtml(item.id);
    const row = document.createElement('div');
    row.className = 'history-item';
    row.innerHTML = `
      <div class="item-main">
        <div class="history-text">${escapeHtml(item.title)}</div>
        <div class="history-sub">${escapeHtml(engLabel)} • ${escapeHtml(durStr)} • ${escapeHtml(dateStr)}, ${escapeHtml(timeStr)}</div>
      </div>
      <div class="btn-row">
        <button type="button" class="btn btn-primary btn-xs" data-hplay="${safeId}">Putar</button>
        <button type="button" class="btn btn-secondary btn-xs" data-hdown="${safeId}">Unduh</button>
        <button type="button" class="btn btn-secondary btn-xs" data-hrename="${safeId}">Ubah Nama</button>
        <button type="button" class="btn btn-danger btn-xs" data-hdel="${safeId}">Hapus</button>
      </div>
    `;
    list.appendChild(row);
  }
}

function triggerDownload(blob, filename, { revokeAfterMs = 15000 } = {}) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), revokeAfterMs);
}

// ─── Voice Studio & Voice Library (Delegated to js/ui-voices.js) ────────────

async function refreshSavedVoices() {
  savedVoices = await listSavedVoices();
  selectEngine(activeEngine, $('tts-voice').value.replace(/^saved:/, ''));
  renderVoiceStudioAndLibrary();
}

function renderVoiceStudioAndLibrary() {
  voicesUI?.render();
}

// ─── Phase 9: Voice Cloning Readiness Panel & Workflow ──────────────────────

function setCloneMode(mode) {
  cloneMode = mode;
  $('btn-clone-mode-neural').classList.toggle('active', mode === 'neural');
  $('btn-clone-mode-acoustic').classList.toggle('active', mode === 'acoustic');
  $('clone-neural-fields').classList.toggle('hidden', mode !== 'neural');
  $('clone-acoustic-metrics').classList.toggle('hidden', mode !== 'acoustic');
  showErrorBox('clone-error-box', null);
  renderCloneReadiness();
}

function renderCloneComponentRow(modelId, title, subtitle, { optionalLabel = '' } = {}) {
  const spec = getModelSpec(modelId);
  const st = modelStates[modelId];
  if (!spec || !st) return '';

  const sizeInfo = `${formatBytes(st.cachedBytes)} / ${formatBytes(st.totalBytes)}`;
  const btns = [];
  if (!st.compatible) {
    btns.push(`<span style="font-size:11.5px;color:#fca5a5;">${escapeHtml(st.compatReason || 'Tidak kompatibel')}</span>`);
  } else if (st.downloading) {
    btns.push(`<button type="button" class="btn btn-danger btn-xs" data-clone-cancel="${modelId}">Batalkan</button>`);
  } else {
    if (!isModelUsable(st)) {
      const dlText = st.partial ? `Lanjutkan ${spec.shortName}` : `Unduh ${spec.shortName}`;
      btns.push(`<button type="button" class="btn btn-primary btn-xs" data-clone-dl="${modelId}">${escapeHtml(dlText)}</button>`);
    } else {
      btns.push(`<button type="button" class="btn btn-secondary btn-xs" data-clone-verify="${modelId}">Verifikasi</button>`);
    }
    if (isModelUsable(st) || st.partial) {
      btns.push(`<button type="button" class="btn btn-danger btn-xs" data-clone-del="${modelId}">Hapus</button>`);
    }
  }

  return `
    <div class="readiness-row">
      <div class="readiness-head">
        <div>
          <div class="readiness-title">${escapeHtml(title)} ${optionalLabel ? `<span class="badge">${escapeHtml(optionalLabel)}</span>` : ''}</div>
          <div class="readiness-sub">${escapeHtml(subtitle)} • ${escapeHtml(st.backendLabel)} • ${escapeHtml(sizeInfo)}</div>
        </div>
        ${renderStatusBadge(st.status)}
      </div>
      <div class="progress-wrap ${st.downloading ? '' : 'hidden'}" id="clone-dl-wrap-${modelId}" style="margin-top:0;padding:8px;">
        <div class="progress-head" style="font-size:11.5px;margin-bottom:5px;">
          <span id="clone-dl-detail-${modelId}">${escapeHtml(st.downloadProgress?.detail || 'Mengunduh...')}</span>
          <span id="clone-dl-pct-${modelId}">${st.downloadProgress?.percent ?? 0}%</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" id="clone-dl-bar-${modelId}" style="width:${Math.max(3, st.downloadProgress?.percent ?? 0)}%;"></div>
        </div>
      </div>
      <div class="btn-row">${btns.join('')}</div>
    </div>
  `;
}

function renderCloneReadiness() {
  const body = $('clone-readiness-body');
  const titleEl = $('clone-readiness-title');
  if (!body) return;

  if (cloneMode === 'neural') {
    if (titleEl) titleEl.textContent = 'Kesiapan Model — Neural Zero-Shot';
    body.innerHTML = [
      renderCloneComponentRow(
        'higgs-audio-encoder',
        'HiggsAudioV2 Voice Encoder',
        'Wajib untuk ekstraksi voice tokens dari audio referensi (~622 MB, independen dari OmniVoice Core)'
      ),
      renderCloneComponentRow(
        'omnivoice-core',
        'OmniVoice Pro Core',
        'Dependensi tahap TTS untuk memutar profil suara hasil Neural Zero-Shot (~1.2 GB)'
      ),
      renderCloneComponentRow(
        'whisper-large-v3-turbo',
        'Whisper Large-v3-Turbo',
        'Untuk Auto-Transkrip audio referensi (~936 MB). Tidak wajib — transkrip manual selalu tersedia',
        { optionalLabel: 'Opsional' }
      ),
    ].join('');

    const wSt = modelStates['whisper-large-v3-turbo'];
    const wBtn = $('btn-whisper-asr');
    if (wBtn && wSt) {
      if (!wSt.compatible) wBtn.textContent = 'Auto-Transkrip (Butuh WebGPU f16)';
      else if (isModelUsable(wSt)) wBtn.textContent = 'Auto-Transkrip (Whisper Siap)';
      else wBtn.textContent = 'Auto-Transkrip (Unduh Whisper 936 MB)';
    }
  } else {
    if (titleEl) titleEl.textContent = 'Kesiapan Model — Acoustic Fast';
    body.innerHTML = [
      renderCloneComponentRow(
        'arbo-paradee-8m',
        'ArboTTS Fast (Paradee-8M INT8)',
        'Dipakai bersama TTS & Acoustic Fast (+ DSP). Tidak memerlukan encoder tambahan dan tidak mengunduh duplikat'
      ),
    ].join('');
  }
}

function updateCloneQualityHint(q) {
  const box = $('clone-quality-hint');
  if (!box) return;
  if (!q || !q.duration) {
    box.classList.add('hidden');
    return;
  }
  const silPct = Math.round((q.silenceRatio || 0) * 100);
  const rmsTxt = Number.isFinite(q.rmsDb) ? `${q.rmsDb.toFixed(0)} dBFS` : '-';
  if (q.warnings && q.warnings.length > 0) {
    box.className = 'notice amber';
    box.innerHTML = `<strong>Tips Kualitas Referensi</strong> (Volume ${rmsTxt} • Jeda kosong ~${silPct}%):<ul style="margin:5px 0 0 18px;padding:0;">${q.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>`;
  } else {
    box.className = 'notice green';
    box.innerHTML = `<strong>Kualitas potongan sangat baik</strong> (${q.duration.toFixed(1)} dtk • Volume ${rmsTxt} • Jeda kosong ~${silPct}%). Siap untuk ekstraksi Voice Clone.`;
  }
  box.classList.remove('hidden');
}

function setCloneProgress(visible, detail = '', percent = null) {
  $('clone-progress').classList.toggle('hidden', !visible);
  if (!visible) return;
  $('clone-progress-detail').textContent = detail;
  $('clone-progress-pct').textContent = percent != null ? `${percent}%` : '...';
  $('clone-progress-bar').style.width = `${Math.max(5, percent ?? 25)}%`;
}

function resetCloneEditorState() {
  trimEditor?.clear?.();
  hasCloneAudio = false;
  if ($('clone-file')) $('clone-file').value = '';
  if ($('clone-file-label')) $('clone-file-label').textContent = 'Ketuk untuk unggah audio (WAV, MP3, M4A)';
  if ($('clone-source-badge')) {
    $('clone-source-badge').textContent = 'Belum ada';
    $('clone-source-badge').className = 'badge';
  }
  $('clone-trim-card')?.classList.add('hidden');
  $('clone-save-card')?.classList.add('hidden');
}

async function handleCloneAudioLoaded(blob, label) {
  showErrorBox('clone-error-box', null);
  // BUG-06: Guard against oversized video/audio files crashing mobile Safari RAM during decode
  if (blob && blob.size > MAX_CLONE_UPLOAD_BYTES) {
    showErrorBox(
      'clone-error-box',
      `Ukuran file terlalu besar (${formatBytes(blob.size)}). Batas aman browser adalah ${formatBytes(MAX_CLONE_UPLOAD_BYTES)}.`,
      'Potong audio terlebih dahulu menjadi klip pendek (10–30 detik) atau pilih file MP3/M4A yang lebih ringan.'
    );
    if ($('clone-file')) $('clone-file').value = '';
    return;
  }
  try {
    $('clone-file-label').textContent = `Memuat ${label}...`;
    const audioBuf = await trimEditor.loadBlob(blob);
    hasCloneAudio = true;

    $('clone-source-badge').textContent = `${audioBuf.duration.toFixed(1)} dtk`;
    $('clone-source-badge').className = 'badge green';
    $('clone-file-label').textContent = `Siap: ${label} (ketuk untuk ganti)`;
    $('clone-trim-card').classList.remove('hidden');
    $('clone-save-card').classList.remove('hidden');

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

  const wSt = modelStates['whisper-large-v3-turbo'];
  if (wSt && !wSt.compatible) {
    showErrorBox(
      'clone-error-box',
      wSt.compatReason || 'Whisper membutuhkan WebGPU shader-f16.',
      'Ketik transkrip secara manual di kotak teks — lebih cepat dan tidak perlu mengunduh Whisper.'
    );
    return;
  }

  if (!isModelUsable(wSt)) {
    const ok = window.confirm(
      'Whisper Large-v3-Turbo (~936 MB) belum diunduh. Kamu bisa tetap mengetik transkrip manual tanpa mengunduh Whisper.\n\nUnduh Whisper secara mandiri sekarang?'
    );
    if (!ok) return;
    const downloaded = await triggerIndependentDownload('whisper-large-v3-turbo');
    if (!downloaded) return;
  }

  isCloningBusy = true;
  acquireDownloadWakeLock();
  $('btn-whisper-asr').disabled = true;
  $('btn-create-clone').disabled = true;
  $('btn-cancel-clone').classList.remove('hidden');
  setCloneProgress(true, 'Menyiapkan audio 16 kHz untuk Whisper (lokal)...', 10);

  try {
    const pcm16k = await trimEditor.getTrimmedPcm(16000);
    const res = await engineManager.transcribeReferenceAudio(
      pcm16k,
      (p) => setCloneProgress(true, p.detail, p.percent),
      { localOnly: true }
    );
    $('clone-ref-text').value = res.text.trim();
    showToast('Transkrip otomatis selesai! Periksa kembali ketepatan teksnya.');
  } catch (err) {
    const info = classifyModelError(err);
    if (info.code !== 'aborted') {
      showErrorBox('clone-error-box', `${info.title}: ${info.message}`, info.recovery);
    } else {
      showToast('Auto-transkrip Whisper dibatalkan.');
    }
  } finally {
    isCloningBusy = false;
    $('btn-whisper-asr').disabled = false;
    $('btn-create-clone').disabled = false;
    $('btn-cancel-clone').classList.add('hidden');
    setCloneProgress(false);
    releaseDownloadWakeLockIfIdle();
    updateEngineStatusUI();
    updateActiveRamBadge();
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
      const arboReady = isModelUsable(modelStates['arbo-paradee-8m']);
      showToast(
        arboReady
          ? `Profil "${profile.name}" disimpan & siap digunakan di ArboTTS!`
          : `Profil "${profile.name}" disimpan! Unduh ArboTTS (~9 MB) di menu TTS untuk memutarnya.`
      );
      resetCloneEditorState();
      selectEngine('arbo', profile.id);
      switchView('tts');
    } catch (err) {
      showErrorBox('clone-error-box', err.message || 'Gagal membuat profil acoustic clone.');
    }
    return;
  }

  const refText = ($('clone-ref-text').value || '').trim();
  if (!refText) {
    showErrorBox(
      'clone-error-box',
      'Transkrip audio referensi masih kosong.',
      'Ketik persis kalimat yang diucapkan pada potongan audio (atau gunakan tombol Auto-Transkrip Whisper).'
    );
    return;
  }

  // Phase 4: Validate transcript weight vs effective speech duration to prevent skipped words / weird pauses
  const q = trimEditor?.analyzeSelectionQuality?.();
  if (q && q.effectiveSpeechSec > 1.5) {
    const textWeight = calculateTotalWeight(refText);
    const charsPerSec = textWeight / q.effectiveSpeechSec;
    if (charsPerSec < 5.0 || charsPerSec > 32.0) {
      const warnMsg =
        charsPerSec < 5.0
          ? `Transkrip terlihat terlalu pendek dibanding durasi ucapan (${q.effectiveSpeechSec.toFixed(1)} dtk). Transkrip yang tidak persis kata-per-kata dapat menyebabkan hasil cloning banyak jeda atau melompati kata.`
          : `Transkrip terlihat terlalu panjang dibanding durasi ucapan (${q.effectiveSpeechSec.toFixed(1)} dtk). Pastikan transkrip hanya berisi kata pada potongan Trim Editor.`;
      const proceed = window.confirm(`${warnMsg}\n\nTetap lanjutkan membuat profil dengan transkrip ini?`);
      if (!proceed) return;
    }
  }

  const encSt = modelStates['higgs-audio-encoder'];
  if (encSt && !encSt.compatible) {
    showErrorBox(
      'clone-error-box',
      encSt.compatReason || 'Perangkat belum mendukung HiggsAudioV2 Voice Encoder.',
      'Beralih ke metode Acoustic Fast (ArboTTS) untuk perangkat ini.'
    );
    return;
  }

  if (!isModelUsable(encSt)) {
    const ok = window.confirm(
      'HiggsAudioV2 Voice Encoder (~622 MB) belum diunduh di browser.\n\nUnduh Encoder terlebih dahulu sekarang? (Setelah terunduh, ekstraksi embedding bisa dijalankan kapan saja tanpa unduh ulang.)'
    );
    if (!ok) {
      showErrorBox(
        'clone-error-box',
        'HiggsAudioV2 Voice Encoder belum tersedia.',
        'Klik "Unduh HiggsAudioV2 Encoder" pada panel Kesiapan Model di atas sebelum mengekstrak embedding.'
      );
      return;
    }
    const downloaded = await triggerIndependentDownload('higgs-audio-encoder');
    if (!downloaded) return;
  }

  isCloningBusy = true;
  acquireDownloadWakeLock();
  $('btn-create-clone').disabled = true;
  $('btn-whisper-asr').disabled = true;
  $('btn-cancel-clone').classList.remove('hidden');
  setCloneProgress(true, 'Menyiapkan potongan audio 24 kHz & memuat Encoder lokal...', 10);

  try {
    const rawPcm24k = await trimEditor.getTrimmedPcm(24000);
    // Trim leading/trailing silence and normalize quiet mic recordings like upstream OmniVoice
    const pcm24k = prepareReference(rawPcm24k, 24000, { hop: 960 });
    const enc = await engineManager.encodeVoiceReference(
      pcm24k,
      (p) => setCloneProgress(true, p.detail, p.percent),
      { localOnly: true }
    );

    const profile = await saveVoiceProfile({
      name,
      description: description || `Neural Clone (${enc.duration.toFixed(1)} dtk • ${enc.tokenCount} token)`,
      engine: 'omnivoice',
      kind: 'neural-clone',
      refTokens: enc.tokens,
      refText,
      defaultSpeed: 1.0,
    });

    await refreshSavedVoices();
    const omniReady = isModelUsable(modelStates['omnivoice-core']);
    showToast(
      omniReady
        ? `Profil Neural Clone "${profile.name}" disimpan & siap dipakai!`
        : `Profil "${profile.name}" disimpan! Unduh OmniVoice Pro untuk memutar suara ini di menu TTS.`
    );
    // BUG-06: Free decoded reference AudioBuffer RAM immediately before entering TTS view!
    resetCloneEditorState();
    selectEngine('omnivoice', profile.id);
    switchView('tts');
  } catch (err) {
    console.error('[Clone]', err);
    const info = classifyModelError(err);
    if (info.code !== 'aborted') {
      showErrorBox('clone-error-box', `${info.title}: ${info.message}`, info.recovery);
    } else {
      showToast('Ekstraksi Voice Cloning dibatalkan.');
    }
  } finally {
    isCloningBusy = false;
    $('btn-create-clone').disabled = false;
    $('btn-whisper-asr').disabled = false;
    $('btn-cancel-clone').classList.add('hidden');
    setCloneProgress(false);
    releaseDownloadWakeLockIfIdle();
    updateEngineStatusUI();
    updateActiveRamBadge();
  }
}

// ─── Phase 7, 10, 11, 14: Model Manager V2 & Diagnostics UI ─────────────────

async function renderModelManagerView() {
  renderDownloadQueueBanner();

  const est = await getStorageEstimate();
  const totalVerifiedBytes = Object.values(modelStates).reduce((s, m) => s + (m?.cachedBytes || 0), 0);
  const persistLabel = capabilities?.storagePersisted ? ' • Persisten' : '';
  $('storage-usage-text').textContent =
    `Model terverifikasi: ${formatBytes(totalVerifiedBytes)} (Total situs: ${formatBytes(est.usage)}${persistLabel})`;
  $('storage-quota-text').textContent = est.quota ? `Estimasi kuota: ${formatBytes(est.quota)}` : '';
  const pct = est.quota ? Math.min(100, Math.round((est.usage / est.quota) * 100)) : 0;
  $('storage-bar').style.width = `${Math.max(totalVerifiedBytes > 0 ? 3 : 0, pct)}%`;

  const container = $('model-manager-list');
  if (!container) return;
  container.innerHTML = '';

  for (const m of MODEL_CATALOG) {
    const st = modelStates[m.id] || {
      status: MODEL_STATUS.NOT_DOWNLOADED,
      statusMeta: STATUS_META[MODEL_STATUS.NOT_DOWNLOADED],
      compatible: true,
      backendLabel: m.supportedBackends.join(' / '),
      cachedBytes: 0,
      totalBytes: m.estimatedBytes,
      storages: [],
      files: [],
    };

    const storageText =
      st.storages?.length > 0
        ? st.storages.map((s) => (s === 'opfs' ? 'OPFS' : s === 'indexeddb' ? 'IndexedDB' : s === 'cache-api' ? 'Cache API' : 'Manifest Cache')).join(' + ')
        : m.storageFormat;

    const langsText = m.languages?.slice(0, 3).join(', ') + (m.languages?.length > 3 ? ` (+${m.languages.length - 3})` : '') || '-';
    const sizeDisplay = st.cachedBytes > 0 ? `${formatBytes(st.cachedBytes)} / ${formatBytes(st.totalBytes)}` : formatBytes(st.totalBytes);

    let integritySummary = 'Belum diunduh';
    if (st.files?.length > 0 && (st.cachedBytes > 0 || isModelUsable(st))) {
      const statuses = st.files.map((f) => f.integrityStatus || (f.corrupted ? 'corrupted' : f.complete ? 'size_structure_valid' : 'incomplete'));
      if (statuses.includes('sha256_mismatch')) integritySummary = 'SHA-256 tidak cocok';
      else if (statuses.includes('corrupted')) integritySummary = 'File rusak';
      else if (statuses.includes('incomplete')) integritySummary = 'Belum lengkap';
      else if (statuses.every((s) => s === 'sha256_verified')) integritySummary = 'SHA-256 terverifikasi';
      else if (statuses.includes('sha256_verified')) integritySummary = 'Sebagian SHA-256 • Valid';
      else if (statuses.includes('checksum_unavailable')) integritySummary = 'Checksum belum tersedia';
      else integritySummary = 'Ukuran & struktur valid';
    }

    const fileRowsHtml = (st.files || [])
      .map((f) => {
        const iStatus = f.integrityStatus || (f.corrupted ? 'corrupted' : f.complete ? 'size_structure_valid' : 'incomplete');
        let fBadge;
        let integrityNote = '';
        if (iStatus === 'sha256_mismatch') {
          fBadge = '<span class="badge red">SHA-256 Mismatch</span>';
          integrityNote = ' • Checksum tidak cocok';
        } else if (f.corrupted || iStatus === 'corrupted') {
          fBadge = '<span class="badge red">Rusak</span>';
        } else if (!f.complete && !f.verified) {
          fBadge = f.verifiedBytes > 0
            ? `<span class="badge amber">Belum Lengkap (${f.doneParts}/${f.totalParts})</span>`
            : '<span class="badge">Belum Lengkap</span>';
        } else if (iStatus === 'sha256_verified') {
          fBadge = '<span class="badge green">SHA-256 Verified</span>';
          integrityNote = f.sha256 ? ` • SHA-256 ${f.sha256.slice(0, 12)}…` : '';
        } else if (iStatus === 'checksum_unavailable') {
          fBadge = '<span class="badge green">Ukuran &amp; Struktur Valid</span>';
          integrityNote = f.sha256
            ? ` • Checksum resmi belum tersedia (Lokal ${f.sha256.slice(0, 10)}…)`
            : ' • Checksum resmi belum tersedia';
        } else {
          fBadge = '<span class="badge green">Ukuran &amp; Struktur Valid</span>';
          integrityNote = f.sha256SkippedReason
            ? ` • ${f.sha256SkippedReason}`
            : ' • Pemeriksaan ukuran & struktur';
        }
        const chunkText = f.totalParts > 1 ? ` • Chunk ${f.doneParts}/${f.totalParts} (kurang ${f.missingParts})` : '';
        return `
          <div class="file-detail-item">
            <div>
              <div class="file-detail-name">${escapeHtml(f.name)}</div>
              <div class="file-detail-meta">
                ${formatBytes(f.verifiedBytes)} / ${formatBytes(f.expectedBytes || f.actualBytes)} • ${escapeHtml(f.storage)}${escapeHtml(chunkText)}${escapeHtml(integrityNote)}
                ${f.reason ? ` • <span style="color:#fca5a5;">${escapeHtml(f.reason)}</span>` : ''}
              </div>
            </div>
            ${fBadge}
          </div>
        `;
      })
      .join('');

    const actionBtns = [];
    if (!st.compatible) {
      actionBtns.push(`<button class="btn btn-secondary btn-sm" disabled>Tidak Kompatibel</button>`);
    } else if (st.updating) {
      actionBtns.push(`<button class="btn btn-danger btn-sm" data-cancel-model="${escapeHtml(m.id)}">Batalkan Update</button>`);
    } else if (st.downloading) {
      actionBtns.push(`<button class="btn btn-danger btn-sm" data-cancel-model="${escapeHtml(m.id)}">Batalkan Unduhan</button>`);
    } else {
      if (isModelUsable(st)) {
        if (st.updateAvailable) {
          actionBtns.push(`<button class="btn btn-primary btn-sm" data-update-model="${escapeHtml(m.id)}">Perbarui Model (v${escapeHtml(st.catalogVersion)})</button>`);
        }
        if (m.id === 'arbo-paradee-8m' || m.id === 'omnivoice-core') {
          if (st.status === MODEL_STATUS.ACTIVE) {
            actionBtns.push(`<button type="button" class="btn btn-secondary btn-sm" data-unload-model="${escapeHtml(m.id)}">Lepas Memori</button>`);
          } else {
            actionBtns.push(`<button type="button" class="btn ${st.updateAvailable ? 'btn-secondary' : 'btn-primary'} btn-sm" data-load-model="${escapeHtml(m.id)}">Muat ke Memori</button>`);
          }
        }
        actionBtns.push(`<button class="btn btn-secondary btn-sm" data-verify-model="${escapeHtml(m.id)}">Verifikasi</button>`);
        actionBtns.push(`<button class="btn btn-danger btn-sm" data-del-model="${escapeHtml(m.id)}">Hapus Model</button>`);
      } else {
        const dlLabel =
          st.status === MODEL_STATUS.PARTIAL || st.status === MODEL_STATUS.INCOMPLETE
            ? 'Lanjutkan Unduhan'
            : st.status === MODEL_STATUS.FAILED
            ? 'Coba Unduh Ulang'
            : 'Unduh Model';
        actionBtns.push(`<button class="btn btn-primary btn-sm" data-dl-model="${escapeHtml(m.id)}">${dlLabel}</button>`);
        if (st.cachedBytes > 0 || st.partial) {
          actionBtns.push(`<button class="btn btn-secondary btn-sm" data-verify-model="${escapeHtml(m.id)}">Verifikasi</button>`);
          actionBtns.push(`<button class="btn btn-danger btn-sm" data-del-model="${escapeHtml(m.id)}">Hapus Sisa</button>`);
        }
      }
    }

    const updStageBadge = st.updating
      ? (st.updateProgress?.stage === 'installing'
          ? '<span class="badge accent">Menginstal</span>'
          : st.updateProgress?.stage === 'verifying'
          ? '<span class="badge accent">Memverifikasi</span>'
          : '<span class="badge accent">Mengunduh</span>')
      : null;

    const updateNoticeHtml = st.updateNotice && !st.updating
      ? `<div class="notice ${st.updateNotice.state === 'updated' ? 'green' : st.updateNotice.state === 'cancelled' ? 'amber' : 'red'}" style="margin-top:8px;margin-bottom:10px;">
           <strong>${st.updateNotice.state === 'updated' ? 'Berhasil diperbarui' : st.updateNotice.state === 'cancelled' ? 'Update dibatalkan' : 'Gagal diperbarui'}:</strong> ${escapeHtml(st.updateNotice.message || '')}
           ${st.updateNotice.recovery ? `<div style="margin-top:3px;font-size:12px;">${escapeHtml(st.updateNotice.recovery)}</div>` : ''}
         </div>`
      : '';

    const updateBannerHtml = st.updateAvailable && !st.updating
      ? `<div class="notice amber" style="margin-top:8px;margin-bottom:10px;">
           <strong>Update tersedia:</strong> Terpasang <code>v${escapeHtml(st.installedVersion)}</code> → Tersedia <code>v${escapeHtml(st.catalogVersion)}</code>. Model lama tetap aman selama pembaruan diunduh &amp; diverifikasi.
         </div>`
      : '';

    const errHtml =
      st.lastError && st.status !== MODEL_STATUS.READY && st.status !== MODEL_STATUS.ACTIVE && !st.downloading && !st.updating
        ? `<div class="notice red" style="margin-top:8px;margin-bottom:10px;">
             <strong>${escapeHtml(st.lastError.title || 'Catatan Integritas')}:</strong> ${escapeHtml(st.lastError.message || '')}
             ${st.lastError.recovery ? `<div style="margin-top:3px;font-size:12px;">${escapeHtml(st.lastError.recovery)}</div>` : ''}
           </div>`
        : '';

    const compatHtml = !st.compatible
      ? `<div class="notice amber" style="margin-top:8px;margin-bottom:10px;">${escapeHtml(st.compatReason || '')}</div>`
      : '';

    const versionLine = st.updateAvailable
      ? `Terpasang v${escapeHtml(st.installedVersion)} → Tersedia v${escapeHtml(st.catalogVersion)}`
      : `v${escapeHtml(st.installedVersion || m.version)}`;

    const card = document.createElement('div');
    card.className = 'model-card';
    card.innerHTML = `
      <div class="card-header" style="margin-bottom:6px;">
        <div style="min-width:0;">
          <div class="model-card-title">${escapeHtml(m.name)}</div>
          <div class="model-card-sub">${escapeHtml(m.category)} • ${versionLine}${st.updateAvailable && !st.updating ? ` <span class="badge amber" style="margin-left:4px;">Update tersedia</span>` : ''}</div>
        </div>
        ${updStageBadge || renderStatusBadge(st.status, st.queued && !st.downloadProgress ? 'Antrean' : '')}
      </div>
      <p class="helper-text" style="margin:6px 0 10px;">${escapeHtml(m.description)}</p>
      ${compatHtml}
      ${updateBannerHtml}
      ${updateNoticeHtml}
      ${errHtml}
      <div class="model-meta-grid">
        <div class="meta-pill"><span>Ukuran</span><strong>${escapeHtml(sizeDisplay)}</strong></div>
        <div class="meta-pill"><span>Bahasa</span><strong>${escapeHtml(langsText)}</strong></div>
        <div class="meta-pill"><span>Backend</span><strong>${escapeHtml(st.backendLabel)}</strong></div>
        <div class="meta-pill"><span>Integritas</span><strong>${escapeHtml(integritySummary)}</strong></div>
      </div>
      <div class="progress-wrap ${(st.downloading || st.updating) ? '' : 'hidden'}" id="dl-wrap-${escapeHtml(m.id)}" style="margin-bottom:10px;">
        <div class="progress-head">
          <span id="dl-detail-${escapeHtml(m.id)}">${escapeHtml(st.downloadProgress?.detail || 'Mengunduh...')}</span>
          <span class="progress-pct" id="dl-pct-${escapeHtml(m.id)}">${st.downloadProgress?.percent ?? 0}%</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" id="dl-bar-${escapeHtml(m.id)}" style="width:${Math.max(3, st.downloadProgress?.percent ?? 0)}%;"></div>
        </div>
      </div>
      <details class="file-details">
        <summary>Detail File &amp; Integritas (${st.completeFiles}/${st.fileCount} file • ${escapeHtml(storageText)})</summary>
        <div class="caption-text" style="margin-top:6px;">Lisensi: ${escapeHtml(m.license)}</div>
        <div class="file-detail-list">${fileRowsHtml || '<div class="file-detail-meta">Belum ada file tersimpan.</div>'}</div>
      </details>
      <div class="btn-row">${actionBtns.join('')}</div>
    `;
    container.appendChild(card);
  }

  if (capabilities) {
    const plat = capabilities.isIOS ? 'iOS / iPadOS' : capabilities.isAndroid ? 'Android' : 'Desktop';
    $('diag-platform').textContent = `${plat}${capabilities.isSafari ? ' • Safari' : ''}${capabilities.isStandalonePWA ? ' • PWA' : ''}`;
    $('diag-grid').innerHTML = `
      <div class="meta-pill"><span>WebGPU</span><strong>${capabilities.hasWebGPU ? 'Tersedia' : 'Tidak Ada'}</strong></div>
      <div class="meta-pill"><span>Shader F16</span><strong>${capabilities.hasShaderF16 ? 'Didukung' : 'Tidak'}</strong></div>
      <div class="meta-pill"><span>WASM SIMD</span><strong>${capabilities.hasWasmSimd ? 'Aktif' : 'Standar'}</strong></div>
      <div class="meta-pill"><span>OPFS Disk</span><strong>${capabilities.hasOPFS ? 'Tersedia' : 'Cache API'}</strong></div>
      <div class="meta-pill"><span>RAM Perangkat</span><strong>${capabilities.memoryGB ? `~${capabilities.memoryGB} GB` : 'Tidak diekspos browser'}</strong></div>
      <div class="meta-pill"><span>CPU Threads</span><strong>${capabilities.cores || '-'} core</strong></div>
      <div class="meta-pill"><span>Jaringan</span><strong>${capabilities.isOnline ? 'Online' : 'Offline'}</strong></div>
      <div class="meta-pill"><span>Storage Persisten</span><strong>${capabilities.storagePersisted ? 'Aktif' : 'Standar OS'}</strong></div>
    `;

    $('diag-compat-list').innerHTML = MODEL_CATALOG.map((m) => {
      const st = modelStates[m.id];
      return `
        <div class="compat-row">
          <div><strong>${escapeHtml(m.shortName)}</strong> <span style="color:var(--text-muted);font-size:11.5px;">(${escapeHtml(st?.backendLabel || '-')})</span></div>
          <span class="badge ${st?.compatible ? 'green' : 'red'}">${st?.compatible ? 'Kompatibel' : 'Tidak Kompatibel'}</span>
        </div>
      `;
    }).join('');
  }
}

async function handleRunStorageDiagnostics() {
  const box = $('storage-diagnostic-box');
  if (box) {
    box.textContent = 'Menjalankan verifikasi integritas seluruh model tersimpan...';
    box.classList.remove('hidden');
  }
  const summary = [];
  for (const m of MODEL_CATALOG) {
    const st = modelStates[m.id];
    if (!st || (st.cachedBytes === 0 && !st.installed && !st.partial)) {
      summary.push(`${m.shortName}: Belum diunduh`);
      continue;
    }
    try {
      const { report } = await verifyModel(m.id, { capabilities });
      if (report.verified) {
        summary.push(`${m.shortName}: OK (${report.completeFiles}/${report.fileCount} file terverifikasi)`);
      } else {
        summary.push(`${m.shortName}: Tidak lengkap (${report.reason || `${report.completeFiles}/${report.fileCount} file`})`);
      }
    } catch (err) {
      summary.push(`${m.shortName}: Gagal cek (${err.message})`);
    }
  }
  await refreshAllModelUI();
  if (box) {
    box.innerHTML = `<strong>Hasil Diagnostik Storage:</strong><br/>${summary.map((s) => escapeHtml(s)).join('<br/>')}`;
    box.classList.remove('hidden');
  }
  showToast('Diagnostik integritas storage selesai.');
}

// ─── Initialization & Event Wiring ──────────────────────────────────────────

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .register('./sw.js')
      .then((reg) => {
        const promoteWaitingIfIdle = () => {
          if (reg.waiting && !isGenerating && !isCloningBusy && !isExporting) {
            reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          }
        };
        promoteWaitingIfIdle();
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              if (!isGenerating && !isCloningBusy && !isExporting) {
                nw.postMessage({ type: 'SKIP_WAITING' });
              } else {
                showToast('Pembaruan aplikasi siap — akan aktif otomatis setelah proses selesai.');
              }
            }
          });
        });
      })
      .catch(() => {});
  }

  capabilities = {
    isIOS: false,
    isAndroid: false,
    isMobile: false,
    isSafari: false,
    isStandalonePWA: false,
    isOnline: navigator.onLine !== false,
    lowMemory: false,
    memoryGB: null,
    cores: 2,
    hasWebGPU: false,
    hasShaderF16: false,
    hasWasmSimd: true,
    hasOPFS: false,
    storagePersisted: false,
    canRunOmniVoiceWebGPU: false,
    canRunOmniVoice: true,
    canRunEncoder: true,
    canRunWhisper: false,
  };

  engineManager = new EngineManager(capabilities, {
    onRuntimeChange: (modelId, rtState) => {
      // Update local state badges synchronously WITHOUT spawning model-download-worker during active TTS!
      if (modelStates[modelId]) {
        const st = modelStates[modelId];
        if (rtState === 'loading') {
          st.status = MODEL_STATUS.LOADING;
          st.statusMeta = STATUS_META[MODEL_STATUS.LOADING];
        } else if (rtState === 'active') {
          st.status = MODEL_STATUS.ACTIVE;
          st.statusMeta = STATUS_META[MODEL_STATUS.ACTIVE];
        } else if (st.verified || st.installed) {
          st.status = MODEL_STATUS.READY;
          st.statusMeta = STATUS_META[MODEL_STATUS.READY];
        }
      }
      updateEngineStatusUI();
      updateActiveRamBadge();
    },
  });

  onModelStateChange(() => {
    renderDownloadQueueBanner();
  });

  trimEditor = new TrimEditor({
    canvas: $('trim-canvas'),
    startSlider: $('trim-start'),
    endSlider: $('trim-end'),
    infoEl: $('trim-info'),
    onSelectionChange: updateCloneQualityHint,
  });

  $('pref-auto-unload').checked = !!prefs.autoUnloadRam;
  if ($('pref-notify-complete')) $('pref-notify-complete').checked = !!prefs.notifyComplete;
  $('tts-quality').value = String(prefs.omniQuality || 20);

  streamPlayer = new StreamAudioPlayer({
    sampleRate: 24000,
    loadChunk: readJobChunk,
    onStateChange: (st) => {
      const btn = $('btn-stream-toggle');
      const info = $('stream-play-info');
      if (btn) btn.textContent = st.playing ? '⏸ Jeda Pratinjau' : '▶ Putar Sambil Memproses';
      if (info && st.bufferedChunks > 0) {
        info.textContent = `${st.bufferedChunks} bagian siap (${st.bufferedSec.toFixed(1)} dtk ter-buffer)`;
      }
    },
  });
  $('btn-stream-toggle')?.addEventListener('click', () => {
    if (streamPlayer.playing) streamPlayer.pause();
    else streamPlayer.play();
  });
  setupMediaSession($('audio-el'), () => currentAudio?.title || 'AI Voice Studio');

  $('resume-job-banner')?.addEventListener('click', async (e) => {
    const btn = e.target instanceof Element ? e.target.closest('button') : null;
    if (!btn) return;
    if (btn.id === 'btn-resume-saved-job') {
      handleResumeSavedJob();
    } else if (btn.id === 'btn-discard-saved-job') {
      if (pendingResumableJob) {
        await deleteJobData(pendingResumableJob.id);
        await refreshResumableJobBanner();
        showToast('Sisa render lama dibersihkan.');
      }
    }
  });

  updateNetworkStatusUI();
  window.addEventListener('online', () => {
    updateNetworkStatusUI();
    showToast('Koneksi internet kembali online.');
    refreshAllModelUI();
  });
  window.addEventListener('offline', () => {
    updateNetworkStatusUI();
    showToast('Mode offline aktif — model yang sudah terverifikasi tetap bisa digunakan.');
    refreshAllModelUI();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      restoreDocumentTitle();
      engineManager.notifyPageVisibility(true);
      const q = getDownloadQueueState();
      if (isGenerating || isCloningBusy || q.active.length > 0 || q.queued.length > 0) {
        acquireDownloadWakeLock();
      }
      refreshAllModelUI().catch(() => {});
    } else if (document.visibilityState === 'hidden') {
      engineManager.flushActiveCheckpoint();
    }
  });
  window.addEventListener('pagehide', () => {
    engineManager.flushActiveCheckpoint();
  });

  selectEngine('arbo');
  renderVoiceStudioAndLibrary();
  updateCharCount();

  document.addEventListener('click', (e) => {
    const navBtn = e.target.closest?.('[data-view]');
    if (navBtn) switchView(navBtn.getAttribute('data-view'));
  });

  const wireEngineCard = (cardId, engineId) => {
    const card = $(cardId);
    card.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      selectEngine(engineId);
    });
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        if (e.target.closest('button')) return;
        e.preventDefault();
        selectEngine(engineId);
      }
    });
  };
  wireEngineCard('btn-engine-arbo', 'arbo');
  wireEngineCard('btn-engine-omni', 'omnivoice');

  $('view-tts').addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const dlId = btn.getAttribute('data-tts-dl');
    const cancelId = btn.getAttribute('data-tts-cancel');
    const useId = btn.getAttribute('data-tts-use');
    const useEng = btn.getAttribute('data-tts-eng');
    const unloadId = btn.getAttribute('data-tts-unload');
    const delId = btn.getAttribute('data-tts-del');

    if (dlId) {
      e.stopPropagation();
      triggerIndependentDownload(dlId);
    } else if (cancelId) {
      e.stopPropagation();
      cancelModelDownload(cancelId);
      showToast('Unduhan dibatalkan.');
      refreshAllModelUI();
    } else if (useId) {
      e.stopPropagation();
      if (useEng) selectEngine(useEng);
      await handleLoadModelIntoRam(useId);
    } else if (unloadId) {
      e.stopPropagation();
      handleUnloadModel(unloadId);
    } else if (delId) {
      e.stopPropagation();
      await handleDeleteModel(delId);
    }
  });

  $('tts-voice').addEventListener('change', updateVoiceSelectionDetails);
  $('tts-lang').addEventListener('change', updateVoiceSelectionDetails);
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
      updateVoiceSelectionDetails();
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
    const previewSamples = {
      id: 'Halo, ini adalah contoh suara dari AI Voice Studio.',
      en: 'Hello, this is a voice preview from AI Voice Studio.',
      ms: 'Helo, ini ialah contoh suara daripada AI Voice Studio.',
      ja: 'こんにちは、AIボイススタジオの音声サンプルです。',
      zh: '你好，这是来自 AI Voice Studio 的语音试听。',
      es: 'Hola, esta es una muestra de voz de AI Voice Studio.',
      fr: 'Bonjour, ceci est un aperçu vocal de AI Voice Studio.',
      hi: 'नमस्ते, यह एआई वॉयस स्टूडियो का आवाज नमूना है।',
    };
    const sample = previewSamples[lang] || previewSamples.id;
    handleGenerate({ text: sample, title: 'Coba Suara' });
  });
  $('btn-generate').addEventListener('click', () => handleGenerate());
  const onCancelGen = () => {
    engineManager.cancelSynthesis();
    showToast('Membatalkan proses...');
  };
  $('btn-cancel-gen').addEventListener('click', onCancelGen);
  $('btn-cancel-gen-inline')?.addEventListener('click', onCancelGen);

  $('btn-add-queue').addEventListener('click', async () => {
    const job = buildCurrentJobSpec();
    if (!job.text) return showToast('Masukkan naskah sebelum menambah ke antrean.');
    productionQueue.push(job);
    await saveQueueJob(job).catch(() => {});
    renderQueue();
    showToast(`Ditambahkan ke antrean (#${productionQueue.length})`);
  });
  $('btn-run-queue').addEventListener('click', runProductionQueue);
  $('btn-clear-queue').addEventListener('click', async () => {
    const removed = productionQueue.filter((j) => j.status !== 'running');
    productionQueue = productionQueue.filter((j) => j.status === 'running');
    await clearQueueJobs(productionQueue.map((j) => j.id)).catch(() => {});
    for (const r of removed) {
      await deleteJobData(r.checkpointJobId || r.id).catch(() => {});
    }
    renderQueue();
    await refreshResumableJobBanner();
  });
  const queueListEl = $('queue-list');
  if (queueListEl && !queueListEl.dataset.delegatedBound) {
    queueListEl.dataset.delegatedBound = '1';
    queueListEl.addEventListener('click', async (e) => {
      const btn = e.target instanceof Element ? e.target.closest('button') : null;
      if (!btn || !queueListEl.contains(btn)) return;
      const delId = btn.getAttribute('data-qdel');
      if (delId) {
        const target = productionQueue.find((j) => j.id === delId);
        productionQueue = productionQueue.filter((j) => j.id !== delId);
        await deleteQueueJob(delId).catch(() => {});
        if (target) await deleteJobData(target.checkpointJobId || target.id).catch(() => {});
        renderQueue();
        await refreshResumableJobBanner();
      }
    });
  }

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
  audioEl.addEventListener('ended', () => {
    $('icon-play').classList.remove('hidden');
    $('icon-pause').classList.add('hidden');
    if (!currentAudio) return;
    const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : (currentAudio.duration || 0);
    $('player-time').textContent = `${fmtTime(dur)} / ${fmtTime(dur)}`;
    drawWaveform($('waveform-canvas'), currentAudio.peaks, 1);
  });
  audioEl.addEventListener('timeupdate', () => {
    if (!currentAudio) return;
    const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : (currentAudio.duration || 1);
    const prog = Math.min(1, audioEl.currentTime / dur);
    $('player-time').textContent = `${fmtTime(audioEl.currentTime)} / ${fmtTime(dur)}`;
    drawWaveform($('waveform-canvas'), currentAudio.peaks, prog);
  });
  $('waveform-canvas').addEventListener('click', (e) => {
    if (!currentAudio) return;
    const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : (currentAudio.duration || 0);
    if (!(dur > 0)) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    audioEl.currentTime = ratio * dur;
  });

  $('btn-lock-voice')?.addEventListener('click', async () => {
    const vc = currentAudio?.voiceCapture;
    if (!vc || !vc.tokens || !vc.refText || currentAudio.voiceLocked) return;
    const baseName = (currentAudio.title || 'Suara OmniVoice').split('•')[0].trim() || 'Suara OmniVoice';
    const suggested = `${baseName} (Terkunci)`;
    const chosen = window.prompt('Simpan karakter suara ini ke Suara Saya agar konsisten di semua kalimat:', suggested);
    if (chosen === null) return;
    const name = chosen.trim() || suggested;
    try {
      const profile = await saveVoiceProfile({
        name,
        description: `Suara terkunci dari hasil TTS (${vc.duration.toFixed(1)} dtk • instan tanpa Encoder)`,
        engine: 'omnivoice',
        kind: 'neural-clone',
        refTokens: new Int32Array(vc.tokens),
        refText: vc.refText,
        refRateTokens: vc.rateTokens || vc.tokenCount,
        defaultSpeed: parseFloat($('tts-speed')?.value) || 1.0,
      });
      currentAudio.voiceLocked = true;
      const lockBtn = $('btn-lock-voice');
      if (lockBtn) {
        lockBtn.disabled = true;
        lockBtn.textContent = '✓ Suara Dikunci';
      }
      savedVoices = await listSavedVoices();
      renderVoiceStudioAndLibrary();
      selectEngine('omnivoice', profile.id);
      showToast(`Suara "${profile.name}" dikunci & langsung aktif! Coba ketik kalimat pendek sekarang.`);
    } catch (err) {
      showToast(`Gagal mengunci suara: ${err.message}`);
    }
  });

  $('btn-dl-wav').addEventListener('click', () => {
    if (!currentAudio) return;
    const safeName = currentAudio.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32);
    const isMp3 = currentAudio.wavBlob?.type === 'audio/mpeg';
    triggerDownload(currentAudio.wavBlob, `${safeName || 'ai-voice'}-${Date.now()}.${isMp3 ? 'mp3' : 'wav'}`);
    if (isMp3) showToast('Item riwayat panjang ini tersimpan hemat sebagai MP3.');
  });
  $('btn-dl-mp3').addEventListener('click', async () => {
    if (!currentAudio || isExporting) return;
    if (currentAudio.wavBlob?.type === 'audio/mpeg') {
      const safeName = currentAudio.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32);
      triggerDownload(currentAudio.wavBlob, `${safeName || 'ai-voice'}-${Date.now()}.mp3`);
      showToast('Audio MP3 berhasil diunduh.');
      return;
    }
    isExporting = true;
    $('btn-dl-mp3').disabled = true;
    $('btn-dl-zip').disabled = true;
    setExportProgress(true, 'Mengkodekan MP3 di background worker...', 5);
    try {
      let mp3Blob;
      if (currentAudio.jobId && currentAudio.chunksMeta?.length) {
        mp3Blob = await engineManager.exportMp3FromJob({
          jobId: currentAudio.jobId,
          chunksMeta: currentAudio.chunksMeta,
          sampleRate: currentAudio.sampleRate,
          meta: { title: currentAudio.title, artist: 'AI Voice Studio' },
          onProgress: (pct, det) => setExportProgress(true, det, pct),
        });
      } else {
        mp3Blob = await engineManager.exportMp3FromAudio({
          pcm16: currentAudio.pcm16 || null,
          wavBlob: currentAudio.wavBlob || null,
          sampleRate: currentAudio.sampleRate,
          meta: { title: currentAudio.title, artist: 'AI Voice Studio' },
          onProgress: (pct, det) => setExportProgress(true, det, pct),
        });
      }
      const safeName = currentAudio.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32);
      triggerDownload(mp3Blob, `${safeName || 'ai-voice'}-${Date.now()}.mp3`);
      showToast('Audio MP3 berhasil diunduh.');
    } catch (err) {
      if (err?.code === 'aborted' || err?.name === 'AbortError') {
        showToast('Ekspor MP3 dibatalkan.');
      } else {
        showToast(`Gagal mengekspor MP3: ${err.message}`);
      }
    } finally {
      isExporting = false;
      $('btn-dl-mp3').disabled = false;
      $('btn-dl-zip').disabled = false;
      setExportProgress(false);
    }
  });

  $('btn-cancel-export')?.addEventListener('click', () => {
    if (!isExporting) return;
    engineManager.cancelExport({
      preserveFiles: currentAudio?.tempWavFile ? [currentAudio.tempWavFile] : null,
    });
    showToast('Membatalkan ekspor...');
  });

  $('btn-dl-zip').addEventListener('click', async () => {
    if (!currentAudio?.jobId || !currentAudio?.chunksMeta?.length || isExporting) return;
    const fmt = prefs.exportZipFormat === 'wav' ? 'wav' : 'mp3';
    const splitMode = prefs.exportSplitMode && prefs.exportSplitMode !== 'none' ? prefs.exportSplitMode : '5m';

    // QA-07B: Warn on low-memory devices before exporting very large uncompressed WAV ZIP archives
    if (fmt === 'wav') {
      const estWavBytes = (currentAudio.chunksMeta || []).reduce((s, c) => s + (c.samples || 0) * 2 + 44, 0);
      if (capabilities?.lowMemory && estWavBytes > 60 * 1024 * 1024) {
        const proceed = window.confirm(
          `Ukuran total arsip ZIP WAV diperkirakan sekitar ${formatBytes(estWavBytes)}.
` +
          `Di perangkat RAM terbatas / iPhone Safari, format ZIP MP3 jauh lebih ringan dan cepat.

` +
          `Tetap lanjutkan ekspor ZIP WAV dengan mode streaming hemat RAM?`
        );
        if (!proceed) return;
      }
    }

    isExporting = true;
    $('btn-dl-zip').disabled = true;
    $('btn-dl-mp3').disabled = true;
    setExportProgress(true, `Mengemas bagian ${fmt.toUpperCase()} ke arsip ZIP...`, 5);
    let tempExportFile = null;
    try {
      const safeName = currentAudio.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 28) || 'ai-voice';
      const zipRes = await engineManager.exportSplitZipFromJob({
        jobId: currentAudio.jobId,
        chunksMeta: currentAudio.chunksMeta,
        sampleRate: currentAudio.sampleRate,
        format: fmt,
        partMinutes: splitMode === '3m' ? 3 : splitMode === '10m' ? 10 : 5,
        splitMode,
        baseName: safeName,
        meta: { title: currentAudio.title, artist: 'AI Voice Studio' },
        onProgress: (pct, det) => setExportProgress(true, det, pct),
      });
      tempExportFile = zipRes.tempExportFile || null;
      triggerDownload(zipRes.blob, `${safeName}-parts-${Date.now()}.zip`, { revokeAfterMs: 30000 });
      if (tempExportFile) {
        const toClean = tempExportFile;
        // 60 s window ensures iPhone Safari users confirming the native download sheet never lose the temp OPFS file
        setTimeout(() => {
          engineManager.cleanupExportTemp(toClean).catch(() => {});
        }, 60000);
      }
      showToast(`Arsip ZIP (${zipRes.partCount || 1} bagian ${fmt.toUpperCase()}) selesai diunduh!`);
    } catch (err) {
      if (tempExportFile) {
        engineManager.cleanupExportTemp(tempExportFile).catch(() => {});
      }
      if (err?.code === 'aborted' || err?.name === 'AbortError') {
        showToast('Ekspor ZIP dibatalkan.');
      } else {
        showToast(`Gagal mengekspor ZIP: ${err.message}`);
      }
    } finally {
      isExporting = false;
      $('btn-dl-zip').disabled = false;
      $('btn-dl-mp3').disabled = false;
      setExportProgress(false);
    }
  });

  const historyListEl = $('history-list');
  if (historyListEl && !historyListEl.dataset.delegatedBound) {
    historyListEl.dataset.delegatedBound = '1';
    historyListEl.addEventListener('click', async (e) => {
      const btn = e.target instanceof Element ? e.target.closest('button') : null;
      if (!btn || !historyListEl.contains(btn)) return;
      const playId = btn.getAttribute('data-hplay');
      const downId = btn.getAttribute('data-hdown');
      const renameId = btn.getAttribute('data-hrename');
      const delId = btn.getAttribute('data-hdel');
      if (playId) {
        const item = audioHistory.find((x) => x.id === playId);
        if (item) {
          const payload = await getAudioHistoryPayload(item.id);
          if (!payload) {
            showToast('Data audio tidak ditemukan di penyimpanan lokal.');
            return;
          }
          loadAudioIntoPlayer({
            ...item,
            wavBlob: payload.wavBlob || null,
            pcm16: payload.pcm16 || null,
            sampleRate: payload.sampleRate || item.sampleRate || 24000,
            autoPlay: true,
          });
        }
      } else if (downId) {
        const item = audioHistory.find((x) => x.id === downId);
        if (!item) return;
        const payload = await getAudioHistoryPayload(item.id);
        if (!payload) {
          showToast('Data audio tidak ditemukan di penyimpanan lokal.');
          return;
        }
        let blob = payload.wavBlob || null;
        if (!blob && payload.pcm16) {
          const f32 = new Float32Array(payload.pcm16.length);
          for (let i = 0; i < payload.pcm16.length; i++) f32[i] = payload.pcm16[i] / 32768;
          blob = encodeWav(f32, payload.sampleRate || item.sampleRate || 24000);
        }
        if (!blob) {
          showToast('File audio tidak dapat diunduh.');
          return;
        }
        const safeName = (item.title || 'ai-voice').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32) || 'ai-voice';
        const isMp3 = blob.type === 'audio/mpeg';
        triggerDownload(blob, `${safeName}.${isMp3 ? 'mp3' : 'wav'}`);
        showToast(`Audio ${isMp3 ? 'MP3' : 'WAV'} berhasil diunduh.`);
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
  }
  $('btn-clear-history').addEventListener('click', async () => {
    if (!window.confirm('Hapus seluruh riwayat audio tersimpan?')) return;
    await clearAudioHistory();
    await refreshHistoryFromDb();
    showToast('Riwayat audio dibersihkan.');
  });

  voicesUI = createVoicesController({
    getSavedVoices: () => savedVoices,
    refreshSavedVoices,
    selectEngine,
    switchView,
    handleGenerate,
    triggerDownload,
    escapeHtml,
    showToast,
  });
  voicesUI.wire();

  $('btn-clone-mode-neural').addEventListener('click', () => setCloneMode('neural'));
  $('btn-clone-mode-acoustic').addEventListener('click', () => setCloneMode('acoustic'));

  $('clone-readiness-body').addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const dlId = btn.getAttribute('data-clone-dl');
    const cancelId = btn.getAttribute('data-clone-cancel');
    const verifyId = btn.getAttribute('data-clone-verify');
    const delId = btn.getAttribute('data-clone-del');

    if (dlId) triggerIndependentDownload(dlId);
    else if (cancelId) {
      cancelModelDownload(cancelId);
      showToast('Unduhan dibatalkan.');
      refreshAllModelUI();
    } else if (verifyId) await handleVerifyModel(verifyId);
    else if (delId) await handleDeleteModel(delId);
  });

  const dropzone = $('clone-dropzone');
  const fileInput = $('clone-file');
  dropzone.addEventListener('click', (e) => {
    if (e.target !== fileInput) fileInput.click();
  });
  dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer.files?.[0]) handleCloneAudioLoaded(e.dataTransfer.files[0], e.dataTransfer.files[0].name);
  });
  fileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    // BUG-06: Reset value so re-selecting the same file still fires 'change'
    e.target.value = '';
    if (file) handleCloneAudioLoaded(file, file.name);
  });

  const resetRecUI = () => {
    clearTimeout(recMaxTimer);
    recMaxTimer = null;
    $('btn-rec-start').classList.remove('hidden');
    $('btn-rec-stop').classList.add('hidden');
    $('rec-status').classList.add('hidden');
  };

  $('btn-rec-start').addEventListener('click', async () => {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') return;
    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recordedChunks = [];

      // v3.6.4: Pick browser-supported MIME cleanly (avoids mislabeling Safari iOS audio/mp4 as audio/webm)
      let chosenMime = '';
      if (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function') {
        const candidates = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
        chosenMime = candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
      }
      const rec = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
      mediaRecorder = rec;

      const stopTracks = () => {
        try { stream?.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
      };
      rec.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) recordedChunks.push(ev.data); };
      rec.onerror = (ev) => {
        if (mediaRecorder === rec) mediaRecorder = null;
        stopTracks();
        resetRecUI();
        showErrorBox('clone-error-box', `Perekaman mikrofon terhenti: ${ev?.error?.message || 'Error perekam'}`);
      };
      rec.onstop = () => {
        if (mediaRecorder === rec) mediaRecorder = null;
        stopTracks();
        resetRecUI();
        if (recordedChunks.length > 0) {
          const blobMime = rec.mimeType || recordedChunks[0]?.type || chosenMime || '';
          const blob = blobMime ? new Blob(recordedChunks, { type: blobMime }) : new Blob(recordedChunks);
          handleCloneAudioLoaded(blob, 'Rekaman Mikrofon');
        } else {
          showToast('Rekaman terlalu singkat. Coba rekam minimal 2 detik.');
        }
      };
      rec.start();
      $('btn-rec-start').classList.add('hidden');
      $('btn-rec-stop').classList.remove('hidden');
      $('rec-status').classList.remove('hidden');
      // BUG-07: Auto-stop after 60 s so recordings never grow unbounded in RAM
      recMaxTimer = setTimeout(() => {
        if (rec.state !== 'inactive') {
          rec.stop();
          showToast('Perekaman otomatis berhenti di batas maksimal 60 detik.');
        }
      }, MAX_MIC_REC_MS);
    } catch (err) {
      // BUG-07: Always release microphone tracks if MediaRecorder setup/start throws!
      mediaRecorder = null;
      try { stream?.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
      resetRecUI();
      showErrorBox('clone-error-box', `Mikrofon tidak dapat diakses: ${err.message}`);
    }
  });
  $('btn-rec-stop').addEventListener('click', () => {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
    else resetRecUI();
  });

  $('btn-trim-play').addEventListener('click', () => trimEditor?.playSelection());
  $('btn-whisper-asr').addEventListener('click', handleWhisperTranscribe);
  $('btn-create-clone').addEventListener('click', handleCreateCloneProfile);
  $('btn-cancel-clone').addEventListener('click', () => {
    // BUG-01: Properly rejects pending encoder/ASR Promise so UI buttons unlock cleanly!
    engineManager.cancelCloning();
  });

  $('btn-refresh-storage').addEventListener('click', refreshAllModelUI);
  $('btn-diagnose-storage').addEventListener('click', handleRunStorageDiagnostics);
  perfModal = createPerfModalController({
    getPrefs: () => prefs,
    setPrefs: (next) => { prefs = next; },
    getCapabilities: () => capabilities,
    getCurrentAudio: () => currentAudio,
    getEngineManager: () => engineManager,
    isGenerating: () => isGenerating,
    onEngineUiSync: () => {
      updateEngineStatusUI();
      updateActiveRamBadge();
    },
    showToast,
  });
  perfModal.wire();
  $('btn-unload-ram').addEventListener('click', () => handleUnloadModel('all'));

  const modelListEl = $('model-manager-list');
  if (modelListEl && !modelListEl.dataset.delegatedBound) {
    modelListEl.dataset.delegatedBound = '1';
    modelListEl.addEventListener('click', async (e) => {
      const btn = e.target instanceof Element ? e.target.closest('button') : null;
      if (!btn || !modelListEl.contains(btn)) return;
      const dlId = btn.getAttribute('data-dl-model');
      const updateId = btn.getAttribute('data-update-model');
      const cancelId = btn.getAttribute('data-cancel-model');
      const verifyId = btn.getAttribute('data-verify-model');
      const loadId = btn.getAttribute('data-load-model');
      const unloadId = btn.getAttribute('data-unload-model');
      const delId = btn.getAttribute('data-del-model');

      if (dlId) triggerIndependentDownload(dlId);
      else if (updateId) await handleUpdateModel(updateId);
      else if (cancelId) {
        const wasUpd = isModelUpdating(cancelId);
        cancelModelDownload(cancelId);
        showToast(wasUpd ? 'Update dibatalkan.' : 'Unduhan dibatalkan.');
        refreshAllModelUI();
      } else if (verifyId) await handleVerifyModel(verifyId);
      else if (loadId) await handleLoadModelIntoRam(loadId);
      else if (unloadId) handleUnloadModel(unloadId);
      else if (delId) await handleDeleteModel(delId);
    });
  }

  try {
    const [caps, voices, hist, savedQueue] = await Promise.all([
      detectDeviceCapabilities(),
      listSavedVoices(),
      listAudioHistory(),
      listQueueJobs(),
    ]);
    capabilities = caps;
    engineManager.capabilities = caps;
    savedVoices = voices;
    audioHistory = hist;
    productionQueue = savedQueue || [];

    await migrateLegacyStorage(capabilities);

    const dot = $('sidebar-dot');
    const statusText = $('sidebar-status-text');
    if (capabilities.canRunOmniVoiceWebGPU) {
      dot.classList.add('ready');
      statusText.textContent = 'WebGPU f16 & WASM Siap';
      $('mobile-engine-badge').textContent = 'WebGPU + WASM v3.8.0';
    } else {
      dot.classList.add('warn');
      statusText.textContent = 'WASM SIMD Aktif (No WebGPU f16)';
      $('mobile-engine-badge').textContent = 'WASM SIMD v3.8.0';
    }

    perfModal?.syncUI();
    cleanupOrphanedStagedUpdates().catch(() => {});
    engineManager.cleanupExportTemp(null).catch(() => {});
    await refreshAllModelUI();
    await refreshResumableJobBanner();
    pruneStaleJobStores(productionQueue.map((q) => q.checkpointJobId || q.id)).catch(() => {});
    selectEngine(activeEngine);
    renderQueue();
    renderVoiceStudioAndLibrary();
    renderHistory();
  } catch (err) {
    console.warn('[init] async warning:', err);
  }
}

function updateCharCount() {
  const txt = ($('tts-text').value || '').trim();
  const chars = ($('tts-text').value || '').length;
  const words = txt ? txt.split(/\s+/).length : 0;
  $('tts-char-count').textContent = `${words} kata • ${chars} karakter`;
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
