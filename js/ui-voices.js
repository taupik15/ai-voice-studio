/**
 * Voice Studio, Profile Editor & Backup/Restore Controller (v3.5 — P3 & P4)
 */

import { ARBO_VOICES, OMNIVOICE_VOICES } from './engine-manager.js';
import {
  saveVoiceProfile,
  deleteVoiceProfile,
  serializeVoiceProfilesForBackup,
  parseImportedVoiceProfiles,
} from './storage-db.js';

const $ = (id) => document.getElementById(id);

export function createVoicesController({
  getSavedVoices,
  refreshSavedVoices,
  selectEngine,
  switchView,
  handleGenerate,
  triggerDownload,
  escapeHtml,
  showToast,
}) {
  let voiceFilter = 'all';
  let editingProfileId = null;

  function resetStudioForm() {
    editingProfileId = null;
    if ($('vs-name')) $('vs-name').value = '';
    if ($('vs-desc')) $('vs-desc').value = '';
    if ($('vs-engine')) {
      $('vs-engine').disabled = false;
      $('vs-engine').value = 'omnivoice';
    }
    if ($('vs-speed')) $('vs-speed').value = '1.0';
    if ($('vs-speed-val')) $('vs-speed-val').textContent = '1.00x';
    if ($('vs-arbo-pitch')) $('vs-arbo-pitch').value = '0';
    if ($('vs-arbo-pitch-val')) $('vs-arbo-pitch-val').textContent = '0.0 st';
    if ($('vs-arbo-tone')) $('vs-arbo-tone').value = 'neutral';
    if ($('vs-ref-text')) $('vs-ref-text').value = '';
    $('vs-omni-opts')?.classList.remove('hidden');
    $('vs-arbo-opts')?.classList.add('hidden');
    $('vs-ref-text-wrap')?.classList.add('hidden');
    if ($('btn-save-studio-voice')) $('btn-save-studio-voice').textContent = 'Simpan Profil';
    $('btn-cancel-edit-voice')?.classList.add('hidden');
  }

  function startEditProfile(profile) {
    if (!profile) return;
    editingProfileId = profile.id;
    $('studio-form-wrap')?.classList.remove('hidden');
    if ($('vs-name')) $('vs-name').value = profile.name || '';
    if ($('vs-desc')) $('vs-desc').value = profile.description || '';
    const spd = Number(profile.defaultSpeed || 1.0);
    if ($('vs-speed')) $('vs-speed').value = String(spd);
    if ($('vs-speed-val')) $('vs-speed-val').textContent = `${spd.toFixed(2)}x`;

    if ($('vs-engine')) {
      $('vs-engine').value = profile.engine === 'arbo' ? 'arbo' : 'omnivoice';
      $('vs-engine').disabled = profile.kind === 'neural-clone';
    }

    if (profile.kind === 'neural-clone') {
      $('vs-omni-opts')?.classList.add('hidden');
      $('vs-arbo-opts')?.classList.add('hidden');
      $('vs-ref-text-wrap')?.classList.remove('hidden');
      if ($('vs-ref-text')) $('vs-ref-text').value = profile.refText || '';
    } else if (profile.engine === 'omnivoice') {
      $('vs-omni-opts')?.classList.remove('hidden');
      $('vs-arbo-opts')?.classList.add('hidden');
      $('vs-ref-text-wrap')?.classList.add('hidden');
      const ins = (profile.instruct || 'female, moderate pitch').toLowerCase();
      if ($('vs-gender')) $('vs-gender').value = ins.includes('male') && !ins.includes('female') ? 'male' : 'female';
      if ($('vs-pitch')) {
        $('vs-pitch').value = ins.includes('low pitch')
          ? 'low pitch'
          : ins.includes('high pitch')
          ? 'high pitch'
          : 'moderate pitch';
      }
    } else {
      $('vs-omni-opts')?.classList.add('hidden');
      $('vs-arbo-opts')?.classList.remove('hidden');
      $('vs-ref-text-wrap')?.classList.add('hidden');
      const pitch = Number(profile.dsp?.pitch_shift_semitones || 0);
      if ($('vs-arbo-pitch')) $('vs-arbo-pitch').value = String(pitch);
      if ($('vs-arbo-pitch-val')) $('vs-arbo-pitch-val').textContent = `${pitch > 0 ? '+' : ''}${pitch.toFixed(1)} st`;
      if ($('vs-arbo-tone')) {
        $('vs-arbo-tone').value = profile.dsp?.lowpass_warmth_hz
          ? 'warm'
          : profile.dsp?.presence_boost_hz
          ? 'bright'
          : 'neutral';
      }
    }

    if ($('btn-save-studio-voice')) $('btn-save-studio-voice').textContent = 'Simpan Perubahan';
    $('btn-cancel-edit-voice')?.classList.remove('hidden');
    $('studio-form-wrap')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function render() {
    const savedVoices = getSavedVoices();
    if ($('saved-voices-count')) $('saved-voices-count').textContent = String(savedVoices.length);
    const savedGrid = $('saved-voices-grid');
    if (savedGrid) {
      if (savedVoices.length === 0) {
        savedGrid.innerHTML = `
          <div class="empty-state">
            <div class="empty-state-title">Belum ada profil suara pribadi</div>
            <div>Buat profil baru di atas, melalui tab Cloning, atau impor dari file JSON.</div>
          </div>`;
      } else {
        savedGrid.innerHTML = '';
        for (const pv of savedVoices) {
          const tag = pv.kind === 'neural-clone' ? 'Neural Clone' : pv.kind === 'acoustic-clone' ? 'Acoustic Fast' : 'Profil Studio';
          const engLabel = pv.engine === 'omnivoice' ? 'OmniVoice Pro' : 'ArboTTS Fast';
          const safeId = escapeHtml(pv.id);
          const card = document.createElement('div');
          card.className = 'voice-card';
          card.innerHTML = `
            <div class="voice-card-top">
              <div style="min-width:0;">
                <div class="voice-name">★ ${escapeHtml(pv.name)}</div>
                <div class="voice-meta">${escapeHtml(engLabel)} • Kecepatan ${Number(pv.defaultSpeed || 1).toFixed(2)}x</div>
              </div>
              <span class="badge ${pv.kind === 'neural-clone' ? 'accent' : 'green'}">${escapeHtml(tag)}</span>
            </div>
            <p class="voice-desc">${escapeHtml(pv.description || pv.refText || pv.instruct || 'Profil suara tersimpan lokal.')}</p>
            <div class="btn-row" style="margin-top:auto;">
              <button type="button" class="btn btn-primary btn-sm" data-svuse="${safeId}">Pakai</button>
              <button type="button" class="btn btn-secondary btn-sm" data-svpreview="${safeId}">Coba</button>
              <button type="button" class="btn btn-secondary btn-sm" data-svedit="${safeId}">Ubah</button>
              <button type="button" class="btn btn-danger btn-sm" data-svdel="${safeId}">Hapus</button>
            </div>
          `;
          savedGrid.appendChild(card);
        }
      }
    }

    const grid = $('voice-library-grid');
    if (!grid) return;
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
      const safeId = escapeHtml(v.id);
      const safeEng = escapeHtml(v.engine);
      card.innerHTML = `
        <div class="voice-card-top">
          <div style="min-width:0;">
            <div class="voice-name">${escapeHtml(v.name)}</div>
            <div class="voice-meta">${escapeHtml(v.engineLabel)}</div>
          </div>
          <span class="badge no-dot ${v.gender === 'male' ? 'accent' : 'green'}">${escapeHtml(genderBadge)}</span>
        </div>
        <p class="voice-desc">${escapeHtml(v.desc)}</p>
        <div class="btn-row" style="margin-top:auto;">
          <button type="button" class="btn btn-primary btn-sm" data-vuse="${safeId}" data-vengine="${safeEng}">Pakai</button>
          <button type="button" class="btn btn-secondary btn-sm" data-vpreview="${safeId}" data-vengine="${safeEng}">Coba</button>
        </div>
      `;
      grid.appendChild(card);
    }
  }

  function wire() {
    $('btn-toggle-studio-form')?.addEventListener('click', () => {
      const wrap = $('studio-form-wrap');
      if (!wrap) return;
      const opening = wrap.classList.contains('hidden');
      if (opening && editingProfileId) resetStudioForm();
      wrap.classList.toggle('hidden');
    });

    $('btn-cancel-edit-voice')?.addEventListener('click', () => {
      resetStudioForm();
      $('studio-form-wrap')?.classList.add('hidden');
    });

    $('vs-engine')?.addEventListener('change', (e) => {
      const isOmni = e.target.value === 'omnivoice';
      $('vs-omni-opts')?.classList.toggle('hidden', !isOmni);
      $('vs-arbo-opts')?.classList.toggle('hidden', isOmni);
    });
    $('vs-speed')?.addEventListener('input', (e) => {
      if ($('vs-speed-val')) $('vs-speed-val').textContent = `${parseFloat(e.target.value).toFixed(2)}x`;
    });
    $('vs-arbo-pitch')?.addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      if ($('vs-arbo-pitch-val')) $('vs-arbo-pitch-val').textContent = `${v > 0 ? '+' : ''}${v.toFixed(1)} st`;
    });

    $('btn-save-studio-voice')?.addEventListener('click', async () => {
      const name = ($('vs-name')?.value || '').trim();
      if (!name) return showToast('Masukkan nama profil suara.');
      const engine = $('vs-engine')?.value || 'omnivoice';
      const description = ($('vs-desc')?.value || '').trim();
      const defaultSpeed = parseFloat($('vs-speed')?.value) || 1.0;

      const existing = editingProfileId ? getSavedVoices().find((v) => v.id === editingProfileId) : null;

      if (existing && existing.kind === 'neural-clone') {
        const nextRefText = ($('vs-ref-text')?.value || '').trim();
        if (!nextRefText) return showToast('Transkrip referensi Neural Clone tidak boleh kosong.');
        await saveVoiceProfile({
          ...existing,
          name,
          description,
          defaultSpeed,
          refText: nextRefText,
        });
        resetStudioForm();
        $('studio-form-wrap')?.classList.add('hidden');
        await refreshSavedVoices();
        showToast(`Profil "${name}" berhasil diperbarui!`);
        return;
      }

      let extra = {};
      if (engine === 'omnivoice') {
        extra = { instruct: `${$('vs-gender')?.value || 'female'}, ${$('vs-pitch')?.value || 'moderate pitch'}` };
      } else {
        const pitch = parseFloat($('vs-arbo-pitch')?.value) || 0;
        const tone = $('vs-arbo-tone')?.value || 'neutral';
        const dsp = { ...(existing?.dsp || {}) };
        if (pitch !== 0) dsp.pitch_shift_semitones = pitch;
        else delete dsp.pitch_shift_semitones;
        delete dsp.lowpass_warmth_hz;
        delete dsp.presence_boost_hz;
        delete dsp.presence_gain;
        if (tone === 'warm') dsp.lowpass_warmth_hz = 5500;
        if (tone === 'bright') {
          dsp.presence_boost_hz = 3800;
          dsp.presence_gain = 0.3;
        }
        extra = { baseSpeaker: existing?.baseSpeaker || 'arbo', dsp };
      }

      await saveVoiceProfile({
        ...(existing || {}),
        name,
        description,
        engine,
        kind: existing?.kind || 'studio',
        defaultSpeed,
        ...extra,
      });

      const wasEdit = !!existing;
      resetStudioForm();
      $('studio-form-wrap')?.classList.add('hidden');
      await refreshSavedVoices();
      showToast(wasEdit ? `Profil "${name}" berhasil diperbarui!` : `Profil "${name}" berhasil disimpan!`);
    });

    $('btn-export-voices')?.addEventListener('click', () => {
      const list = getSavedVoices();
      if (!list || list.length === 0) {
        return showToast('Belum ada profil suara untuk dicadangkan.');
      }
      const json = serializeVoiceProfilesForBackup(list);
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      triggerDownload(blob, `ai-voice-studio-profiles-${new Date().toISOString().slice(0, 10)}.json`);
      showToast(`Cadangan ${list.length} profil suara berhasil diunduh.`);
    });

    const importInput = $('input-import-voices');
    $('btn-import-voices')?.addEventListener('click', () => {
      importInput?.click();
    });
    importInput?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        if (file.size > 8 * 1024 * 1024) {
          throw new Error('Ukuran file backup melebihi batas 8 MB.');
        }
        const text = await file.text();
        const imported = parseImportedVoiceProfiles(text);
        for (const p of imported) {
          await saveVoiceProfile(p);
        }
        await refreshSavedVoices();
        showToast(`${imported.length} profil suara berhasil diimpor!`);
      } catch (err) {
        showToast(`Impor gagal: ${err.message}`);
      }
    });

    $('saved-voices-grid')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const useId = btn.getAttribute('data-svuse');
      const prevId = btn.getAttribute('data-svpreview');
      const editId = btn.getAttribute('data-svedit');
      const delId = btn.getAttribute('data-svdel');
      const savedVoices = getSavedVoices();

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
          text: 'Halo, ini adalah contoh profil suara pribadi di AI Voice Studio.',
          engine: p.engine,
          savedProfile: p,
          title: `Coba Suara • ${p.name}`,
        });
      } else if (editId) {
        const p = savedVoices.find((v) => v.id === editId);
        if (p) startEditProfile(p);
      } else if (delId) {
        if (!window.confirm('Hapus profil suara ini secara permanen?')) return;
        if (editingProfileId === delId) resetStudioForm();
        await deleteVoiceProfile(delId);
        await refreshSavedVoices();
        showToast('Profil suara dihapus.');
      }
    });

    document.querySelectorAll('[data-vfilter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        voiceFilter = btn.getAttribute('data-vfilter');
        document.querySelectorAll('[data-vfilter]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        render();
      });
    });

    $('voice-library-grid')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const useId = btn.getAttribute('data-vuse');
      const prevId = btn.getAttribute('data-vpreview');
      const eng = btn.getAttribute('data-vengine');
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
          title: 'Coba Suara',
        });
      }
    });
  }

  return { render, wire, resetStudioForm };
}
