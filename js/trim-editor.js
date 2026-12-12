/**
 * Interactive Audio Trim Editor & Resampler (Phase 6 — Voice Cloning)
 * - Decodes uploaded or microphone recordings
 * - Uses AudioContext.decodeAudioData first, then a native media-element fallback
 * - Renders waveform with highlighted [start, end] selection
 * - Plays trimmed preview & exports resampled mono Float32Array (24 kHz / 16 kHz)
 */

import { computeWaveformPeaks } from './audio-utils.js';

export class TrimEditor {
  constructor({ canvas, startSlider, endSlider, infoEl, onSelectionChange = null }) {
    this.canvas = canvas;
    this.startSlider = startSlider;
    this.endSlider = endSlider;
    this.infoEl = infoEl;
    this.onSelectionChange = onSelectionChange;
    this.audioBuffer = null;
    this.monoData = null;
    this.peaks = null;
    this.startSec = 0;
    this.endSec = 0;
    this.previewCtx = null;
    this.previewSource = null;

    this.startSlider?.addEventListener('input', () => this.onSliderChange('start'));
    this.endSlider?.addEventListener('input', () => this.onSliderChange('end'));
  }

  async loadBlob(blob) {
    if (!blob || typeof blob.arrayBuffer !== 'function' || blob.size === 0) {
      throw new Error('File audio kosong atau tidak valid. Pilih file audio lain.');
    }

    this.stopPreview();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error('Browser ini tidak menyediakan Web Audio API.');

    const ctx = new AudioCtx();
    // Start resuming immediately in the file-picker gesture; iOS Safari may
    // otherwise block media-element playback after an awaited decode failure.
    const contextResume = ctx.resume().catch(() => {});
    try {
      const arrayBuf = await blob.arrayBuffer();
      let audioBuf;
      let directError = null;

      // Copy the ArrayBuffer because some WebKit versions detach the input buffer
      // during decodeAudioData(). This also leaves the original bytes available
      // for the native media-element fallback.
      try {
        audioBuf = await ctx.decodeAudioData(arrayBuf.slice(0));
      } catch (err) {
        directError = err;
        await contextResume;
        audioBuf = await decodeWithMediaElement(blob, ctx, err);
      }

      if (!audioBuf || !audioBuf.length || !Number.isFinite(audioBuf.duration) || audioBuf.duration <= 0) {
        throw new Error('Audio berhasil dibuka tetapi tidak berisi data suara yang dapat diproses.');
      }

      this.audioBuffer = audioBuf;
      const mono = mixToMono(audioBuf);
      this.monoData = mono;
      this.peaks = computeWaveformPeaks(mono, 90);

      const dur = audioBuf.duration;
      this.startSec = 0;
      // Default to optimal 5-10s window for zero-shot voice cloning (lean for mobile GPU RAM)
      this.endSec = Math.min(dur, 10);

      if (this.startSlider && this.endSlider) {
        this.startSlider.min = '0';
        this.startSlider.max = dur.toFixed(2);
        this.startSlider.step = '0.1';
        this.startSlider.value = this.startSec.toFixed(2);

        this.endSlider.min = '0';
        this.endSlider.max = dur.toFixed(2);
        this.endSlider.step = '0.1';
        this.endSlider.value = this.endSec.toFixed(2);
      }

      this.render();
      this.onSelectionChange?.(this.analyzeSelectionQuality());
      return audioBuf;
    } catch (err) {
      // Include the browser's actual decode reason instead of returning a vague
      // "unsupported format" message. The app displays this in the Cloning panel.
      if (err?.name === 'NotSupportedError' || /decode|unsupported|media element/i.test(err?.message || '')) {
        const mime = blob.type || 'tipe file tidak dikenali';
        throw new Error(`Tidak dapat membaca audio (${mime}). Browser gagal mendekode file ini. Coba file MP3/M4A standar atau WAV PCM. Detail: ${err.message}`);
      }
      throw err;
    } finally {
      await ctx.close().catch(() => {});
    }
  }

  onSliderChange(which) {
    if (!this.audioBuffer) return;
    const dur = this.audioBuffer.duration;
    let s = parseFloat(this.startSlider.value) || 0;
    let e = parseFloat(this.endSlider.value) || dur;

    const minLen = Math.min(1.5, dur);
    if (which === 'start' && s > e - minLen) {
      s = Math.max(0, e - minLen);
      this.startSlider.value = s.toFixed(2);
    }
    if (which === 'end' && e < s + minLen) {
      e = Math.min(dur, s + minLen);
      this.endSlider.value = e.toFixed(2);
    }

    // Clamp max 20s for neural encoder memory safety on phones
    if (e - s > 20) {
      if (which === 'start') {
        e = Math.min(dur, s + 20);
        this.endSlider.value = e.toFixed(2);
      } else {
        s = Math.max(0, e - 20);
        this.startSlider.value = s.toFixed(2);
      }
    }

    this.startSec = s;
    this.endSec = e;
    this.render();
    this.onSelectionChange?.(this.analyzeSelectionQuality());
  }

  getSelectionDuration() {
    return Math.max(0, this.endSec - this.startSec);
  }

  /**
   * Phase 4: Analyze selected audio slice quality (duration, volume, clipping, silence ratio)
   * so users get clear non-blocking guidance before encoding a cloned voice.
   */
  analyzeSelectionQuality() {
    const duration = this.getSelectionDuration();
    if (!this.audioBuffer || !this.monoData || duration <= 0) {
      return { duration: 0, effectiveSpeechSec: 0, peakDb: -Infinity, rmsDb: -Infinity, silenceRatio: 1, clippedRatio: 0, status: 'warn', warnings: [] };
    }
    const sr = this.audioBuffer.sampleRate;
    const sIdx = Math.max(0, Math.floor(this.startSec * sr));
    const eIdx = Math.min(this.monoData.length, Math.ceil(this.endSec * sr));
    const len = Math.max(1, eIdx - sIdx);

    let sumSq = 0;
    let peak = 0;
    let clipped = 0;
    for (let i = sIdx; i < eIdx; i++) {
      const a = Math.abs(this.monoData[i]);
      sumSq += a * a;
      if (a > peak) peak = a;
      if (a >= 0.985) clipped++;
    }
    const rms = Math.sqrt(sumSq / len);
    const rmsDb = rms > 0 ? 20 * Math.log10(rms) : -Infinity;
    const peakDb = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
    const clippedRatio = clipped / len;

    // Compute 20 ms frame silence ratio relative to -38 dBFS (or rms - 18 dB)
    const frame = Math.max(1, Math.round(sr * 0.02));
    const silentThresh = Math.min(-36, Math.max(-48, rmsDb - 18));
    let silentFrames = 0;
    let totalFrames = 0;
    for (let i = sIdx; i < eIdx; i += frame) {
      const end = Math.min(eIdx, i + frame);
      let fSq = 0;
      for (let j = i; j < end; j++) fSq += this.monoData[j] * this.monoData[j];
      const fRms = Math.sqrt(fSq / Math.max(1, end - i));
      const fDb = fRms > 0 ? 20 * Math.log10(fRms) : -Infinity;
      if (fDb < silentThresh) silentFrames++;
      totalFrames++;
    }
    const silenceRatio = totalFrames > 0 ? silentFrames / totalFrames : 0;
    const effectiveSpeechSec = Math.max(0.2, duration * (1 - silenceRatio));

    const warnings = [];
    if (duration < 3.0) {
      warnings.push('Potongan terlalu pendek (< 3 dtk). Idealnya 5–10 detik agar warna suara akurat.');
    } else if (duration > 12.5) {
      warnings.push('Potongan > 12 dtk memakan RAM GPU lebih besar di HP. Idealnya 5–10 detik.');
    }
    if (clippedRatio > 0.003 || peak >= 0.992) {
      warnings.push('Audio terlalu keras / teriak / clipping — pilih bagian bicara yang lebih rata & natural agar hasil tidak patah-patah.');
    } else if (rmsDb < -34) {
      warnings.push('Volume rekaman terlalu pelan — akan dinormalisasi otomatis, tetapi rekaman yang lebih dekat ke mikrofon lebih jernih.');
    }
    if (silenceRatio > 0.42) {
      warnings.push(`Banyak jeda kosong (${Math.round(silenceRatio * 100)}%) — potong ke bagian yang terus berbicara agar ritme tidak penuh jeda.`);
    }

    return {
      duration,
      effectiveSpeechSec,
      peakDb,
      rmsDb,
      silenceRatio,
      clippedRatio,
      status: warnings.length === 0 ? 'good' : 'warn',
      warnings,
    };
  }

  render() {
    if (!this.canvas || !this.peaks || !this.audioBuffer) return;
    const dur = Math.max(0.01, this.audioBuffer.duration);
    const sFrac = this.startSec / dur;
    const eFrac = this.endSec / dur;

    if (this.infoEl) {
      const sel = this.getSelectionDuration();
      const qualityHint = sel < 3 ? ' (terlalu pendek, ideal 5–10 dtk)' : sel > 12 ? ' (cukup panjang, ideal 5–10 dtk)' : ' (durasi ideal)';
      this.infoEl.textContent = `Potongan: ${this.startSec.toFixed(1)}s – ${this.endSec.toFixed(1)}s (${sel.toFixed(1)} dtk)${qualityHint}`;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(220, Math.floor(rect.width));
    const h = Math.max(56, Math.floor(rect.height));
    if (this.canvas.width !== w * dpr || this.canvas.height !== h * dpr) {
      this.canvas.width = w * dpr;
      this.canvas.height = h * dpr;
    }

    const ctx = this.canvas.getContext('2d');
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    // Highlighted selection background
    const sx = sFrac * w;
    const ex = eFrac * w;
    ctx.fillStyle = 'rgba(99, 102, 241, 0.16)';
    ctx.fillRect(sx, 0, Math.max(2, ex - sx), h);

    // Waveform bars
    const count = this.peaks.length;
    const gap = 1.5;
    const barW = Math.max(1.5, (w - gap * (count - 1)) / count);
    const midY = h / 2;

    for (let i = 0; i < count; i++) {
      const frac = i / count;
      const inside = frac >= sFrac && frac <= eFrac;
      const x = i * (barW + gap);
      const barH = Math.max(4, this.peaks[i] * (h - 10));
      ctx.fillStyle = inside ? '#818cf8' : 'rgba(148, 163, 184, 0.28)';
      ctx.fillRect(x, midY - barH / 2, barW, barH);
    }

    // Start & End handles
    ctx.fillStyle = '#22d3ee';
    ctx.fillRect(sx, 0, 2, h);
    ctx.fillRect(Math.max(0, ex - 2), 0, 2, h);
    ctx.restore();
  }

  playSelection() {
    if (!this.audioBuffer) return;
    this.stopPreview();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.previewCtx = new AudioCtx();
    this.previewCtx.resume().catch(() => {});
    const src = this.previewCtx.createBufferSource();
    src.buffer = this.audioBuffer;
    src.connect(this.previewCtx.destination);
    src.start(0, this.startSec, Math.max(0.1, this.endSec - this.startSec));
    this.previewSource = src;
    src.onended = () => this.stopPreview();
  }

  stopPreview() {
    if (this.previewSource) {
      try { this.previewSource.stop(); } catch { /* ignore */ }
      this.previewSource = null;
    }
    if (this.previewCtx) {
      this.previewCtx.close().catch(() => {});
      this.previewCtx = null;
    }
  }

  /** Releases decoded AudioBuffer & mono Float32Array from RAM (BUG-06). */
  clear() {
    this.stopPreview();
    this.audioBuffer = null;
    this.monoData = null;
    this.peaks = null;
    this.startSec = 0;
    this.endSec = 0;
    if (this.infoEl) this.infoEl.textContent = '-';
    if (this.canvas) {
      const ctx = this.canvas.getContext('2d');
      ctx?.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    this.onSelectionChange?.(null);
  }

  /** Export the trimmed selection as a resampled mono Float32Array (e.g. 24000 or 16000 Hz). */
  async getTrimmedPcm(targetSampleRate = 24000) {
    if (!this.audioBuffer) throw new Error('Belum ada rekaman suara.');
    const dur = Math.max(0.2, this.endSec - this.startSec);
    const length = Math.ceil(dur * targetSampleRate);
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const offline = new OfflineCtx(1, length, targetSampleRate);

    const src = offline.createBufferSource();
    src.buffer = this.audioBuffer;
    src.connect(offline.destination);
    src.start(0, this.startSec, dur);

    const rendered = await offline.startRendering();
    const out = new Float32Array(rendered.length);
    out.set(rendered.getChannelData(0));
    return out;
  }

  /** Export trimmed selection as a native AudioBuffer for acoustic F0 analysis. */
  async getTrimmedAudioBuffer() {
    if (!this.audioBuffer) throw new Error('Belum ada rekaman suara.');
    const sr = this.audioBuffer.sampleRate;
    const dur = Math.max(0.2, this.endSec - this.startSec);
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const offline = new OfflineCtx(1, Math.ceil(dur * sr), sr);
    const src = offline.createBufferSource();
    src.buffer = this.audioBuffer;
    src.connect(offline.destination);
    src.start(0, this.startSec, dur);
    return await offline.startRendering();
  }
}

/**
 * Safari/WebKit can play some MP3/M4A files through its native media decoder even
 * when decodeAudioData() rejects their container/metadata. Capture that decoded
 * stream through Web Audio as a fallback; the output is silenced so it is not
 * played through the speakers while loading the reference clip.
 */
async function decodeWithMediaElement(blob, audioContext, directError) {
  if (typeof audioContext.createMediaElementSource !== 'function' || typeof audioContext.createScriptProcessor !== 'function') {
    throw new Error(`Decoder audio browser tidak mendukung file ini. ${directError?.message || ''}`.trim());
  }

  const objectUrl = URL.createObjectURL(blob);
  const media = document.createElement('audio');
  media.preload = 'auto';
  media.playsInline = true;
  media.src = objectUrl;

  let source = null;
  let processor = null;
  const chunks = [];
  let channelCount = 0;
  let totalFrames = 0;

  try {
    await new Promise((resolve, reject) => {
      const onReady = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(media.error || new Error('Media decoder gagal membuka file.')); };
      const cleanup = () => {
        media.removeEventListener('loadedmetadata', onReady);
        media.removeEventListener('error', onError);
      };
      media.addEventListener('loadedmetadata', onReady, { once: true });
      media.addEventListener('error', onError, { once: true });
      media.load();
    });

    if (!Number.isFinite(media.duration) || media.duration <= 0) {
      throw new Error('Durasi audio tidak terbaca oleh media decoder.');
    }

    source = audioContext.createMediaElementSource(media);
    // ScriptProcessorNode is still supported by iOS Safari and provides a
    // compatibility path while AudioWorklet availability varies by version.
    processor = audioContext.createScriptProcessor(4096, 2, 2);
    processor.onaudioprocess = (event) => {
      const input = event.inputBuffer;
      const output = event.outputBuffer;
      for (let ch = 0; ch < output.numberOfChannels; ch++) output.getChannelData(ch).fill(0);
      if (!input.numberOfChannels) return;

      if (channelCount === 0) channelCount = input.numberOfChannels;
      const frameCount = input.length;
      const frame = new Array(channelCount);
      for (let ch = 0; ch < channelCount; ch++) {
        const sourceChannel = Math.min(ch, input.numberOfChannels - 1);
        frame[ch] = new Float32Array(input.getChannelData(sourceChannel));
      }
      chunks.push(frame);
      totalFrames += frameCount;
    };

    source.connect(processor);
    processor.connect(audioContext.destination);
    await audioContext.resume();

    await new Promise(async (resolve, reject) => {
      let settled = false;
      const finish = (error = null) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeoutId);
        media.removeEventListener('ended', onEnded);
        media.removeEventListener('error', onError);
        error ? reject(error) : resolve();
      };
      const onEnded = () => finish();
      const onError = () => finish(media.error || new Error('Audio berhenti karena kesalahan decoder.'));
      const timeoutId = window.setTimeout(() => finish(new Error('Waktu pembacaan audio habis.')), Math.max(30000, Math.min(180000, media.duration * 1500 + 15000)));
      media.addEventListener('ended', onEnded, { once: true });
      media.addEventListener('error', onError, { once: true });
      try {
        await media.play();
      } catch (err) {
        finish(new Error(`Browser tidak mengizinkan decoder audio diputar untuk membaca file: ${err.message}`));
      }
    });

    if (!channelCount || !totalFrames) throw new Error('Media decoder tidak menghasilkan sampel audio.');

    const decoded = audioContext.createBuffer(channelCount, totalFrames, audioContext.sampleRate);
    let offset = 0;
    for (const frame of chunks) {
      for (let ch = 0; ch < channelCount; ch++) decoded.getChannelData(ch).set(frame[ch], offset);
      offset += frame[0].length;
    }
    return decoded;
  } catch (fallbackError) {
    const detail = fallbackError?.message || 'decoder media gagal';
    throw new Error(`${detail}${directError?.message ? ` (decodeAudioData: ${directError.message})` : ''}`);
  } finally {
    if (processor) {
      processor.onaudioprocess = null;
      try { processor.disconnect(); } catch { /* ignore */ }
    }
    if (source) {
      try { source.disconnect(); } catch { /* ignore */ }
    }
    media.pause();
    media.removeAttribute('src');
    media.load();
    URL.revokeObjectURL(objectUrl);
  }
}

function mixToMono(audioBuffer) {
  const len = audioBuffer.length;
  const ch = audioBuffer.numberOfChannels;
  if (ch === 1) return audioBuffer.getChannelData(0);
  const out = new Float32Array(len);
  for (let c = 0; c < ch; c++) {
    const data = audioBuffer.getChannelData(c);
    for (let i = 0; i < len; i++) out[i] += data[i] / ch;
  }
  return out;
}
