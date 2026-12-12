/**
 * ArboTTS Paradee-8M Bilingual (Indonesian & English) G2P Engine (v3.5 — Pruned & Clean)
 * Zero-dependency client-side ES module for Kokoro/Paradee IPA phonemization,
 * Indonesian pepet/taling resolution, and full numeric/decimal/percent spelling.
 */

import { EN_LEXICON } from "./en_dict.js";

export const KNOWN_TALING = new Set([
  "bebek", "meja", "sore", "capek", "sate", "tempe", "lele", "tante",
  "nenek", "kakek", "kolega", "model", "modern", "konser", "paket", "tiket",
  "presiden", "hotel", "kafe", "periode", "tema", "teks", "pesta", "desa",
  "daerah", "merah", "lewat", "pena", "belok", "tenda", "level", "elemen",
  "kue", "kode", "mode", "ide", "tape", "toge", "onde", "bemo"
]);

export const PARADEE_PEPET_PREFIXES = ["ber", "bel", "be", "men", "mem", "meng", "me", "per", "pel", "pe", "ter", "te", "se", "ke"];

export function detectLang(text) {
  const words = text.toLowerCase().match(/\b[a-zA-Z]+\b/g);
  if (!words || words.length === 0) return "id";
  const enMarkers = new Set(["the", "is", "are", "this", "that", "and", "to", "of", "in", "for", "with", "welcome", "good", "morning", "hello", "we", "you", "have", "a", "an"]);
  const idMarkers = new Set(["yang", "dan", "di", "ke", "dari", "ini", "itu", "untuk", "pada", "dengan", "adalah", "selamat", "pagi", "hari", "bisa", "akan", "sudah"]);
  let enHits = 0;
  let idHits = 0;
  for (const w of words) {
    if (enMarkers.has(w)) enHits++;
    if (idMarkers.has(w)) idHits++;
  }
  return enHits > idHits ? "en" : "id";
}

const PEPET_ROOTS = new Set([
  "dengan", "penuh", "beli", "membeli", "dibeli", "pembeli", "pembelian",
  "beri", "memberi", "diberi", "pemberian", "temu", "bertemu", "menemui",
  "kenal", "mengenal", "dikenal", "terkenal", "pegang", "memegang", "dipegang",
  "tekan", "menekan", "ditekan", "tekanan", "renang", "berenang", "perenang",
  "senin", "selasa", "kemarin", "sebentar", "sekarang", "selamat", "semoga",
  "selalu", "semua", "seperti", "sedang", "sendiri", "sembilan", "sepuluh",
  "sebelas", "seratus", "seribu", "sedikit", "tersebut", "pemerintah", "negeri",
  "beras", "kera", "tepi", "teman", "lezat", "dekat", "besar", "cepat",
  "tepat", "berat", "lebat", "tebal", "gelap", "terang", "tenang", "senang",
  "selat", "tepuk", "remuk", "belut", "semut", "leher", "lemah", "kering",
  "keluar", "kembali", "kertas", "kepala", "kelapa", "keluarga", "belum",
  "benar", "benci", "benda", "bengkok", "bentak", "bentang", "bentuk",
  "berani", "berapa", "berkas", "berkat", "bersih", "betul", "cegah",
  "cekik", "celaka", "celana", "cemburu", "cemas", "cengkeram", "cerah",
  "cerita", "cermat", "cermin", "derajat", "deras", "derita", "dermaga",
  "gedung", "geli", "gempa", "gemetar", "gerak", "geram", "gerbang", "gereja",
  "gertak", "hela", "hembus", "hening", "hentak", "henti", "jelajah",
  "jelas", "jelita", "jemput", "jemur", "jendela", "jenderal", "jengkal",
  "jengkel", "jerapah", "jerat", "jerit", "jeruk", "kelabu", "kelasi",
  "kelelawar", "keledai", "kelinci", "kelompok", "keluh", "kemari", "kemarau",
  "kemas", "kembang", "kembar", "kempa", "kempis", "kemudi", "kendali",
  "kendaraan", "kendur", "kental", "kentang", "kentut", "kenyal", "kenyang",
  "kepada", "kepal", "keping", "kepiting", "kepul", "kerak", "keramas",
  "keranjang", "kerbau", "kerikil", "keringat", "keripik", "keris", "keriting",
  "kerudung", "kerumun", "kesal", "kesan", "kesatria", "ketam", "ketat",
  "ketemu", "ketik", "ketika", "ketua", "ketuk", "ketupat", "lebah", "lebam",
  "lebar", "lebih", "lecut", "ledak", "lega", "legam", "lekat", "lekuk", "lelah",
  "lelaki", "leluasa", "lemak", "lemari", "lembab", "lembar", "lembut",
  "lempeng", "lencana", "lengah", "lengan", "lengkap", "lengkung", "lenyap",
  "lepas", "lereng", "lesu", "letak", "letup", "letus", "medan", "megah",
  "melati", "melarat", "menara", "mendarat", "menit", "mentah", "menteri",
  "merak", "merang", "merpati", "mesin", "meski", "mesra", "mewah",
  "neraka", "pedang", "pedas", "pedati", "peduli", "pegawai", "pekan",
  "pelan", "pelangi", "pelat", "pelatuk", "pelopor", "peluit", "peluk", "peluru",
  "pematang", "pemeo", "penat", "pendek", "pendekar", "pendeta", "pengantin",
  "penjara", "perahu", "perak", "perang", "perangkap", "perban", "perca",
  "percaya", "percik", "perdana", "perempuan", "pergi", "perih", "periksa",
  "perintah", "peristiwa", "perkara", "perkasa", "perlahan", "perlu",
  "permaisuri", "pernah", "perosot", "persen", "persis", "pertama", "pertiwi",
  "perut", "pesan", "pesantren", "pesat", "pesona", "petak", "petang", "petani",
  "peti", "petik", "petir", "petualang", "petunjuk", "rebah", "rebung", "rebus",
  "reda", "redam", "redup", "regan", "regang", "regu", "rehat", "rejam", "rekat",
  "rela", "relung", "remang", "remas", "remeh", "rempah", "remuk", "rencana",
  "rendah", "rendam", "rendang", "renggut", "renik", "rentan", "rentang",
  "renten", "renung", "repot", "resah", "resap", "resmi", "rezeki", "sebab",
  "sebal", "sebat", "sebelah", "seberang", "sebut", "sedap", "sedih", "sedot",
  "seduh", "segala", "segan", "segar", "segel", "segera", "segi", "seharga",
  "sehat", "sejak", "sejarah", "sejati", "sejengkal", "sejuk", "sekali",
  "sekat", "sekedar", "sekeliling", "sekejap", "sekolah", "sekoteng", "sekrup",
  "sela", "selada", "selam", "selang", "selaput", "selatan", "selempang",
  "selendang", "selenggara", "selesai", "selidik", "selimut", "selip",
  "selisih", "selokan", "selongsong", "seloroh", "seluler", "selundup", "seluruh",
  "semak", "semalam", "semangat", "semangka", "semarak", "semat", "sembah",
  "sembelih", "sembelit", "semberani", "semboyan", "sembuh", "sembunyi",
  "sembur", "semen", "semena", "semenanjung", "sementara", "semerbak", "semesta",
  "semi", "semir", "semprot", "sempurna", "semrawut", "senam", "senapan",
  "senat", "senda", "sendang", "sendu", "sengaja", "sengat", "senggol",
  "sengit", "sengketa", "seni", "seniman", "senja", "senjata", "sentak",
  "sentil", "sentimen", "sentosa", "sentra", "sentuh", "senyap", "senyum",
  "sepak", "sepakat", "sepanjang", "sepantun", "separuh", "sepat", "sepatu",
  "sepi", "sepoi", "seragam", "serah", "serai", "serak", "seram", "serambi",
  "serang", "serap", "serat", "serba", "serbak", "serban", "serbuan", "serbuk",
  "serdadu", "serentak", "sergap", "seri", "serikat", "sering", "serius",
  "serpih", "serta", "seru", "seruling", "sesak", "sesal", "sesap", "sesar",
  "sesat", "setan", "setara", "setia", "setiap", "setir", "setrika", "setrum",
  "setuju", "tebak", "tebang", "tebas", "tebat", "tebing", "tebu", "tebus",
  "teduh", "tegah", "tegar", "tegun", "tegur", "teka", "tekad", "tekat",
  "tekik", "teko", "tekuk", "tekur", "telaah", "teladan", "telaga", "telah",
  "telanjang", "telanjur", "telantar", "telap", "telapak", "telaten", "teliti",
  "telor", "teluk", "telungkup", "telunjuk", "telur", "tembaga", "tembak",
  "tembakau", "tembam", "tembelang", "tembereh", "tembereng", "tembesu",
  "tembiang", "tembikar", "tembilang", "tembuni", "tembus", "tempa", "tempat",
  "tempawan", "tempayan", "tempeh", "tempel", "temperamen", "tempias",
  "tempik", "tempo", "tempuh", "tempur", "tempurung", "tenaga", "tengadah",
  "tengger", "tengik", "tengkar", "tengking", "tengkorak", "tengku",
  "tengkulak", "tengkuk", "tengkurap", "tengok", "tengsin", "tengu", "tenis",
  "tentamen", "tentang", "tentara", "tenteng", "tenteram", "tentu", "tenun",
  "tenung", "tepak", "tepam", "tepas", "tepaut", "tepekur", "tepis", "tepung",
  "teraju", "terak", "teral", "terali", "teram", "teran", "terap", "terapung",
  "teras", "terasi", "teratai", "terawang", "terba", "terbis", "terbus", "teri",
  "teriak", "terik", "terka", "terkam", "terkapar", "terkup", "terlak",
  "terlanjur", "terlentang", "terma", "terman", "termangu", "termas", "terpa",
  "terpas", "terpaan", "terpekur", "terpencil", "terpelanting", "terpeluk",
  "terpening", "terperanjat", "terperosok", "terpesona", "terpincut", "terpuk",
  "terputus", "tersangka", "tersaput", "terselip", "tersengal", "tersenyum",
  "terserah", "tersesat", "tersiksa", "tersinggung", "tersungkur", "tertata",
  "terung", "teruntum", "terup", "terus", "tetak", "tetal", "tetampah",
  "tetamu", "tetangga", "tetap", "tetapi", "tetas", "tetes", "tetiba", "tetirah"
]);

const UNITS = ["nol", "satu", "dua", "tiga", "empat", "lima", "enam", "tujuh", "delapan", "sembilan"];
const SCALES = [
  [1_000_000_000, "miliar"],
  [1_000_000, "juta"],
  [1_000, "ribu"],
];

/**
 * Spells a non-negative integer in Indonesian words.
 */
export function spellNumber(value) {
  if (value < 0) return [String(value)];
  if (value < 10) return [UNITS[value]];
  if (value < 20) {
    if (value === 10) return ["sepuluh"];
    if (value === 11) return ["sebelas"];
    return [UNITS[value - 10], "belas"];
  }
  if (value < 100) {
    const tens = Math.floor(value / 10);
    const unit = value % 10;
    const words = [UNITS[tens], "puluh"];
    if (unit > 0) words.push(UNITS[unit]);
    return words;
  }
  if (value < 1000) {
    const hundreds = Math.floor(value / 100);
    const rest = value % 100;
    const words = hundreds === 1 ? ["seratus"] : [UNITS[hundreds], "ratus"];
    if (rest > 0) words.push(...spellNumber(rest));
    return words;
  }
  for (const [scale, name] of SCALES) {
    if (value >= scale) {
      const count = Math.floor(value / scale);
      const rest = value % scale;
      let words;
      if (count === 1 && name === "ribu") {
        words = ["seribu"];
      } else {
        words = [...spellNumber(count), name];
      }
      if (rest > 0) words.push(...spellNumber(rest));
      return words;
    }
  }
  return String(value).split("").map((d) => UNITS[parseInt(d, 10)]);
}

const EN_NUM_ONES = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"
];
const EN_NUM_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

/**
 * Spell an integer number in English words.
 */
export function spellNumberEn(n) {
  if (n < 0) return ["minus", ...spellNumberEn(-n)];
  if (n < 20) return [EN_NUM_ONES[n]];
  if (n < 100) {
    const rem = n % 10;
    return rem === 0 ? [EN_NUM_TENS[Math.floor(n / 10)]] : [EN_NUM_TENS[Math.floor(n / 10)], EN_NUM_ONES[rem]];
  }
  if (n < 1000) {
    const h = Math.floor(n / 100);
    const rem = n % 100;
    const res = [EN_NUM_ONES[h], "hundred"];
    if (rem > 0) res.push(...spellNumberEn(rem));
    return res;
  }
  if (n < 1_000_000) {
    const th = Math.floor(n / 1000);
    const rem = n % 1000;
    const res = [...spellNumberEn(th), "thousand"];
    if (rem > 0) res.push(...spellNumberEn(rem));
    return res;
  }
  if (n < 1_000_000_000) {
    const m = Math.floor(n / 1_000_000);
    const rem = n % 1_000_000;
    const res = [...spellNumberEn(m), "million"];
    if (rem > 0) res.push(...spellNumberEn(rem));
    return res;
  }
  if (n <= 999_999_999_999) {
    const b = Math.floor(n / 1_000_000_000);
    const rem = n % 1_000_000_000;
    const res = [...spellNumberEn(b), "billion"];
    if (rem > 0) res.push(...spellNumberEn(rem));
    return res;
  }
  return String(n).split("").map((d) => EN_NUM_ONES[parseInt(d, 10)] || d);
}

/**
 * Convert an English word into IPA string using lexicon or rule-based fallback.
 */
export function englishWordToIpa(word) {
  const w = word.toLowerCase().trim();
  if (!w) return "";
  if (EN_LEXICON[w]) return EN_LEXICON[w];

  // P2-F06: Single-pass left-to-right scan prevents chained vowel replacements from corrupting
  // IPA diphthongs that contain Latin letters (e.g. oa->oʊ, ai/ay->eɪ, igh->aɪ).
  const RULES = [
    ["cious", "ʃəs", true],
    ["tious", "ʃəs", true],
    ["tion", "ʃən", true],
    ["sion", "ʒən", true],
    ["ing", "ɪŋ", true],
    ["igh", "aɪ", false],
    ["ed", "d", true],
    ["th", "θ", false],
    ["sh", "ʃ", false],
    ["ch", "tʃ", false],
    ["ph", "f", false],
    ["ee", "iː", false],
    ["oo", "uː", false],
    ["ea", "iː", false],
    ["oa", "oʊ", false],
    ["ai", "eɪ", false],
    ["ay", "eɪ", false],
    ["qu", "kw", false],
  ];
  const SINGLE = { c: "k", g: "ɡ", r: "ɹ", a: "æ", e: "ɛ", i: "ɪ", o: "ɒ", u: "ʌ" };
  let out = "";
  let i = 0;
  while (i < w.length) {
    let matched = false;
    for (const [pat, repl, endOnly] of RULES) {
      if (w.startsWith(pat, i) && (!endOnly || i + pat.length === w.length)) {
        out += repl;
        i += pat.length;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    const ch = w[i];
    if (ch === "c" && i + 1 < w.length && "eiy".includes(w[i + 1])) {
      out += "s";
    } else {
      out += SINGLE[ch] || ch;
    }
    i++;
  }
  return out;
}

/**
 * Resolve pepet vs taling for Paradee Indonesian G2P.
 */
export function resolvePepet(w) {
  const wLower = w.toLowerCase();
  if (KNOWN_TALING.has(wLower)) {
    return wLower;
  }
  if (PEPET_ROOTS.has(wLower)) {
    const chars = Array.from(wLower);
    const vowelIndices = [];
    for (let i = 0; i < chars.length; i++) {
      if ("aeiou".includes(chars[i])) vowelIndices.push(i);
    }
    if (vowelIndices.length >= 2) {
      const penultIdx = vowelIndices[vowelIndices.length - 2];
      if (chars[penultIdx] === "e") chars[penultIdx] = "ə";
    } else if (vowelIndices.length === 1 && chars[vowelIndices[0]] === "e") {
      chars[vowelIndices[0]] = "ə";
    }
    return chars.join("");
  }

  for (const pfx of PARADEE_PEPET_PREFIXES) {
    if (wLower.startsWith(pfx) && wLower.length > pfx.length + 2) {
      const root = wLower.slice(pfx.length);
      const pfxPepet = pfx.replace(/e/g, "ə");
      return pfxPepet + resolvePepet(root);
    }
  }

  const chars = Array.from(wLower);
  const vowelIndices = [];
  for (let i = 0; i < chars.length; i++) {
    if ("aeiou".includes(chars[i])) vowelIndices.push(i);
  }
  if (vowelIndices.length >= 2) {
    const penult = vowelIndices[vowelIndices.length - 2];
    if (chars[penult] === "e") chars[penult] = "ə";
  }
  return chars.join("");
}

/**
 * Convert Indonesian word to Kokoro/Paradee-compatible IPA.
 */
export function wordToIdIpa(w) {
  let wLower = resolvePepet(w);
  if (wLower.endsWith("k") && wLower.length > 2) {
    wLower = wLower.slice(0, -1) + "ʔ";
  }
  wLower = wLower
    .replace(/ng/g, "ŋ")
    .replace(/ny/g, "ɲ")
    .replace(/sy/g, "ʃ")
    .replace(/kh/g, "x")
    .replace(/ai/g, "aj")
    .replace(/au/g, "aw")
    .replace(/oi/g, "oj");

  const mapping = {
    c: "tʃ",
    j: "dʒ",
    y: "j",
    g: "ɡ",
  };
  const res = [];
  for (const ch of wLower) {
    res.push(mapping[ch] || ch);
  }
  return res.join("");
}

function spellNumericTokenId(raw) {
  // Strip Indonesian thousand dots (e.g. 1.500 -> 1500, 1.000.000 -> 1000000)
  const clean = /^\d{1,3}(\.\d{3})+$/.test(raw) ? raw.replace(/\./g, "") : raw;
  const decMatch = clean.match(/^(\d+)[,.](\d+)$/);
  if (decMatch) {
    const intPart = parseInt(decMatch[1], 10);
    const intWords = Number.isSafeInteger(intPart) && intPart <= 999_999_999_999
      ? spellNumber(intPart)
      : decMatch[1].split("").map((d) => UNITS[parseInt(d, 10)]);
    const fracWords = decMatch[2].split("").map((d) => UNITS[parseInt(d, 10)]);
    return [...intWords, "koma", ...fracWords];
  }
  const numVal = parseInt(clean, 10);
  if (Number.isSafeInteger(numVal) && numVal >= 0 && numVal <= 999_999_999_999) {
    return spellNumber(numVal);
  }
  return clean.split("").map((d) => UNITS[parseInt(d, 10)] || d);
}

function spellNumericTokenEn(raw) {
  const clean = /^\d{1,3}(,\d{3})+$/.test(raw) ? raw.replace(/,/g, "") : raw;
  const decMatch = clean.match(/^(\d+)\.(\d+)$/);
  if (decMatch) {
    const intPart = parseInt(decMatch[1], 10);
    const intWords = Number.isSafeInteger(intPart) && intPart <= 999_999_999_999
      ? spellNumberEn(intPart)
      : decMatch[1].split("").map((d) => EN_NUM_ONES[parseInt(d, 10)]);
    const fracWords = decMatch[2].split("").map((d) => EN_NUM_ONES[parseInt(d, 10)]);
    return [...intWords, "point", ...fracWords];
  }
  const numVal = parseInt(clean, 10);
  if (Number.isSafeInteger(numVal) && numVal >= 0 && numVal <= 999_999_999_999) {
    return spellNumberEn(numVal);
  }
  return clean.split("").map((d) => EN_NUM_ONES[parseInt(d, 10)] || d);
}

/**
 * Convert full Indonesian text to Kokoro/Paradee IPA string (BUG-05: spells numbers, decimals & %).
 */
export function textToIdIpa(text) {
  text = text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const tokens = text.match(/\d{1,3}(?:\.\d{3})+|\d+[,.]\d+|\d+|%|[A-Za-zÀ-ÿ']+|[.,!?;:\-—–]/g) || [];
  const out = [];
  for (const t of tokens) {
    if (/^[.,!?;:\-—–]$/.test(t)) {
      out.push(t);
    } else if (t === "%") {
      out.push(wordToIdIpa("persen"));
    } else if (/^\d/.test(t)) {
      for (const w of spellNumericTokenId(t)) out.push(wordToIdIpa(w));
    } else {
      out.push(wordToIdIpa(t));
    }
  }
  let res = out.join(" ");
  res = res.replace(/\s+([.,!?;:\-—–])/g, "$1");
  return res;
}

/**
 * Convert full English text to Kokoro/Paradee IPA string (BUG-05: spells numbers, decimals & %).
 */
export function textToEnIpa(text) {
  text = text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const tokens = text.match(/\d{1,3}(?:,\d{3})+|\d+\.\d+|\d+|%|[A-Za-z']+|[.,!?;:\-—–]/g) || [];
  const out = [];
  for (const t of tokens) {
    if (/^[.,!?;:\-—–]$/.test(t)) {
      out.push(t);
    } else if (t === "%") {
      out.push(EN_LEXICON["percent"] || englishWordToIpa("percent"));
    } else if (/^\d/.test(t)) {
      for (const w of spellNumericTokenEn(t)) {
        const lw = w.toLowerCase();
        out.push(EN_LEXICON[lw] || englishWordToIpa(lw));
      }
    } else {
      const w = t.toLowerCase();
      out.push(EN_LEXICON[w] || englishWordToIpa(w));
    }
  }
  let res = out.join(" ");
  res = res.replace(/\s+([.,!?;:\-—–])/g, "$1");
  return res;
}

/**
 * Convert text into Paradee-8M token IDs and IPA string.
 * @param {string} text - Input text
 * @param {Record<string, number>} vocab - Mapping from IPA character to token ID
 * @param {string} lang - 'id', 'en', or 'auto'
 */
export function textToParadeeTokens(text, vocab, lang = "id") {
  const targetLang = lang.toLowerCase() === "auto" ? detectLang(text) : lang.toLowerCase();
  const ipa = targetLang.startsWith("en") ? textToEnIpa(text) : textToIdIpa(text);

  const tokens = [];
  for (const c of ipa) {
    if (vocab[c] !== undefined) {
      tokens.push(vocab[c]);
    }
  }

  // Input IDs framed with 0 at start and end: [0, ...tokens, 0]
  const inputIds = new BigInt64Array(tokens.length + 2);
  inputIds[0] = 0n;
  for (let i = 0; i < tokens.length; i++) {
    inputIds[i + 1] = BigInt(tokens[i]);
  }
  inputIds[tokens.length + 1] = 0n;

  return { ipa, inputIds, tokens, lang: targetLang };
}

