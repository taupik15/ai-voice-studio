/**
 * Pengaturan Lanjutan & Performa Modal Controller (v3.5 — Modular UI)
 */

import { savePrefs, resetPerfPrefs } from './storage-db.js';

const $ = (id) => document.getElementById(id);

export function createPerfModalController({
  getPrefs,
  setPrefs,
  getCapabilities,
  getCurrentAudio,
  getEngineManager,
  isGenerating,
  onEngineUiSync,
  showToast,
}) {
  function updateZipExportButtonUI() {
    const zipBtn = $('btn-dl-zip');
    if (!zipBtn) return;
    const currentAudio = getCurrentAudio();
    const prefs = getPrefs();
    const hasChunks = !!(currentAudio?.jobId && currentAudio?.chunksMeta?.length);
    const splitPref = prefs.exportSplitMode || 'none';
    const showZip = hasChunks && (splitPref !== 'none' || currentAudio.chunksMeta.length >= 4);
    zipBtn.classList.toggle('hidden', !showZip);
    if (showZip) {
      const fmt = (prefs.exportZipFormat || 'mp3').toUpperCase();
      const modeLabel =
        splitPref === '3m' ? 'Per 3 mnt' :
        splitPref === '10m' ? 'Per 10 mnt' :
        splitPref === 'paragraph' ? 'Per Paragraf' :
        'Per 5 mnt';
      zipBtn.textContent = `Ekspor ZIP (${modeLabel} · ${fmt})`;
    }
  }

  function syncUI() {
    const capabilities = getCapabilities();
    const prefs = getPrefs();
    const isLowMem = !!capabilities?.lowMemory;
    const hasWebGpu = !!capabilities?.canRunOmniVoiceWebGPU;
    const cores = capabilities?.cores || navigator.hardwareConcurrency || 4;

    const gpuChk = $('pref-use-webgpu');
    const gpuNote = $('perf-webgpu-note');
    if (gpuChk) {
      // F-02 (Opsi A): WebGPU f16 devices use the dedicated webgpu-f16 package (~1.2 GB) exclusively;
      // non-f16 Desktop uses ONNX Runtime (~2.4 GB), and lightweight CPU fallback is ArboTTS Fast.
      gpuChk.checked = hasWebGpu;
      gpuChk.disabled = true;
      if (gpuNote) {
        if (hasWebGpu) {
          gpuNote.textContent = isLowMem
            ? 'WebGPU f16 aktif otomatis di iPhone/HP (~1,2 GB). Atur Mode Pacing GPU di bawah untuk stabilitas, atau gunakan ArboTTS Fast untuk mode CPU ringan.'
            : 'WebGPU f16 aktif otomatis sesuai paket model yang terpasang (~1,2 GB). Untuk inferensi CPU ringan tanpa GPU, gunakan ArboTTS Fast.';
        } else {
          gpuNote.textContent = isLowMem
            ? 'Browser perangkat ini belum mendukung WebGPU shader-f16. OmniVoice tidak tersedia di HP ini; gunakan ArboTTS Fast (CPU WASM).'
            : 'WebGPU f16 tidak terdeteksi di Desktop ini; OmniVoice otomatis memakai paket ONNX Runtime (WASM/WebGPU).';
        }
      }
    }

    if ($('pref-gpu-pacing')) $('pref-gpu-pacing').value = prefs.gpuPacing || 'auto';
    if ($('pref-isolated-decoder')) $('pref-isolated-decoder').value = prefs.isolatedDecoder || 'auto';
    if ($('pref-chunk-budget')) $('pref-chunk-budget').value = prefs.chunkBudgetMode || 'balanced';
    if ($('pref-wave-size')) $('pref-wave-size').value = String(prefs.waveSize || 18);
    if ($('pref-arbo-workers')) $('pref-arbo-workers').value = String(prefs.arboWorkers ?? 0);
    if ($('pref-export-split')) $('pref-export-split').value = prefs.exportSplitMode || 'none';
    if ($('pref-export-zip-format')) $('pref-export-zip-format').value = prefs.exportZipFormat || 'mp3';

    const cpuNote = $('perf-cpu-note');
    if (cpuNote) {
      cpuNote.textContent = `Pilihan 1–4 worker paralel tersedia. Browser melaporkan ${cores} logical processor; hasil kecepatan dan suhu bergantung perangkat.`;
    }

    if ($('pref-auto-unload')) $('pref-auto-unload').checked = !!prefs.autoUnloadRam;
    if ($('modal-pref-auto-unload')) $('modal-pref-auto-unload').checked = !!prefs.autoUnloadRam;
    if ($('pref-notify-complete')) $('pref-notify-complete').checked = !!prefs.notifyComplete;
    if ($('modal-pref-notify-complete')) $('modal-pref-notify-complete').checked = !!prefs.notifyComplete;
    updateZipExportButtonUI();
  }

  function open() {
    syncUI();
    const modal = $('perf-modal');
    if (!modal) return;
    modal.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }

  function close() {
    const modal = $('perf-modal');
    if (!modal) return;
    modal.classList.add('hidden');
    document.body.style.overflow = '';
  }

  async function resetGpuWorkerNotice(msg) {
    const em = getEngineManager();
    if (em && !isGenerating()) {
      await em.releaseOmniWorkerCleanly(0).catch(() => {});
      onEngineUiSync?.();
    }
    showToast(msg);
  }

  function wire() {
    const setAutoUnload = (on) => {
      setPrefs(savePrefs({ autoUnloadRam: !!on }));
      if ($('pref-auto-unload')) $('pref-auto-unload').checked = !!on;
      if ($('modal-pref-auto-unload')) $('modal-pref-auto-unload').checked = !!on;
      showToast(on ? 'Auto-unload RAM aktif.' : 'Auto-unload RAM dimatikan.');
    };

    const setNotifyComplete = async (on) => {
      setPrefs(savePrefs({ notifyComplete: !!on }));
      if ($('pref-notify-complete')) $('pref-notify-complete').checked = !!on;
      if ($('modal-pref-notify-complete')) $('modal-pref-notify-complete').checked = !!on;
      if (on && typeof Notification !== 'undefined' && Notification.permission === 'default') {
        try { await Notification.requestPermission(); } catch { /* ignore */ }
      }
      showToast(on ? 'Notifikasi & bunyi selesai aktif.' : 'Notifikasi selesai dimatikan.');
    };

    $('pref-auto-unload')?.addEventListener('change', (e) => setAutoUnload(e.target.checked));
    $('modal-pref-auto-unload')?.addEventListener('change', (e) => setAutoUnload(e.target.checked));
    $('pref-notify-complete')?.addEventListener('change', (e) => setNotifyComplete(e.target.checked));
    $('modal-pref-notify-complete')?.addEventListener('change', (e) => setNotifyComplete(e.target.checked));

    document.querySelectorAll('[data-open-perf]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        open();
      });
    });
    $('btn-close-perf-modal')?.addEventListener('click', close);
    $('btn-done-perf-modal')?.addEventListener('click', close);
    $('perf-modal')?.addEventListener('click', (e) => {
      if (e.target === $('perf-modal')) close();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('perf-modal')?.classList.contains('hidden')) {
        close();
      }
    });

    $('pref-use-webgpu')?.addEventListener('change', async (e) => {
      setPrefs(savePrefs({ useWebGpu: e.target.checked }));
      await resetGpuWorkerNotice(
        e.target.checked
          ? 'WebGPU diaktifkan. Model akan dimuat ulang di GPU saat proses berikutnya.'
          : 'WebGPU dimatikan (fallback CPU Desktop). Model akan dimuat ulang saat proses berikutnya.'
      );
    });
    $('pref-gpu-pacing')?.addEventListener('change', (e) => {
      setPrefs(savePrefs({ gpuPacing: e.target.value }));
      showToast(`Mode Pacing GPU diatur ke: ${e.target.options[e.target.selectedIndex].text.split('—')[0].trim()}`);
    });
    $('pref-isolated-decoder')?.addEventListener('change', async (e) => {
      setPrefs(savePrefs({ isolatedDecoder: e.target.value }));
      await resetGpuWorkerNotice('Mode isolasi AudioDecoder diperbarui; berlaku pada proses berikutnya.');
    });
    $('pref-chunk-budget')?.addEventListener('change', (e) => {
      setPrefs(savePrefs({ chunkBudgetMode: e.target.value }));
      showToast('Ukuran segmen / Plan GPU diperbarui.');
    });
    $('pref-wave-size')?.addEventListener('change', (e) => {
      const waveSize = parseInt(e.target.value, 10) || 18;
      setPrefs(savePrefs({ waveSize }));
      showToast(`Batas gelombang reset GPU diatur ke ${waveSize} bagian.`);
    });
    $('pref-arbo-workers')?.addEventListener('change', (e) => {
      const val = parseInt(e.target.value, 10) || 0;
      setPrefs(savePrefs({ arboWorkers: val }));
      showToast(val === 0 ? 'Worker ArboTTS diatur ke Otomatis.' : `Worker paralel ArboTTS diatur ke ${val} worker.`);
    });
    $('pref-export-split')?.addEventListener('change', (e) => {
      setPrefs(savePrefs({ exportSplitMode: e.target.value }));
      updateZipExportButtonUI();
      showToast('Pengaturan bagi hasil ekspor diperbarui.');
    });
    $('pref-export-zip-format')?.addEventListener('change', (e) => {
      setPrefs(savePrefs({ exportZipFormat: e.target.value }));
      updateZipExportButtonUI();
      showToast(`Format arsip ZIP diatur ke ${e.target.value.toUpperCase()}.`);
    });
    $('btn-reset-perf-prefs')?.addEventListener('click', async () => {
      setPrefs(resetPerfPrefs());
      syncUI();
      await resetGpuWorkerNotice('Pengaturan performa dikembalikan ke bawaan.');
    });
  }

  return { syncUI, open, close, wire, updateZipExportButtonUI };
}
