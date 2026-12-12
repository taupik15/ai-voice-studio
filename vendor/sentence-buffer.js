/**
 * SentenceBuffer — multilingual sentence splitter for TTS (v2.4)
 * Supports Latin (.!?;:) and CJK/Japanese (。！？；：) sentence endings without
 * splitting mid-word, while respecting abbreviations and decimal numbers.
 */

const ABBREVS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st',
  'vs', 'etc', 'approx', 'dept', 'est', 'govt',
  'i.e', 'e.g', 'al', 'fig', 'vol', 'no',
  // Indonesian
  'drg', 'drs', 'ir', 'hj', 'ust', 'dll', 'dsb', 'dst', 'dkk', 'hlm', 'no', 'rp', 'jl',
  // German
  'z.b', 'd.h', 'usw', 'bzw', 'ca', 'evtl', 'ggf', 'inkl',
  'nr', 'tel', 'str',
]);

// Matches either Latin sentence punctuation followed by whitespace OR CJK sentence punctuation directly
const SENTENCE_END = /([.!?;:])\s+|([。！？；：])(?:\s*)/g;

const MD_PATTERNS = [
  [/\*\*(.+?)\*\*/g, '$1'],
  [/\*(.+?)\*/g, '$1'],
  [/^#+\s+/gm, ''],
  [/^[-*]\s+/gm, ''],
  [/`(.+?)`/g, '$1'],
];

const END_PUNCTUATION = new Set(';:,.!?…)]}"\'“”‘’；：，。！？、）】');
const CJK_KANA_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;

export function addEndPunctuation(text) {
  const t = String(text || '').trim();
  if (!t || END_PUNCTUATION.has(t[t.length - 1])) return t;
  return t + (CJK_KANA_RE.test(t) ? '。' : '.');
}

function cleanForTts(text) {
  for (const [pat, repl] of MD_PATTERNS) {
    text = text.replace(pat, repl);
  }
  return text.trim();
}

function isAbbreviation(textBeforeDot) {
  const parts = textBeforeDot.trimEnd().split(/\s+/);
  const word = (parts[parts.length - 1] || '').replace(/\.+$/, '');
  return ABBREVS.has(word.toLowerCase());
}

function isNumberContext(text, dotPos) {
  if (dotPos > 0 && dotPos < text.length - 1) {
    return /\d/.test(text[dotPos - 1]) && /\d/.test(text[dotPos + 1]);
  }
  return false;
}

export class SentenceBuffer {
  constructor({ minChars = 20, maxChars = 280, onSentence } = {}) {
    this.minChars = minChars;
    this.maxChars = maxChars;
    this.onSentence = onSentence || (() => {});
    this.buf = '';
  }

  addText(text) {
    this.buf += text;
    this._extract();
  }

  flush() {
    const cleaned = cleanForTts(this.buf);
    if (cleaned) this.onSentence(cleaned, { isContinuation: false });
    this.buf = '';
  }

  _extract() {
    let searchStart = 0;
    while (true) {
      SENTENCE_END.lastIndex = searchStart;
      const match = SENTENCE_END.exec(this.buf);
      if (!match) break;

      const pos = match.index + match[0].length;
      const dotPos = match.index;
      const latinPunct = match[1];
      const cjkPunct = match[2];

      if (latinPunct === '.') {
        if (isAbbreviation(this.buf.slice(0, dotPos))) { searchStart = pos; continue; }
        if (isNumberContext(this.buf, dotPos)) { searchStart = pos; continue; }
      }

      const candidate = this.buf.slice(0, pos).trim();
      const cleaned = cleanForTts(candidate);
      // CJK/Japanese sentences carry 2-3x more syllables per character than Latin
      const effectiveMin = cjkPunct || CJK_KANA_RE.test(cleaned) ? Math.min(this.minChars, 6) : this.minChars;

      if (cleaned.length >= effectiveMin) {
        this.onSentence(cleaned, { isContinuation: false });
        this.buf = this.buf.slice(pos);
        searchStart = 0;
      } else {
        searchStart = pos;
      }
    }

    // Force-split long buffers at natural punctuation before falling back to space
    if (this.buf.length >= this.maxChars) {
      let splitPos = -1;
      const delims = ['。', '！', '？', '；', '、', '，', '. ', '! ', '? ', '; ', ', ', ' — ', ' - '];
      const effMin = CJK_KANA_RE.test(this.buf) ? Math.min(this.minChars, 6) : this.minChars;
      for (const delim of delims) {
        const idx = this.buf.lastIndexOf(delim, this.maxChars);
        if (idx >= effMin) {
          splitPos = idx + delim.length;
          break;
        }
      }
      if (splitPos < 0) {
        const idx = this.buf.lastIndexOf(' ', this.maxChars);
        splitPos = idx > effMin ? idx + 1 : this.maxChars;
      }

      const cleaned = cleanForTts(this.buf.slice(0, splitPos));
      const rest = this.buf.slice(splitPos);
      const endsWithSentencePunct = /[.!?;:。！？；：]\s*$/.test(cleaned);
      if (cleaned) {
        // P2-F05: Mark mid-sentence force splits as continuation so downstream uses 14 ms crossfade (no 300 ms dead gap)
        this.onSentence(cleaned, { isContinuation: !endsWithSentencePunct && rest.trim().length > 0 });
      }
      this.buf = rest;
    }
  }
}
