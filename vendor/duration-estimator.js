/**
 * RuleDurationEstimator (v2.4 — Calibrated Human Speech Bounds & Short-Ref Blending)
 * Port of omnivoice/utils/duration.py (OmniVoice, Copyright 2026 Xiaomi Corp.,
 * Apache License 2.0), enhanced for cloned voice stability.
 */

const WEIGHTS = {
  cjk: 3.0, hangul: 2.5, kana: 2.2, ethiopic: 3.0, yi: 3.0,
  indic: 1.8, thai_lao: 1.5, khmer_myanmar: 1.8,
  arabic: 1.5, hebrew: 1.5,
  latin: 1.0, cyrillic: 1.0, greek: 1.0, armenian: 1.0, georgian: 1.0,
  punctuation: 0.5, space: 0.2, digit: 3.5, mark: 0.0, default: 1.0,
};

const RANGES = [
  [0x02AF, 'latin'], [0x03FF, 'greek'], [0x052F, 'cyrillic'],
  [0x058F, 'armenian'], [0x05FF, 'hebrew'],
  [0x077F, 'arabic'], [0x089F, 'arabic'], [0x08FF, 'arabic'],
  [0x097F, 'indic'], [0x09FF, 'indic'], [0x0A7F, 'indic'],
  [0x0AFF, 'indic'], [0x0B7F, 'indic'], [0x0BFF, 'indic'],
  [0x0C7F, 'indic'], [0x0CFF, 'indic'], [0x0D7F, 'indic'],
  [0x0DFF, 'indic'], [0x0EFF, 'thai_lao'], [0x0FFF, 'indic'],
  [0x109F, 'khmer_myanmar'], [0x10FF, 'georgian'],
  [0x11FF, 'hangul'], [0x137F, 'ethiopic'], [0x139F, 'ethiopic'],
  [0x13FF, 'default'], [0x167F, 'default'], [0x169F, 'default'],
  [0x16FF, 'default'], [0x171F, 'default'], [0x173F, 'default'],
  [0x175F, 'default'], [0x177F, 'default'], [0x17FF, 'khmer_myanmar'],
  [0x18AF, 'default'], [0x18FF, 'default'],
  [0x194F, 'indic'], [0x19DF, 'indic'], [0x19FF, 'khmer_myanmar'],
  [0x1A1F, 'indic'], [0x1AAF, 'indic'], [0x1B7F, 'indic'],
  [0x1BBF, 'indic'], [0x1BFF, 'indic'], [0x1C4F, 'indic'],
  [0x1C7F, 'indic'], [0x1C8F, 'cyrillic'], [0x1CBF, 'georgian'],
  [0x1CCF, 'indic'], [0x1CFF, 'indic'], [0x1D7F, 'latin'],
  [0x1DBF, 'latin'], [0x1DFF, 'default'], [0x1EFF, 'latin'],
  [0x309F, 'kana'], [0x30FF, 'kana'], [0x312F, 'cjk'],
  [0x318F, 'hangul'], [0x9FFF, 'cjk'], [0xA4CF, 'yi'],
  [0xA4FF, 'default'], [0xA63F, 'default'], [0xA69F, 'cyrillic'],
  [0xA6FF, 'default'], [0xA7FF, 'latin'], [0xA82F, 'indic'],
  [0xA87F, 'default'], [0xA8DF, 'indic'], [0xA8FF, 'indic'],
  [0xA92F, 'indic'], [0xA95F, 'indic'], [0xA97F, 'hangul'],
  [0xA9DF, 'indic'], [0xA9FF, 'khmer_myanmar'], [0xAA5F, 'indic'],
  [0xAA7F, 'khmer_myanmar'], [0xAADF, 'indic'], [0xAAFF, 'indic'],
  [0xAB2F, 'ethiopic'], [0xAB6F, 'latin'], [0xABBF, 'default'],
  [0xABFF, 'indic'], [0xD7AF, 'hangul'], [0xFAFF, 'cjk'],
  [0xFDFF, 'arabic'], [0xFE6F, 'default'], [0xFEFF, 'arabic'],
  [0xFFEF, 'latin'],
];

const BREAKPOINTS = RANGES.map(r => r[0]);

function bisectLeft(arr, val) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < val) lo = mid + 1; else hi = mid;
  }
  return lo;
}

const CATEGORY = [[/\p{M}/u, 'M'], [/[\p{P}\p{S}]/u, 'P'], [/\p{Z}/u, 'Z'], [/\p{N}/u, 'N']];
function getCharCategory(char) {
  for (const [re, cat] of CATEGORY) if (re.test(char)) return cat;
  return 'L';
}

function getCharWeight(char) {
  const code = char.codePointAt(0);
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) return WEIGHTS.latin;
  if (code === 32) return WEIGHTS.space;
  if (code === 0x0640) return WEIGHTS.mark;

  const cat = getCharCategory(char);
  if (cat === 'M') return WEIGHTS.mark;
  if (cat === 'P') return WEIGHTS.punctuation;
  if (cat === 'Z') return WEIGHTS.space;
  if (cat === 'N') return WEIGHTS.digit;

  const idx = bisectLeft(BREAKPOINTS, code);
  if (idx < RANGES.length) {
    return WEIGHTS[RANGES[idx][1]] || WEIGHTS.default;
  }
  if (code > 0x20000) return WEIGHTS.cjk;
  return WEIGHTS.default;
}

export function calculateTotalWeight(text) {
  let total = 0;
  for (const char of text) {
    total += getCharWeight(char);
  }
  return total;
}

// Realistic human speech rate bounds in phonetic-weight per audio token (25 tokens ≈ 1 s).
const DEFAULT_REF_TEXT = 'Nice to meet you.';
const DEFAULT_REF_TOKENS = 25;
const DEFAULT_SPEED_FACTOR = calculateTotalWeight(DEFAULT_REF_TEXT) / DEFAULT_REF_TOKENS; // ~0.564
const MIN_SPEED_FACTOR = 0.38; // ~9.5 Latin chars/s (slow deliberate speech)
const MAX_SPEED_FACTOR = 1.05; // ~26 Latin chars/s (fast speech)

export function estimateDuration(targetText, refText, refDuration, lowThreshold = 50, boostStrength = 3) {
  if (refDuration <= 0 || !refText) return 0;
  const refWeight = calculateTotalWeight(refText);
  if (refWeight === 0) return 0;

  const rawSpeedFactor = refWeight / refDuration;
  let speedFactor = Math.min(MAX_SPEED_FACTOR, Math.max(MIN_SPEED_FACTOR, rawSpeedFactor));

  // If the reference transcript is very short (< 25 non-space chars), blend 70% clamped ref pace
  // with 30% natural baseline so short/noisy reference prompts cannot skew pacing wildly.
  const refNonSpaceLen = refText.replace(/\s+/g, '').length;
  if (refText !== DEFAULT_REF_TEXT && refNonSpaceLen < 25) {
    speedFactor = 0.7 * speedFactor + 0.3 * DEFAULT_SPEED_FACTOR;
  }

  const targetWeight = calculateTotalWeight(targetText);
  const estimated = targetWeight / speedFactor;
  if (lowThreshold !== null && estimated < lowThreshold) {
    const alpha = 1.0 / boostStrength;
    return lowThreshold * Math.pow(estimated / lowThreshold, alpha);
  }
  return estimated;
}

export function estimateTargetTokens(text, refText = null, numRefAudioTokens = null, speed = 1.0) {
  const hasRef = numRefAudioTokens !== null && numRefAudioTokens > 0 && refText !== null && refText.length > 0;
  const defaultEst = estimateDuration(text, DEFAULT_REF_TEXT, DEFAULT_REF_TOKENS);
  let est = hasRef ? estimateDuration(text, refText, numRefAudioTokens) : defaultEst;

  // Guardrails: never inflate > 1.28x default human duration (keeps long narration chunk count lean),
  // nor compress below 0.75x
  if (hasRef && defaultEst > 0) {
    est = Math.min(est, defaultEst * 1.28);
    est = Math.max(est, defaultEst * 0.75);
  }
  if (speed > 0 && speed !== 1.0) est = est / speed;
  return Math.max(1, Math.floor(est));
}
