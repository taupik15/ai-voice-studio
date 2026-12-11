/**
 * Audio Utilities (v3.5 — Lean Main-Thread Helpers)
 * - WAV (16-bit PCM) encoding for quick fallback / legacy history
 * - Canvas waveform peak extraction & rendering
 * Note: Streaming WAV assembly, MP3 (lamejs + ID3v2), and Split ZIP export run
 * off the main thread in `workers/export-worker.js`.
 */

export function encodeWav(samples, sampleRate = 24000) {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

function writeAscii(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

export function computeWaveformPeaks(pcm, barCount = 72) {
  const peaks = new Float32Array(barCount);
  if (!pcm || pcm.length === 0) return peaks;
  const step = Math.max(1, Math.floor(pcm.length / barCount));
  let maxPeak = 0.001;
  for (let i = 0; i < barCount; i++) {
    let peak = 0;
    const start = i * step;
    const end = Math.min(pcm.length, start + step);
    for (let j = start; j < end; j++) {
      const a = Math.abs(pcm[j]);
      if (a > peak) peak = a;
    }
    peaks[i] = peak;
    if (peak > maxPeak) maxPeak = peak;
  }
  for (let i = 0; i < barCount; i++) {
    peaks[i] = peaks[i] / maxPeak;
  }
  return peaks;
}

export function drawWaveform(canvas, peaks, progress = 0) {
  if (!canvas || !peaks) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(200, Math.floor(rect.width));
  const h = Math.max(48, Math.floor(rect.height));

  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  const count = peaks.length;
  const gap = 2;
  const barW = Math.max(2, (w - gap * (count - 1)) / count);
  const midY = h / 2;

  for (let i = 0; i < count; i++) {
    const x = i * (barW + gap);
    const barH = Math.max(4, peaks[i] * (h - 10));
    const played = i / count <= progress;
    ctx.fillStyle = played ? '#6366f1' : 'rgba(148, 163, 184, 0.35)';
    const y = midY - barH / 2;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(x, y, barW, barH, 2) : ctx.rect(x, y, barW, barH);
    ctx.fill();
  }
  ctx.restore();
}
