/**
 * Interactive Audio Trim Editor & Resampler (Phase 6 — Voice Cloning)
 * - Decodes uploaded or microphone recordings
 * - Renders waveform with highlighted [start, end] selection
 * - Plays trimmed preview & exports resampled mono Float32Array (24 kHz / 16 kHz)
 */

import { computeWaveformPeaks } from './audio-utils.js';

export class TrimEditor {
  constructor({ canvas, startSlider, endSlider, infoEl }) {
    this.canvas = canvas;
    this.startSlider = startSlider;
    this.endSlider = endSlider;
    this.infoEl = infoEl;
    this.audioBuffer = null;
    this.peaks = null;
    this.startSec = 0;
    this.endSec = 0;
    this.previewCtx = null;
    this.previewSource = null;

    this.startSlider?.addEventListener('input', () => this.onSliderChange('start'));
    this.endSlider?.addEventListener('input', () => this.onSliderChange('end'));
  }

  async loadBlob(blob) {
    this.stopPreview();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    try {
      const arrayBuf = await blob.arrayBuffer();
      const audioBuf = await ctx.decodeAudioData(arrayBuf);
      this.audioBuffer = audioBuf;
      const mono = mixToMono(audioBuf);
      this.peaks = computeWaveformPeaks(mono, 90);

      const dur = audioBuf.duration;
      this.startSec = 0;
      // Default to optimal 3-12s window for zero-shot voice cloning
      this.endSec = Math.min(dur, 12);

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
      return audioBuf;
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
  }

  getSelectionDuration() {
    return Math.max(0, this.endSec - this.startSec);
  }

  render() {
    if (!this.canvas || !this.peaks || !this.audioBuffer) return;
    const dur = Math.max(0.01, this.audioBuffer.duration);
    const sFrac = this.startSec / dur;
    const eFrac = this.endSec / dur;

    if (this.infoEl) {
      const sel = this.getSelectionDuration();
      const qualityHint = sel < 3 ? ' (terlalu pendek, ideal 5–15 dtk)' : sel > 15 ? ' (maks ideal 15 dtk)' : ' (durasi ideal)';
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
