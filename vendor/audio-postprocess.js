/**
 * audio-postprocess.js — anti-clipping edge cleanup & reference audio preparation (v2.4)
 *
 * Key guarantees:
 *  - NEVER uses relative peak thresholds (like speechP95 - 26 dB) that accidentally clip
 *    soft opening words ("Welcome") or quiet endings ("API.") on loud/dramatic voices.
 *  - Uses an Outer-Edge Noise-Floor Trimmer clamped strictly to [-48 dBFS, -36 dBFS].
 *  - Only trims trailing dead-air when pure silence >= 1.40 s is followed solely by
 *    trivial clicks/hiss (< 120 ms), never cutting real words or mid-sentence pauses.
 */

const FRAME_MS = 10;

function frameDb(pcm, start, end) {
  let sum = 0;
  for (let i = start; i < end; i++) sum += pcm[i] * pcm[i];
  const rms = Math.sqrt(sum / Math.max(1, end - start));
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

export function findSpeechBounds(pcm, sr, thresholdDb = -50, minRunMs = 0) {
  const frame = Math.max(1, Math.round(sr * FRAME_MS / 1000));
  const n = Math.ceil(pcm.length / frame);
  const loud = new Uint8Array(n);
  for (let f = 0; f < n; f++) loud[f] = frameDb(pcm, f * frame, Math.min(pcm.length, (f + 1) * frame)) >= thresholdDb ? 1 : 0;
  const minRun = Math.max(1, Math.round(minRunMs / FRAME_MS));
  let first = -1, last = -1;
  for (let f = 0, run = 0; f < n; f++) {
    run = loud[f] ? run + 1 : 0;
    if (run >= minRun) { first = f - run + 1; break; }
  }
  if (first < 0) return null;
  for (let f = n - 1, run = 0; f >= first; f--) {
    run = loud[f] ? run + 1 : 0;
    if (run >= minRun) { last = f + run - 1; break; }
  }
  return { start: first * frame, end: Math.min(pcm.length, (last + 1) * frame) };
}

function fadeGain(i, n) { return 0.5 - 0.5 * Math.cos(Math.PI * i / n); }

/**
 * Outer-Edge Noise-Floor Speech Bounds (Anti-Clipping v2.4):
 *  - Measures noise floor (15th percentile of 20 ms frames) and clamps edge threshold strictly
 *    within [-48, -36] dBFS so loud/shouting voices NEVER push the threshold up into soft words.
 *  - Scans strictly from outer edges inward (first & last sustained >= 40 ms speech).
 *  - Strips trailing dead-air ONLY if there is a pure silence gap >= 1.40 s near the tail
 *    followed by < 120 ms of brief residual click/breath noise.
 */
export function findAdaptiveSpeechBounds(pcm, sr, { thresholdDb = -48, minRunMs = 40, maxTrailingGapMs = 1400 } = {}) {
  const frameMs = 20;
  const frame = Math.max(1, Math.round(sr * frameMs / 1000));
  const n = Math.ceil(pcm.length / frame);
  if (n === 0) return null;

  const dbs = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    dbs[f] = frameDb(pcm, f * frame, Math.min(pcm.length, (f + 1) * frame));
  }

  const sorted = Float32Array.from(dbs).sort();
  const noiseFloor = sorted[Math.floor(n * 0.15)];
  const speechP95 = sorted[Math.min(n - 1, Math.floor(n * 0.95))];
  if (!Number.isFinite(speechP95) || speechP95 < -52) {
    return findSpeechBounds(pcm, sr, thresholdDb, minRunMs);
  }

  // Strictly clamped outer-edge threshold: protects quiet syllables even if peak speech is 0 dBFS!
  const rawFloorCut = Number.isFinite(noiseFloor) ? noiseFloor + 6 : thresholdDb;
  const effThresh = Math.max(thresholdDb, Math.min(-36, Math.max(-48, rawFloorCut)));
  const minRunFrames = Math.max(1, Math.round(minRunMs / frameMs));

  const loud = new Uint8Array(n);
  for (let f = 0; f < n; f++) loud[f] = dbs[f] >= effThresh ? 1 : 0;

  let first = -1;
  for (let f = 0, run = 0; f < n; f++) {
    run = loud[f] ? run + 1 : 0;
    if (run >= minRunFrames) { first = f - run + 1; break; }
  }
  if (first < 0) return findSpeechBounds(pcm, sr, -50, 0);

  let last = first;
  for (let f = n - 1, run = 0; f >= first; f--) {
    run = loud[f] ? run + 1 : 0;
    if (run >= minRunFrames) { last = f + run - 1; break; }
  }

  // Trailing dead-air cleanup (backward from end):
  // If the very end has only brief residual noise (< 120 ms total) separated from real speech
  // by a pure silence gap >= maxTrailingGapMs (1.40 s), trim that empty tail cleanly.
  const gapFrames = Math.max(20, Math.round(maxTrailingGapMs / frameMs));
  const maxResidualTailFrames = Math.max(2, Math.round(120 / frameMs));

  let tailLoudFrames = 0;
  let silentRun = 0;
  for (let f = last; f >= first; f--) {
    if (loud[f]) {
      if (silentRun >= gapFrames && tailLoudFrames <= maxResidualTailFrames) {
        // Found real speech before a >= 1.4s empty tail!
        last = f;
        break;
      }
      tailLoudFrames++;
      silentRun = 0;
      // Once we have accumulated > 120 ms of real speech at the end, stop scanning — never touch real speech!
      if (tailLoudFrames > maxResidualTailFrames) break;
    } else {
      silentRun++;
    }
  }

  return { start: first * frame, end: Math.min(pcm.length, (last + 1) * frame) };
}

/**
 * Trim edge silence safely with natural lead/trail and raised-cosine fade-in/out.
 */
export function trimAndFade(
  pcm,
  sr,
  { thresholdDb = -48, leadMs = 120, trailMs = 180, minFadeMs = 12, minRunMs = 0, smartTrim = false } = {}
) {
  const b = (smartTrim
    ? findAdaptiveSpeechBounds(pcm, sr, { thresholdDb, minRunMs: Math.max(40, minRunMs) })
    : findSpeechBounds(pcm, sr, thresholdDb, minRunMs)) || { start: 0, end: pcm.length };
  const start = Math.max(0, b.start - Math.round(sr * leadMs / 1000));
  const end = Math.min(pcm.length, b.end + Math.round(sr * trailMs / 1000));
  const out = pcm.slice(start, end);
  const n = out.length;
  const minFade = Math.round(sr * minFadeMs / 1000);
  const half = Math.floor(n / 2);
  const fin = Math.min(half, Math.max(minFade, b.start - start));
  const fout = Math.min(half, Math.max(minFade, end - b.end));
  for (let i = 0; i < fin; i++) out[i] *= fadeGain(i, fin);
  for (let i = 0; i < fout; i++) out[n - 1 - i] *= fadeGain(i, fout);
  return { pcm: out, speechStart: b.start - start, speechEnd: b.end - start };
}

export function quietestPoint(pcm, sr, from, to) {
  const frame = Math.max(1, Math.round(sr * FRAME_MS / 1000));
  from = Math.max(0, Math.floor(from));
  to = Math.min(pcm.length, Math.ceil(to));
  if (to - from <= frame) return Math.round((from + to) / 2);
  let best = from, bestDb = Infinity;
  for (let i = from; i + frame <= to; i += frame) {
    const db = frameDb(pcm, i, i + frame);
    if (db < bestDb) { bestDb = db; best = i; }
  }
  return best + (frame >> 1);
}

export function longestPause(pcm, sr, from, to) {
  const FRAME_MS_50 = 50;
  const frame = Math.max(1, Math.round(sr * FRAME_MS_50 / 1000));
  from = Math.max(0, Math.floor(from));
  to = Math.min(pcm.length, Math.ceil(to));
  const db = [];
  for (let i = from; i + frame <= to; i += frame) db.push(frameDb(pcm, i, i + frame));
  if (!db.length) return Math.round((from + to) / 2);
  const thr = [...db].sort((a, b) => a - b)[Math.floor(db.length * 0.1)] + 6;
  let best = null;
  for (let i = 0, run = 0; i <= db.length; i++) {
    if (i < db.length && db[i] < thr) { run++; continue; }
    if (run && (!best || run >= best.len)) best = { at: i - run, len: run };
    run = 0;
  }
  if (!best || best.len * FRAME_MS_50 < 100) return quietestPoint(pcm, sr, from, to);
  return from + (best.at + Math.min(best.len / 2, 300 / FRAME_MS_50)) * frame;
}

export function defaultSelection(pcm, sr, { minS = 3, maxS = 15 } = {}) {
  const b = findSpeechBounds(pcm, sr, -50, 100) || { start: 0, end: pcm.length };
  const start = Math.max(0, b.start - Math.round(sr * 0.1));
  const max = Math.round(sr * maxS);
  const speechEnd = Math.min(pcm.length, b.end + Math.round(sr * 0.2));
  if (speechEnd - start <= max) return { start, end: speechEnd };
  const searchFrom = start + Math.max(Math.round(sr * minS), max - Math.round(sr * 4));
  return { start, end: longestPause(pcm, sr, searchFrom, start + max) };
}

export const REF_PREP_VERSION = 3;

export function prepareReference(pcm, sr, { hop = 960 } = {}) {
  let src = pcm;
  let sum = 0, peak = 0;
  for (let i = 0; i < src.length; i++) {
    sum += src[i] * src[i];
    peak = Math.max(peak, Math.abs(src[i]));
  }
  const rms = Math.sqrt(sum / Math.max(1, src.length));
  if (rms > 0 && rms < 0.1) {
    const g = Math.min(0.1 / rms, 0.95 / Math.max(peak, 1e-9));
    src = src.map((v) => v * g);
  } else if (peak > 0.95) {
    const g = 0.95 / peak;
    src = src.map((v) => v * g);
  }
  const { pcm: trimmed, speechEnd } = trimAndFade(src, sr, {
    smartTrim: true,
    leadMs: 100,
    trailMs: 200,
    minRunMs: 60,
  });
  const tail = Math.round(sr * 0.2);
  let len = Math.max(trimmed.length, speechEnd + tail);
  len = Math.ceil(len / hop) * hop;
  const out = new Float32Array(len);
  out.set(trimmed);
  return out;
}

export function peakAbs(pcm) {
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) { const a = Math.abs(pcm[i]); if (a > peak) peak = a; }
  return peak;
}
