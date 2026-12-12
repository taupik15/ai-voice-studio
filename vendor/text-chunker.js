/**
 * text-chunker.js — multilingual clause-aware chunker (v2.4)
 * - Preserves paragraph boundaries (double newlines)
 * - Prefers CJK & Latin clause punctuation (、 ， , ; : —) before spaces when splitting oversized sentences
 * - Tags each chunk with `boundary: 'sentence' | 'continuation' | 'paragraph'` so mid-sentence
 *   splits use brief crossfaded joins instead of artificial 300 ms dead pauses.
 */

import { SentenceBuffer, addEndPunctuation } from './sentence-buffer.js';
import { estimateTargetTokens } from './duration-estimator.js';

export const CHUNK_TOKEN_BUDGET = 450;  // ~18 s (desktop default)
export const MIN_TAIL_TOKENS = 100;     // ~4 s
const MERGE_STRETCH = 1.3;

const defaultEst = (text) => estimateTargetTokens(text);

// Clause boundary markers checked in priority order when a single sentence exceeds budget
const CLAUSE_DELIMS = ['。', '！', '？', '；', '：', '、', '，', '; ', ': ', ', ', ' — ', ' – ', ' - '];

/**
 * Split a single oversized sentence into budget-sized pieces.
 * Prefers cutting at natural clause punctuation (CJK & Latin), then whitespace,
 * and marks non-final pieces with `boundary: 'continuation'`.
 */
function splitOversized(unit, budget, est) {
  const parts = [];
  let rest = unit.trim();
  while (rest && est(rest) > budget) {
    let lo = 1, hi = rest.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (est(rest.slice(0, mid)) <= budget) lo = mid; else hi = mid - 1;
    }
    let cut = Math.max(1, lo);
    const minCut = Math.floor(cut * 0.45);

    // 1. Prefer natural clause punctuation (prevents splitting mid-word in Japanese/Chinese & mid-phrase in ID/EN)
    let foundClause = false;
    for (const delim of CLAUSE_DELIMS) {
      const idx = rest.lastIndexOf(delim, cut);
      if (idx >= minCut) {
        cut = idx + delim.length;
        foundClause = true;
        break;
      }
    }

    // 2. Otherwise cut at whitespace boundary
    if (!foundClause) {
      const sp = rest.lastIndexOf(' ', cut);
      if (sp >= minCut) cut = sp + 1;
    }

    const piece = rest.slice(0, cut).trim();
    if (piece) parts.push({ text: piece, boundary: 'continuation' });
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push({ text: rest, boundary: 'sentence' });
  return parts;
}

export const PAUSE_TAG = /\[pause(?:\s+(\d+(?:[.,]\d+)?)\s*(ms|s)?)?\]/gi;
export const DEFAULT_PAUSE_S = 0.8;
const MAX_PAUSE_S = 10;

function pauseSeconds(num, unit) {
  if (!num) return DEFAULT_PAUSE_S;
  const v = parseFloat(num.replace(',', '.')) / (unit && unit.toLowerCase() === 'ms' ? 1000 : 1);
  return Math.min(MAX_PAUSE_S, Math.max(0, v));
}

/**
 * chunkText(fullText, { refText?, refTokens?, budget?, minTail?, mergeStretch? })
 *   -> Array<{ text, estTokens, boundary: 'sentence'|'continuation'|'paragraph', pauseAfter?, pauseBefore? }>
 */
export function chunkText(
  fullText,
  {
    refText = null,
    refTokens = null,
    budget = CHUNK_TOKEN_BUDGET,
    minTail = MIN_TAIL_TOKENS,
    mergeStretch = MERGE_STRETCH,
  } = {}
) {
  const est = refText && refTokens ? (t) => estimateTargetTokens(t, addEndPunctuation(refText), refTokens) : defaultEst;
  const raw = String(fullText || '').trim();
  if (!raw) return [];

  // Preserve paragraph breaks (blank lines) before normalizing single line breaks inside paragraphs
  const paragraphs = raw.split(/\r?\n\s*\r?\n+/).map((p) => p.replace(/\s*[\r\n]+\s*/g, ' ').trim()).filter(Boolean);
  if (paragraphs.length === 0) return [];

  const out = [];
  let lead = 0;

  for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
    const para = paragraphs[pIdx];
    const startLen = out.length;

    let from = 0;
    const segments = [];
    for (const m of para.matchAll(PAUSE_TAG)) {
      segments.push([para.slice(from, m.index), pauseSeconds(m[1], m[2])]);
      from = m.index + m[0].length;
    }
    segments.push([para.slice(from), null]);

    for (const [text, pause] of segments) {
      const cleanedSeg = text.replace(/^[\s.,;:!?…]+/, '').trim();
      const chunks = chunkSegment(cleanedSeg, est, { budget, minTail, mergeStretch });
      out.push(...chunks);
      if (pause === null) continue;
      if (out.length) out[out.length - 1].pauseAfter = (chunks.length ? 0 : out[out.length - 1].pauseAfter || 0) + pause;
      else lead += pause;
    }

    // Mark the last chunk of a non-final paragraph as 'paragraph' boundary (unless an explicit [pause] was set)
    if (pIdx < paragraphs.length - 1 && out.length > startLen && out[out.length - 1].pauseAfter === undefined) {
      out[out.length - 1].boundary = 'paragraph';
    }
  }

  if (out.length && lead) out[0].pauseBefore = lead;
  return out;
}

function chunkSegment(norm, est, { budget = CHUNK_TOKEN_BUDGET, minTail = MIN_TAIL_TOKENS, mergeStretch = MERGE_STRETCH } = {}) {
  if (!/[\p{L}\p{N}]/u.test(norm)) return [];

  const units = [];
  const sb = new SentenceBuffer({
    minChars: 18,
    maxChars: 280,
    onSentence: (text, meta) => units.push({ text, boundary: meta?.isContinuation ? 'continuation' : 'sentence' }),
  });
  sb.addText(norm + ' ');
  sb.flush();
  if (units.length === 0) return [];

  // Greedy packing against budget while preserving continuation vs sentence boundary tags
  const chunks = [];
  const queue = units.map((u) => ({ text: u.text, boundary: u.boundary }));
  let current = '';
  let currentBoundary = 'sentence';

  while (queue.length) {
    const unit = queue[0];
    const joiner = current && !/[\u3040-\u30ff\u4e00-\u9fff]$/.test(current) ? ' ' : '';
    const candidate = current ? current + joiner + unit.text : unit.text;
    if (est(candidate) <= budget) {
      current = candidate;
      currentBoundary = unit.boundary;
      queue.shift();
    } else if (!current) {
      queue.shift();
      const splitPieces = splitOversized(unit.text, budget, est);
      // Preserve unit's original ending boundary on the final piece
      if (splitPieces.length > 0) {
        splitPieces[splitPieces.length - 1].boundary = unit.boundary;
      }
      queue.unshift(...splitPieces);
    } else {
      chunks.push({ text: current, boundary: currentBoundary });
      current = '';
      currentBoundary = 'sentence';
    }
  }
  if (current) chunks.push({ text: current, boundary: currentBoundary });

  if (chunks.length > 1) {
    const last = chunks[chunks.length - 1];
    const prev = chunks[chunks.length - 2];
    const joiner = !/[\u3040-\u30ff\u4e00-\u9fff]$/.test(prev.text) ? ' ' : '';
    const mergedText = prev.text + joiner + last.text;
    if (est(last.text) < minTail && est(mergedText) <= budget * mergeStretch) {
      chunks.splice(-2, 2, { text: mergedText, boundary: last.boundary });
    }
  }

  return chunks
    .map((c) => ({ text: c.text.trim(), boundary: c.boundary || 'sentence' }))
    .filter((c) => c.text.length > 0)
    .map((c) => ({ text: c.text, boundary: c.boundary, estTokens: est(c.text) }));
}
