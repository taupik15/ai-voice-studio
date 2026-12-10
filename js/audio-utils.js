/**
 * Audio Utilities (v2.4):
 * - WAV (16-bit PCM) & MP3 (lamejs + ID3v2 AI marker)
 * - Consistent multi-chunk RMS loudness leveling & smooth crossfade concatenation
 * - Canvas waveform visualization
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

function buildId3v2Header({ title = 'AI Voice Studio', artist = 'AI Voice Studio', comment = 'Generated locally by AI Voice Studio (AI-generated audio)' } = {}) {
  const enc = new TextEncoder();
  const makeTextFrame = (id, text) => {
    const bytes = enc.encode(text);
    const body = new Uint8Array(1 + bytes.length);
    body[0] = 3;
    body.set(bytes, 1);
    const frame = new Uint8Array(10 + body.length);
    for (let i = 0; i < 4; i++) frame[i] = id.charCodeAt(i);
    const len = body.length;
    frame[4] = (len >>> 24) & 0xff;
    frame[5] = (len >>> 16) & 0xff;
    frame[6] = (len >>> 8) & 0xff;
    frame[7] = len & 0xff;
    frame.set(body, 10);
    return frame;
  };

  const frames = [
    makeTextFrame('TIT2', title),
    makeTextFrame('TPE1', artist),
    makeTextFrame('TSSE', comment),
  ];

  const totalBody = frames.reduce((s, f) => s + f.length, 0);
  const header = new Uint8Array(10 + totalBody);
  header[0] = 0x49;
  header[1] = 0x44;
  header[2] = 0x33;
  header[3] = 3;
  header[4] = 0;
  header[5] = 0;
  header[6] = (totalBody >>> 21) & 0x7f;
  header[7] = (totalBody >>> 14) & 0x7f;
  header[8] = (totalBody >>> 7) & 0x7f;
  header[9] = totalBody & 0x7f;

  let pos = 10;
  for (const f of frames) {
    header.set(f, pos);
    pos += f.length;
  }
  return header;
}

export function encodeMp3(samples, sampleRate = 24000, meta = {}) {
  if (typeof window === 'undefined' || !window.lamejs) {
    throw new Error('MP3 encoder (lamejs) belum dimuat.');
  }

  const mp3Encoder = new window.lamejs.Mp3Encoder(1, sampleRate, 128);
  const int16 = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }

  const chunks = [buildId3v2Header(meta)];
  const blockSize = 1152;
  for (let i = 0; i < int16.length; i += blockSize) {
    const slice = int16.subarray(i, i + blockSize);
    const mp3buf = mp3Encoder.encodeBuffer(slice);
    if (mp3buf.length > 0) chunks.push(mp3buf);
  }
  const end = mp3Encoder.flush();
  if (end.length > 0) chunks.push(end);

  return new Blob(chunks, { type: 'audio/mpeg' });
}

/** Compute active speech RMS (ignoring silent frames below -45 dBFS) for consistent loudness matching. */
function activeRms(pcm, sampleRate = 24000) {
  const frame = Math.max(1, Math.round(sampleRate * 0.02));
  const minSq = 10 ** (-45 / 10);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < pcm.length; i += frame) {
    const end = Math.min(pcm.length, i + frame);
    let fSum = 0;
    for (let j = i; j < end; j++) fSum += pcm[j] * pcm[j];
    const meanSq = fSum / Math.max(1, end - i);
    if (meanSq >= minSq) {
      sum += meanSq;
      count++;
    }
  }
  return count > 0 ? Math.sqrt(sum / count) : 0;
}

/**
 * Concatenate multiple Float32Array PCM buffers with:
 * - Optional per-chunk RMS loudness leveling (consistent volume across long multi-chunk texts)
 * - Optional cosine crossfade (`crossfadeMs`) for smooth mid-sentence continuation joins
 * - Silence gaps (`pauseAfterMs`) for sentence/paragraph/pause boundaries
 */
export function concatPcmWithGaps(items, sampleRate = 24000, defaultGapMs = 250, { levelLoudness = true } = {}) {
  if (!items || items.length === 0) return new Float32Array(0);

  const normalized = items.map((item) =>
    item instanceof Float32Array
      ? { pcm: item, pauseAfterMs: defaultGapMs, crossfadeMs: 0 }
      : { pcm: item.pcm, pauseAfterMs: item.pauseAfterMs ?? defaultGapMs, crossfadeMs: item.crossfadeMs || 0 }
  );

  // Match active RMS loudness across multi-chunk outputs so volume never jumps between chunks
  let pieces = normalized.map((x) => x.pcm);
  if (levelLoudness && pieces.length > 1) {
    const rmsList = pieces.map((p) => activeRms(p, sampleRate));
    const validRms = rmsList.filter((r) => r > 1e-4).sort((a, b) => a - b);
    if (validRms.length > 0) {
      const targetRms = validRms[Math.floor(validRms.length / 2)]; // median chunk loudness
      pieces = pieces.map((p, idx) => {
        const r = rmsList[idx];
        if (!r || r < 1e-4) return p;
        let peak = 0;
        for (let i = 0; i < p.length; i++) { const a = Math.abs(p[i]); if (a > peak) peak = a; }
        const desiredGain = Math.min(1.6, Math.max(0.65, targetRms / r));
        const safeGain = peak > 0 ? Math.min(desiredGain, 0.92 / peak) : desiredGain;
        if (Math.abs(safeGain - 1) < 0.04) return p;
        const scaled = new Float32Array(p.length);
        for (let i = 0; i < p.length; i++) scaled[i] = p[i] * safeGain;
        return scaled;
      });
    }
  }

  // Calculate exact output buffer length (accounting for gaps and optional overlaps)
  const joins = [];
  let totalLen = pieces[0].length;
  for (let i = 0; i < pieces.length - 1; i++) {
    const gapSamples = Math.max(0, Math.round(((normalized[i].pauseAfterMs ?? defaultGapMs) / 1000) * sampleRate));
    const reqXfade = normalized[i].crossfadeMs > 0 ? Math.round((normalized[i].crossfadeMs / 1000) * sampleRate) : 0;
    const xfade = gapSamples === 0
      ? Math.min(reqXfade, Math.floor(pieces[i].length / 4), Math.floor(pieces[i + 1].length / 4))
      : 0;
    joins.push({ gapSamples, xfade });
    totalLen += gapSamples + pieces[i + 1].length - xfade;
  }

  const out = new Float32Array(totalLen);
  out.set(pieces[0], 0);
  let pos = pieces[0].length;

  for (let i = 0; i < pieces.length - 1; i++) {
    const { gapSamples, xfade } = joins[i];
    const next = pieces[i + 1];

    if (xfade > 0) {
      const overlapStart = pos - xfade;
      for (let k = 0; k < xfade; k++) {
        const w = 0.5 - 0.5 * Math.cos((Math.PI * k) / xfade);
        out[overlapStart + k] = out[overlapStart + k] * (1 - w) + next[k] * w;
      }
      out.set(next.subarray(xfade), pos);
      pos += next.length - xfade;
    } else {
      pos += gapSamples;
      out.set(next, pos);
      pos += next.length;
    }
  }

  return out;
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
