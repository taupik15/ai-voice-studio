/**
 * ArboTTS Client-Side Acoustic DSP & Voice Cloning Morpher
 *
 * Provides:
 * 1. SOLA (Synchronized Overlap-Add) pitch shifting.
 * 2. Formant and EQ filtering via Web Audio Biquad / IIR filters.
 * 3. Reference audio analysis (F0 pitch & timbre centroid) for in-browser voice cloning.
 */

export const SPEAKERS = {
  arbo: {
    id: 0,
    gender: "male",
    name: "Arbo",
    persona: "Penyiar Berita Formal",
    icon: "🎙️",
    description: "Berwibawa, konsonan tegas, dan resonansi seimbang (Master 24 kHz).",
    dsp: {}
  },
  bimo: {
    id: 0,
    gender: "male",
    name: "Bimo",
    persona: "Baritone Berat & Berbobot",
    icon: "📢",
    description: "Resonansi dada tebal, berbobot, wibawa matang untuk profil & dokumenter.",
    dsp: {
      pitch_shift_semitones: -1.5,
      lowpass_warmth_hz: 5500
    }
  },
  dimas: {
    id: 0,
    gender: "male",
    name: "Dimas",
    persona: "Pria Muda Kasual & Energik",
    icon: "⚡",
    description: "Tempo dinamis, ramah, artikulasi konsonan letup jernih.",
    dsp: {
      pitch_shift_semitones: 0.8
    }
  },
  danu: {
    id: 0,
    gender: "male",
    name: "Danu",
    persona: "Narator Tenang & Santun",
    icon: "☕",
    description: "Tekstur hangat, tempo lembut, intonasi menenangkan untuk narasi.",
    dsp: {
      pitch_shift_semitones: -0.7,
      lowpass_warmth_hz: 6000
    }
  },
  bayu: {
    id: 0,
    gender: "male",
    name: "Bayu",
    persona: "Penyiar Radio Komersial",
    icon: "📻",
    description: "Dinamis, intonasi cerah, vokal terbuka untuk promosi & podcast.",
    dsp: {
      presence_boost_hz: 3600,
      presence_gain: 0.25
    }
  },
  arba: {
    id: 1,
    gender: "female",
    name: "Arba",
    persona: "Presenter Wanita Jernih (DSP)",
    icon: "👩",
    description: "Karakter wanita jernih dan sopan (adaptasi pitch & EQ DSP dari Paradee-8M).",
    dsp: {
      pitch_shift_semitones: 4.5,
      presence_boost_hz: 3800,
      presence_gain: 0.3
    }
  },
  sita: {
    id: 1,
    gender: "female",
    name: "Sita",
    persona: "Asisten Virtual Cerah (DSP)",
    icon: "✨",
    description: "Nada wanita lebih cerah dan ekspresif untuk asisten & narasi santai.",
    dsp: {
      pitch_shift_semitones: 5.5,
      presence_boost_hz: 4200,
      presence_gain: 0.35
    }
  }
};

/**
 * Linear resampler
 */
function resample(samples, ratio) {
  if (Math.abs(ratio - 1.0) < 0.001) return samples;
  const newLen = Math.round(samples.length / ratio);
  const out = new Float32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const srcIdx = i * ratio;
    const idx0 = Math.floor(srcIdx);
    const idx1 = Math.min(idx0 + 1, samples.length - 1);
    const frac = srcIdx - idx0;
    out[i] = samples[idx0] * (1 - frac) + samples[idx1] * frac;
  }
  return out;
}

/**
 * SOLA (Synchronized Overlap-Add) Time Stretch
 */
function solaStretch(input, alpha, sampleRate = 24000) {
  if (Math.abs(alpha - 1.0) < 0.01) return input;
  const winSize = Math.round(sampleRate * 0.025); // ~25ms
  const hopOut = Math.round(winSize / 2);
  const hopIn = Math.round(hopOut / alpha);
  const maxSearch = Math.round(sampleRate * 0.008);

  const numHops = Math.floor((input.length - winSize) / hopIn);
  if (numHops <= 1) return input;

  const baseLen = (numHops - 1) * hopOut + winSize;
  const out = new Float32Array(baseLen);
  const window = new Float32Array(winSize);
  for (let i = 0; i < winSize; i++) {
    window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (winSize - 1)));
  }

  for (let i = 0; i < winSize; i++) {
    out[i] = input[i] * window[i];
  }

  let inPos = hopIn;
  let outPos = hopOut;
  let lastBestIn = 0;

  const evalCorr = (curIn) => {
    let corr = 0;
    let eOut = 0;
    let eIn = 0;
    for (let i = 0; i < hopOut; i += 2) {
      const a = out[outPos + i];
      const b = input[curIn + i];
      corr += a * b;
      eOut += a * a;
      eIn += b * b;
    }
    const norm = Math.sqrt(eOut * eIn);
    return norm > 1e-8 ? corr / norm : 0;
  };

  for (let h = 1; h < numHops; h++) {
    let bestOffset = 0;
    let maxCorr = -Infinity;
    // v3.8.0: Coarse-to-fine search (step 4, then +/-3 refinement) cuts SOLA CPU time by ~75%
    for (let delta = -maxSearch; delta <= maxSearch; delta += 4) {
      const curIn = inPos + delta;
      if (curIn < 0 || curIn + winSize > input.length) continue;
      const score = evalCorr(curIn);
      if (score > maxCorr) {
        maxCorr = score;
        bestOffset = delta;
      }
    }
    const refineLo = Math.max(-maxSearch, bestOffset - 3);
    const refineHi = Math.min(maxSearch, bestOffset + 3);
    for (let delta = refineLo; delta <= refineHi; delta++) {
      if (delta === bestOffset) continue;
      const curIn = inPos + delta;
      if (curIn < 0 || curIn + winSize > input.length) continue;
      const score = evalCorr(curIn);
      if (score > maxCorr) {
        maxCorr = score;
        bestOffset = delta;
      }
    }

    const bestIn = inPos + bestOffset;
    lastBestIn = bestIn;
    for (let i = 0; i < winSize; i++) {
      out[outPos + i] += input[bestIn + i] * window[i];
    }

    inPos += hopIn;
    outPos += hopOut;
  }

  // P3-1: Complete the fading second half of the final Hann window with complementary (1 - window)
  // gain and append remaining tail samples strictly ONCE (zero sample duplication / zero micro-echo).
  const lastOutStart = (numHops - 1) * hopOut;
  const tailAfter = Math.max(0, input.length - (lastBestIn + winSize));
  if (tailAfter === 0) {
    return out;
  }

  const finalOut = new Float32Array(baseLen + tailAfter);
  finalOut.set(out, 0);

  // Restore unity gain across the second half of the final Hann window [hopOut .. winSize)
  for (let j = hopOut; j < winSize; j++) {
    const srcIdx = lastBestIn + j;
    if (srcIdx < input.length) {
      finalOut[lastOutStart + j] += input[srcIdx] * (1 - window[j]);
    }
  }

  // Append contiguous remaining tail samples with a gentle 32-sample (~1.3 ms) anti-click fade-out
  const fadeLen = Math.min(32, tailAfter);
  for (let i = 0; i < tailAfter; i++) {
    const sample = input[lastBestIn + winSize + i];
    const gain = i >= tailAfter - fadeLen ? (tailAfter - 1 - i) / fadeLen : 1;
    finalOut[baseLen + i] = sample * Math.max(0, gain);
  }

  return finalOut;
}

/**
 * Pitch shift Float32Array PCM samples by semitones.
 */
export function pitchShiftAudio(samples, semitones, sampleRate = 24000) {
  if (Math.abs(semitones) < 0.05) return samples;
  const pitchRatio = Math.pow(2, semitones / 12);
  const resampled = resample(samples, pitchRatio);
  const stretched = solaStretch(resampled, pitchRatio, sampleRate);
  return stretched;
}

/**
 * Peak normalize audio to target amplitude (default 0.95)
 */
export function peakNormalize(samples, targetPeak = 0.95) {
  let maxVal = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > maxVal) maxVal = abs;
  }
  if (maxVal < 1e-4) return samples;

  const out = new Float32Array(samples.length);
  const scale = targetPeak / maxVal;
  for (let i = 0; i < samples.length; i++) {
    out[i] = samples[i] * scale;
  }
  return out;
}

/**
 * Pure-JS RBJ Audio EQ Cookbook second-order biquad filter (works identically in Web Workers & Main Thread,
 * zero OfflineAudioContext overhead, ~10x faster for multi-thousand-word batch synthesis).
 */
function applyBiquad(samples, sampleRate, type, freq, Q = 0.707, gainDb = 0) {
  if (!samples || samples.length === 0 || freq <= 0 || freq >= sampleRate * 0.49) return samples;
  const w0 = (2 * Math.PI * freq) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * Q);
  let b0, b1, b2, a0, a1, a2;

  if (type === 'highpass') {
    b0 = (1 + cosW0) / 2;
    b1 = -(1 + cosW0);
    b2 = (1 + cosW0) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  } else if (type === 'lowpass') {
    b0 = (1 - cosW0) / 2;
    b1 = 1 - cosW0;
    b2 = (1 - cosW0) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  } else if (type === 'peaking') {
    const A = Math.pow(10, gainDb / 40);
    b0 = 1 + alpha * A;
    b1 = -2 * cosW0;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosW0;
    a2 = 1 - alpha / A;
  } else {
    return samples;
  }

  const nb0 = b0 / a0, nb1 = b1 / a0, nb2 = b2 / a0, na1 = a1 / a0, na2 = a2 / a0;
  const out = new Float32Array(samples.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x0 = samples[i];
    const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    out[i] = y0;
    x2 = x1; x1 = x0;
    y2 = y1; y1 = y0;
  }
  return out;
}

/**
 * Apply full acoustic DSP recipe to synthesized audio (100% worker-safe & synchronous-fast).
 */
export async function applyAcousticDsp(samples, sampleRate, dspRecipe) {
  if (!dspRecipe || Object.keys(dspRecipe).length === 0) {
    return peakNormalize(samples, 0.94);
  }

  let processed = samples;

  // 1. Pitch shift (SOLA)
  const semitones = dspRecipe.pitch_shift_semitones || 0;
  if (Math.abs(semitones) >= 0.05) {
    processed = pitchShiftAudio(processed, semitones, sampleRate);
  }

  // 2. Pure-JS RBJ Biquad Equalization (identical frequency response to Web Audio BiquadFilterNode)
  if (dspRecipe.highpass_cut_hz) {
    processed = applyBiquad(processed, sampleRate, 'highpass', dspRecipe.highpass_cut_hz, 0.707);
  }
  if (dspRecipe.formant_peak_hz) {
    processed = applyBiquad(processed, sampleRate, 'peaking', dspRecipe.formant_peak_hz, 1.2, (dspRecipe.formant_gain || 0.25) * 12);
  }
  if (dspRecipe.presence_boost_hz) {
    processed = applyBiquad(processed, sampleRate, 'peaking', dspRecipe.presence_boost_hz, 1.0, (dspRecipe.presence_gain || 0.25) * 12);
  }
  if (dspRecipe.lowpass_warmth_hz) {
    processed = applyBiquad(processed, sampleRate, 'lowpass', dspRecipe.lowpass_warmth_hz, 0.707);
  }

  return peakNormalize(processed, 0.94);
}

/**
 * Estimate fundamental frequency (F0) from mono PCM channel via normalized autocorrelation.
 */
export function estimateF0(channelData, sampleRate) {
  const minFreq = 70;   // Lowest human voice ~70 Hz
  const maxFreq = 400;  // Highest speech fundamental ~400 Hz
  const minLag = Math.floor(sampleRate / maxFreq);
  const maxLag = Math.floor(sampleRate / minFreq);

  // P2-F11: Scan 0.5 s windows to pick the highest-energy voiced segment instead of blindly slicing
  // the exact center (which may fall inside a mid-clip silence pause and default to 130 Hz male).
  const frameLen = Math.min(Math.floor(sampleRate * 1.5), channelData.length);
  let start = Math.max(0, Math.floor(channelData.length / 2) - Math.floor(frameLen / 2));
  if (channelData.length > frameLen) {
    const winStep = Math.max(1, Math.floor(sampleRate * 0.5));
    let bestCenter = Math.floor(channelData.length / 2);
    let bestEnergy = -1;
    for (let pos = 0; pos + winStep <= channelData.length; pos += winStep) {
      let e = 0;
      for (let i = pos; i < pos + winStep; i += 4) e += channelData[i] * channelData[i];
      if (e > bestEnergy) {
        bestEnergy = e;
        bestCenter = pos + Math.floor(winStep / 2);
      }
    }
    start = Math.max(0, Math.min(channelData.length - frameLen, bestCenter - Math.floor(frameLen / 2)));
  }
  const segment = channelData.slice(start, start + frameLen);

  let bestLag = 0;
  let maxCorr = 0;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let corr = 0;
    let energy1 = 0;
    let energy2 = 0;
    const step = 2; // Speed up calculation
    for (let i = 0; i < segment.length - lag; i += step) {
      corr += segment[i] * segment[i + lag];
      energy1 += segment[i] * segment[i];
      energy2 += segment[i + lag] * segment[i + lag];
    }
    const norm = Math.sqrt(energy1 * energy2) || 1e-6;
    const normCorr = corr / norm;
    if (normCorr > maxCorr) {
      maxCorr = normCorr;
      bestLag = lag;
    }
  }

  if (maxCorr > 0.35 && bestLag > 0) {
    return sampleRate / bestLag;
  }
  return 130; // Fallback median F0
}

/**
 * Estimate spectral centroid (brightness/warmth)
 */
export function estimateSpectralCentroid(channelData, sampleRate) {
  // Approximate centroid by high-frequency energy ratio
  let highEnergy = 0;
  let totalEnergy = 0;
  for (let i = 1; i < channelData.length; i++) {
    const diff = channelData[i] - channelData[i - 1]; // High-pass derivative
    highEnergy += diff * diff;
    totalEnergy += channelData[i] * channelData[i];
  }
  const ratio = (highEnergy / (totalEnergy || 1e-6));
  // Map ratio to approximate centroid in Hz
  return Math.min(5000, Math.max(800, Math.round(ratio * 1200)));
}

/**
 * Analyze user uploaded reference audio for Voice Cloning.
 */
export function analyzeReferenceAudio(audioBuffer) {
  const channelData = audioBuffer.getChannelData(0);
  const sr = audioBuffer.sampleRate;
  const duration = audioBuffer.duration;

  const f0 = estimateF0(channelData, sr);
  const centroid = estimateSpectralCentroid(channelData, sr);

  // Gender classification based on pitch threshold
  // Male median F0 is typically 85-155 Hz, Female 165-255 Hz
  const isFemale = f0 >= 165;
  // Kept for saved profile compatibility ('arba' vs 'arbo'); Paradee-8M is single-speaker (~120 Hz male base)
  // so actual female/male pitch adaptation is performed via SOLA pitch_shift_semitones + EQ below.
  const baseSpeakerId = isFemale ? 1 : 0;

  // P2-F04: Calibrate female Acoustic Fast cloning into natural non-chipmunk SOLA range (+3.8..+5.8 st,
  // matching built-in Arba +4.5 st / Sita +5.5 st) instead of capping at +2.0 st (which sounded male).
  const semitones = isFemale
    ? 3.8 + Math.min(1, Math.max(0, (f0 - 165) / 85)) * 2.0
    : Math.max(-3.0, Math.min(2.5, 12 * Math.log2(f0 / 120)));

  const recipe = {
    pitch_shift_semitones: parseFloat(semitones.toFixed(2))
  };

  if (isFemale) {
    recipe.highpass_cut_hz = 180;
    recipe.formant_peak_hz = 1450;
    recipe.formant_gain = 0.25;
    recipe.presence_boost_hz = 3800;
    recipe.presence_gain = 0.3;
  } else {
    if (centroid > 3200) {
      recipe.presence_boost_hz = 3500;
      recipe.presence_gain = 0.2;
    } else if (centroid < 1800) {
      recipe.lowpass_warmth_hz = 5500;
    }
  }

  return {
    duration,
    sampleRate: sr,
    f0: Math.round(f0),
    centroid,
    gender: isFemale ? "female" : "male",
    baseSpeakerId,
    recipe
  };
}
