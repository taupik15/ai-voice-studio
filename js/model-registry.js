/**
 * Model Component Registry (Phase 1 — Model Manager V2)
 * Single source of truth for all managed AI model components, file layouts per
 * backend, storage targets, dependencies, licenses, and standardized 11 states.
 *
 * Principle: Download != Install Runtime != Load Model != Generate Audio
 */

export const HF_OMNIVOICE_BASE = 'https://huggingface.co/Gigsu/vocoloco-onnx/resolve/main';

// Verified upstream revision references (QA-02):
// - Commit `0cf41e88c9b3c594babf64a6dd613196c98b4900` (2026-04-09) contains the 13 root ONNX + tokenizer files ONLY
//   (no `engine/` directory exists at that commit).
// - WebGPU `engine/` files were added in commits `8d4a598` & `e433c9e`; latest verified `main` is `2c301ff`.
export const UPSTREAM_REVISIONS = {
  HF_VOCOLOCO_ROOT_ONNX: '0cf41e88c9b3c594babf64a6dd613196c98b4900',
  HF_VOCOLOCO_MAIN: '2c301ff',
  ARBO_MAIN: 'main',
};

/**
 * Official Hugging Face Xet/LFS SHA-256 pointers verified verbatim from
 * https://huggingface.co/Gigsu/vocoloco-onnx/blob/main/<shard> (commit 0cf41e8 / main 2c301ff).
 * Unknown/new dynamic shards NOT in this map default to `sha256: null` (`checksum_unavailable`).
 */
export const OMNIVOICE_DYNAMIC_SHARDS = {
  'omnivoice-main.onnx_data_00': {
    sha256: 'd91f303a39a137f3fcf8bfe5001e2c0bff6a94f6a64caa7184841423b76787f9',
    expectedMinBytes: 600000000,
    revision: UPSTREAM_REVISIONS.HF_VOCOLOCO_ROOT_ONNX,
  },
  'omnivoice-main.onnx_data_01': {
    sha256: '07aae92a349055ca40388e07b383fcbfc3020762ba983abe884299ad539a948f',
    expectedMinBytes: 500000000,
    revision: UPSTREAM_REVISIONS.HF_VOCOLOCO_ROOT_ONNX,
  },
  'omnivoice-main.onnx_data_02': {
    sha256: 'a2858726c56749de3e1a1f5180267641275668e55ff685f30b790a995649f426',
    expectedMinBytes: 500000000,
    revision: UPSTREAM_REVISIONS.HF_VOCOLOCO_ROOT_ONNX,
  },
  'omnivoice-main.onnx_data_03': {
    sha256: 'd0c4a8772b6c76914d05929fe28d0d59b562baafaef32b953845a1402042ddf9',
    expectedMinBytes: 500000000,
    revision: UPSTREAM_REVISIONS.HF_VOCOLOCO_ROOT_ONNX,
  },
  'omnivoice-main.onnx_data_04': {
    sha256: '77ab213e97b72b08388f6c06bb12c0eb9a00a49df0850d3e6cf665fb58b37fda',
    expectedMinBytes: 250000000,
    revision: UPSTREAM_REVISIONS.HF_VOCOLOCO_ROOT_ONNX,
  },
};

export const CACHE_NAMES = {
  OMNIVOICE: 'omnivoice-models-v1',
  TOKENIZER: 'vocoloco-tokenizer-v1',
  ASR: 'vocoloco-asr-v2',
  MANIFESTS: 'ai-voice-studio-manifests-v2',
};

export const IDB_MODEL_DB = 'AIVoiceStudio_Models_v1';
export const IDB_FILE_STORE = 'files';
export const IDB_META_STORE = 'meta';

/** Standardized 11 states required by Model Manager V2 (Phase 7) */
export const MODEL_STATUS = {
  NOT_DOWNLOADED: 'not_downloaded',
  DOWNLOADING: 'downloading',
  PARTIAL: 'partial',
  STORED: 'stored',
  VERIFYING: 'verifying',
  READY: 'ready',
  LOADING: 'loading',
  ACTIVE: 'active',
  INCOMPATIBLE: 'incompatible',
  INCOMPLETE: 'incomplete',
  FAILED: 'failed',
};

export const STATUS_META = {
  [MODEL_STATUS.NOT_DOWNLOADED]: { label: 'Belum Diunduh', badgeClass: '' },
  [MODEL_STATUS.DOWNLOADING]: { label: 'Mengunduh', badgeClass: 'accent' },
  [MODEL_STATUS.PARTIAL]: { label: 'Unduhan Sebagian', badgeClass: 'amber' },
  [MODEL_STATUS.STORED]: { label: 'Tersimpan di Browser', badgeClass: 'accent' },
  [MODEL_STATUS.VERIFYING]: { label: 'Memverifikasi', badgeClass: 'accent' },
  [MODEL_STATUS.READY]: { label: 'Siap Digunakan', badgeClass: 'green' },
  [MODEL_STATUS.LOADING]: { label: 'Memuat ke RAM/GPU', badgeClass: 'accent' },
  [MODEL_STATUS.ACTIVE]: { label: 'Aktif', badgeClass: 'green' },
  [MODEL_STATUS.INCOMPATIBLE]: { label: 'Tidak Kompatibel', badgeClass: 'red' },
  [MODEL_STATUS.INCOMPLETE]: { label: 'Penyimpanan Tidak Lengkap', badgeClass: 'amber' },
  [MODEL_STATUS.FAILED]: { label: 'Gagal', badgeClass: 'red' },
};

/** Standardized per-file integrity states (QA-02: never mislabel size-only checks as SHA-256 verified). */
export const INTEGRITY_STATUS = {
  SHA256_VERIFIED: 'sha256_verified',
  SIZE_STRUCTURE_VALID: 'size_structure_valid',
  SHA256_MISMATCH: 'sha256_mismatch',
  CHECKSUM_UNAVAILABLE: 'checksum_unavailable',
  INCOMPLETE: 'incomplete',
  CORRUPTED: 'corrupted',
};

/**
 * Component definitions (exact 4 managed components; Acoustic Fast shares arbo-paradee-8m).
 */
export const MODEL_CATALOG = [
  {
    id: 'arbo-paradee-8m',
    engine: 'arbo',
    category: 'TTS & Acoustic Fast Cloning',
    name: 'ArboTTS Fast (Paradee-8M INT8)',
    shortName: 'ArboTTS Fast',
    version: '1.0-int8',
    badge: 'Direkomendasikan • Ringan',
    optional: false,
    estimatedBytes: 9039345,
    sizeLabel: '~9 MB',
    supportedBackends: ['wasm-simd'],
    storageFormat: 'IndexedDB',
    languages: ['Indonesia', 'Inggris'],
    dependencies: [],
    usedBy: ['TTS (ArboTTS Fast)', 'Voice Cloning (Acoustic Fast + DSP)'],
    license: 'Open Source (ArboTTS / Paradee-8M)',
    sourceLabel: 'jsDelivr / GitHub (ARBO-TEAM/arbotts-demo)',
    upstreamRepo: 'ARBO-TEAM/arbotts-demo',
    upstreamRevision: UPSTREAM_REVISIONS.ARBO_MAIN,
    description:
      'Model TTS INT8 super ringan untuk Bahasa Indonesia & Inggris. Dipakai bersama oleh TTS ArboTTS dan Voice Cloning Acoustic Fast (DSP) tanpa duplikasi model.',
    files: [
      {
        id: 'arbo_paradee_8m.onnx',
        name: 'arbo_paradee_8m.onnx',
        kind: 'onnx',
        storage: 'idb',
        expectedMinBytes: 8500000,
        expectedBytes: 9035000,
        sha256: null, // Belum dipin: tunggu verifikasi hash resmi dari commit terkunci ARBO-TEAM/arbotts-demo
        urls: [
          'https://cdn.jsdelivr.net/gh/ARBO-TEAM/arbotts-demo@main/models/arbo_paradee_8m.onnx',
          'https://raw.githubusercontent.com/ARBO-TEAM/arbotts-demo/main/models/arbo_paradee_8m.onnx',
        ],
      },
      {
        id: 'arbo_vocab.json',
        name: 'vocab.json',
        kind: 'json',
        jsonType: 'arbo-vocab',
        storage: 'idb',
        expectedMinBytes: 500,
        expectedBytes: 4345,
        sha256: null, // Belum dipin: tunggu verifikasi hash resmi dari commit terkunci ARBO-TEAM/arbotts-demo
        urls: [
          'https://cdn.jsdelivr.net/gh/ARBO-TEAM/arbotts-demo@main/models/vocab.json',
          'https://raw.githubusercontent.com/ARBO-TEAM/arbotts-demo/main/models/vocab.json',
        ],
      },
    ],
  },
  {
    id: 'omnivoice-core',
    engine: 'omnivoice',
    category: 'TTS Multilingual & Neural Clone Synthesis',
    name: 'OmniVoice Pro (Multilingual)',
    shortName: 'OmniVoice Pro',
    version: '1.0-vocoloco',
    badge: 'WebGPU f16 • Multilingual',
    optional: false,
    estimatedBytes: 1255000000,
    sizeLabel: '~1.2 GB',
    supportedBackends: ['webgpu-f16', 'onnx-webgpu', 'onnx-wasm'],
    storageFormat: 'OPFS / Cache API',
    languages: ['Indonesia', 'Inggris', 'Melayu', 'Jepang', 'Mandarin', 'Spanyol', 'Prancis', 'Hindi', 'Auto'],
    dependencies: [],
    usedBy: ['TTS (OmniVoice Pro)', 'Sintesis Profil Neural Zero-Shot'],
    license: 'CC BY-NC (Non-Komersial) + Boson Higgs Audio 2 + Apache 2.0 Tokenizer',
    sourceLabel: 'Hugging Face (Gigsu/vocoloco-onnx)',
    upstreamRepo: 'Gigsu/vocoloco-onnx',
    upstreamRevision: UPSTREAM_REVISIONS.HF_VOCOLOCO_MAIN,
    hfBase: HF_OMNIVOICE_BASE,
    description:
      'Model TTS neural diffusion multilingual & decoder audio. Paket file dipilih otomatis sesuai backend perangkat (WebGPU f16 atau ONNX desktop).',
    packages: {
      'webgpu-f16': [
        {
          id: 'omnivoice-config.json',
          name: 'omnivoice-config.json',
          url: `${HF_OMNIVOICE_BASE}/omnivoice-config.json`,
          kind: 'json',
          jsonType: 'omnivoice-config',
          storage: 'manifest-cache',
          cacheName: CACHE_NAMES.MANIFESTS,
          expectedMinBytes: 100,
          sha256: null,
        },
        {
          id: 'tokenizer.json',
          name: 'tokenizer.json',
          url: `${HF_OMNIVOICE_BASE}/tokenizer.json`,
          kind: 'json',
          jsonType: 'qwen2-tokenizer',
          storage: 'cache',
          cacheName: CACHE_NAMES.TOKENIZER,
          expectedMinBytes: 1000000,
          revision: UPSTREAM_REVISIONS.HF_VOCOLOCO_ROOT_ONNX,
          sha256: '408f669b7e2b045fdf54201d815bd364e6667dbd845115da81239c40bc6dcfd1',
        },
        {
          id: 'engine/omnivoice-f16.json',
          name: 'engine/omnivoice-f16.json',
          url: `${HF_OMNIVOICE_BASE}/engine/omnivoice-f16.json`,
          kind: 'json',
          jsonType: 'engine-manifest',
          storage: 'manifest-cache',
          cacheName: CACHE_NAMES.MANIFESTS,
          expectedMinBytes: 500,
          sha256: null,
        },
        {
          id: 'engine/decoder-f32.json',
          name: 'engine/decoder-f32.json',
          url: `${HF_OMNIVOICE_BASE}/engine/decoder-f32.json`,
          kind: 'json',
          jsonType: 'engine-manifest',
          storage: 'manifest-cache',
          cacheName: CACHE_NAMES.MANIFESTS,
          expectedMinBytes: 500,
          sha256: null,
        },
        {
          id: 'engine/omnivoice-f16.bin',
          name: 'engine/omnivoice-f16.bin',
          url: `${HF_OMNIVOICE_BASE}/engine/omnivoice-f16.bin`,
          kind: 'weights-bin',
          manifestFileId: 'engine/omnivoice-f16.json',
          storage: 'opfs-or-cache',
          cacheName: CACHE_NAMES.OMNIVOICE,
          expectedMinBytes: 400000000,
          sha256: null,
        },
        {
          id: 'engine/decoder-f32.bin',
          name: 'engine/decoder-f32.bin',
          url: `${HF_OMNIVOICE_BASE}/engine/decoder-f32.bin`,
          kind: 'weights-bin',
          manifestFileId: 'engine/decoder-f32.json',
          storage: 'opfs-or-cache',
          cacheName: CACHE_NAMES.OMNIVOICE,
          expectedMinBytes: 50000000,
          sha256: null,
        },
      ],
      onnx: [
        {
          id: 'omnivoice-config.json',
          name: 'omnivoice-config.json',
          url: `${HF_OMNIVOICE_BASE}/omnivoice-config.json`,
          kind: 'json',
          jsonType: 'omnivoice-config',
          storage: 'manifest-cache',
          cacheName: CACHE_NAMES.MANIFESTS,
          expectedMinBytes: 100,
          sha256: null,
        },
        {
          id: 'tokenizer.json',
          name: 'tokenizer.json',
          url: `${HF_OMNIVOICE_BASE}/tokenizer.json`,
          kind: 'json',
          jsonType: 'qwen2-tokenizer',
          storage: 'cache',
          cacheName: CACHE_NAMES.TOKENIZER,
          expectedMinBytes: 1000000,
          revision: UPSTREAM_REVISIONS.HF_VOCOLOCO_ROOT_ONNX,
          sha256: '408f669b7e2b045fdf54201d815bd364e6667dbd845115da81239c40bc6dcfd1',
        },
        {
          id: 'omnivoice-main-manifest.json',
          name: 'omnivoice-main-manifest.json',
          url: `${HF_OMNIVOICE_BASE}/omnivoice-main-manifest.json`,
          kind: 'json',
          jsonType: 'onnx-shard-list',
          storage: 'manifest-cache',
          cacheName: CACHE_NAMES.MANIFESTS,
          expectedMinBytes: 10,
          expandsShards: true,
          revision: UPSTREAM_REVISIONS.HF_VOCOLOCO_ROOT_ONNX,
          sha256: null,
        },
        {
          id: 'omnivoice-main-split.onnx',
          name: 'omnivoice-main-split.onnx',
          url: `${HF_OMNIVOICE_BASE}/omnivoice-main-split.onnx`,
          kind: 'onnx',
          storage: 'cache',
          cacheName: CACHE_NAMES.OMNIVOICE,
          expectedMinBytes: 10000,
          revision: UPSTREAM_REVISIONS.HF_VOCOLOCO_ROOT_ONNX,
          sha256: '659d29a18d911b4f6c16ca38cc85f1f4d8916bd4c570f4c4962d99c4a4703365',
        },
        {
          id: 'omnivoice-decoder.onnx',
          name: 'omnivoice-decoder.onnx',
          url: `${HF_OMNIVOICE_BASE}/omnivoice-decoder.onnx`,
          kind: 'onnx',
          storage: 'cache',
          cacheName: CACHE_NAMES.OMNIVOICE,
          expectedMinBytes: 10000000,
          revision: UPSTREAM_REVISIONS.HF_VOCOLOCO_ROOT_ONNX,
          sha256: '8dd3ee3803ef7008a889cabdb7918c5490effc60f9d6816fa15a1266c637c03b',
        },
      ],
    },
  },
  {
    id: 'higgs-audio-encoder',
    engine: 'encoder',
    category: 'Voice Cloning (Neural Encoder)',
    name: 'HiggsAudioV2 Voice Encoder',
    shortName: 'HiggsAudioV2 Encoder',
    version: '2.0-f32',
    badge: 'Cloning Zero-Shot • WebGPU',
    optional: true,
    estimatedBytes: 652000000,
    sizeLabel: '~622 MB',
    supportedBackends: ['webgpu-f16', 'onnx-webgpu', 'onnx-wasm'],
    storageFormat: 'OPFS / Cache API',
    languages: ['Multilingual (Audio Tokens)'],
    dependencies: [],
    recommendedWith: ['omnivoice-core'],
    usedBy: ['Voice Cloning (Neural Zero-Shot — Ekstraksi Embedding)'],
    license: 'Boson Higgs Audio 2 Community License',
    sourceLabel: 'Hugging Face (Gigsu/vocoloco-onnx)',
    upstreamRepo: 'Gigsu/vocoloco-onnx',
    upstreamRevision: UPSTREAM_REVISIONS.HF_VOCOLOCO_MAIN,
    hfBase: HF_OMNIVOICE_BASE,
    description:
      'Mengekstrak audio referensi 5–15 detik menjadi voice tokens secara mandiri di worker terpisah. Dapat diunduh & dihapus tanpa memengaruhi OmniVoice Core.',
    packages: {
      'webgpu-f16': [
        {
          id: 'engine/encoder-f32.json',
          name: 'engine/encoder-f32.json',
          url: `${HF_OMNIVOICE_BASE}/engine/encoder-f32.json`,
          kind: 'json',
          jsonType: 'engine-manifest',
          storage: 'manifest-cache',
          cacheName: CACHE_NAMES.MANIFESTS,
          expectedMinBytes: 500,
          sha256: null,
        },
        {
          id: 'engine/encoder-f32.bin',
          name: 'engine/encoder-f32.bin',
          url: `${HF_OMNIVOICE_BASE}/engine/encoder-f32.bin`,
          kind: 'weights-bin',
          manifestFileId: 'engine/encoder-f32.json',
          storage: 'opfs-or-cache',
          cacheName: CACHE_NAMES.OMNIVOICE,
          expectedMinBytes: 300000000,
          sha256: null,
        },
      ],
      onnx: [
        {
          id: 'omnivoice-encoder-fixed.onnx',
          name: 'omnivoice-encoder-fixed.onnx',
          url: `${HF_OMNIVOICE_BASE}/omnivoice-encoder-fixed.onnx`,
          kind: 'onnx',
          storage: 'cache',
          cacheName: CACHE_NAMES.OMNIVOICE,
          expectedMinBytes: 300000000,
          revision: UPSTREAM_REVISIONS.HF_VOCOLOCO_ROOT_ONNX,
          sha256: 'e6b492911cdec14af947bddc6723a866595641e5c240c7df76619ac22ee39ad0',
        },
      ],
    },
  },
  {
    id: 'whisper-large-v3-turbo',
    engine: 'asr',
    category: 'Auto-Transcription (Opsional)',
    name: 'Whisper Large-v3-Turbo',
    shortName: 'Whisper v3-Turbo',
    version: '3-turbo-i8',
    badge: 'Opsional • WebGPU f16',
    optional: true,
    estimatedBytes: 981000000,
    sizeLabel: '~936 MB',
    supportedBackends: ['webgpu-f16'],
    storageFormat: 'OPFS / Cache API',
    languages: ['~100 Bahasa (Auto-detect)'],
    dependencies: [],
    usedBy: ['Voice Cloning (Auto-Transkrip Opsional)'],
    license: 'MIT License (OpenAI Whisper)',
    sourceLabel: 'Hugging Face (Gigsu/vocoloco-onnx)',
    upstreamRepo: 'Gigsu/vocoloco-onnx',
    upstreamRevision: UPSTREAM_REVISIONS.HF_VOCOLOCO_MAIN,
    hfBase: HF_OMNIVOICE_BASE,
    description:
      'Transkripsi otomatis untuk audio referensi Voice Cloning. Sepenuhnya opsional — pengguna transkrip manual tidak perlu mengunduh komponen ini.',
    packages: {
      'webgpu-f16': [
        {
          id: 'engine/whisper-i8.json',
          name: 'engine/whisper-i8.json',
          url: `${HF_OMNIVOICE_BASE}/engine/whisper-i8.json`,
          kind: 'json',
          jsonType: 'engine-manifest',
          storage: 'manifest-cache',
          cacheName: CACHE_NAMES.MANIFESTS,
          expectedMinBytes: 500,
          sha256: null,
        },
        {
          id: 'engine/whisper-i8.bin',
          name: 'engine/whisper-i8.bin',
          url: `${HF_OMNIVOICE_BASE}/engine/whisper-i8.bin`,
          kind: 'weights-bin',
          manifestFileId: 'engine/whisper-i8.json',
          storage: 'opfs-or-cache',
          cacheName: CACHE_NAMES.ASR,
          expectedMinBytes: 400000000,
          sha256: null,
        },
      ],
    },
  },
];

export function getModelSpec(modelId) {
  return MODEL_CATALOG.find((m) => m.id === modelId) || null;
}

/**
 * Determine which backend package a component should use on the current device.
 * Never silently falls back to CPU ONNX on mobile/low-memory devices where the model cannot fit in RAM.
 */
export function resolveComponentBackend(modelId, capabilities) {
  const caps = capabilities || {};
  if (modelId === 'arbo-paradee-8m') {
    return {
      compatible: true,
      backend: caps.hasWasmSimd ? 'wasm-simd' : 'wasm',
      packageKey: 'idb',
      backendLabel: caps.hasWasmSimd ? 'WASM SIMD (CPU)' : 'WASM (CPU)',
      reason: null,
    };
  }

  if (modelId === 'omnivoice-core') {
    if (caps.canRunOmniVoiceWebGPU) {
      return {
        compatible: true,
        backend: 'webgpu-f16',
        packageKey: 'webgpu-f16',
        backendLabel: 'WebGPU (shader-f16)',
        reason: null,
      };
    }
    if (!caps.lowMemory) {
      return {
        compatible: true,
        backend: caps.hasWebGPU ? 'onnx-webgpu' : 'onnx-wasm',
        packageKey: 'onnx',
        backendLabel: caps.hasWebGPU ? 'ONNX Runtime (WebGPU)' : 'ONNX Runtime (WASM CPU)',
        reason: 'WebGPU shader-f16 tidak tersedia; menggunakan paket ONNX Desktop.',
      };
    }
    return {
      compatible: false,
      backend: 'none',
      packageKey: 'webgpu-f16',
      backendLabel: 'Butuh WebGPU shader-f16',
      reason:
        'Perangkat mobile ini belum mendukung WebGPU shader-f16. Fallback CPU ONNX tidak dapat dimuat di RAM HP.',
    };
  }

  if (modelId === 'higgs-audio-encoder') {
    if (caps.canRunOmniVoiceWebGPU) {
      return {
        compatible: true,
        backend: 'webgpu-f16',
        packageKey: 'webgpu-f16',
        backendLabel: 'WebGPU (shader-f16 Worker)',
        reason: null,
      };
    }
    if (!caps.lowMemory) {
      return {
        compatible: true,
        backend: caps.hasWebGPU ? 'onnx-webgpu' : 'onnx-wasm',
        packageKey: 'onnx',
        backendLabel: caps.hasWebGPU ? 'ONNX Encoder (WebGPU)' : 'ONNX Encoder (WASM CPU)',
        reason: 'WebGPU shader-f16 tidak tersedia; menggunakan paket ONNX Encoder Desktop.',
      };
    }
    return {
      compatible: false,
      backend: 'none',
      packageKey: 'webgpu-f16',
      backendLabel: 'Butuh WebGPU shader-f16',
      reason:
        'HiggsAudioV2 Voice Encoder di perangkat mobile membutuhkan WebGPU shader-f16. Gunakan Acoustic Fast (ArboTTS) di perangkat ini.',
    };
  }

  if (modelId === 'whisper-large-v3-turbo') {
    if (caps.canRunOmniVoiceWebGPU) {
      return {
        compatible: true,
        backend: 'webgpu-f16',
        packageKey: 'webgpu-f16',
        backendLabel: 'WebGPU (shader-f16)',
        reason: null,
      };
    }
    return {
      compatible: false,
      backend: 'none',
      packageKey: 'webgpu-f16',
      backendLabel: 'Butuh WebGPU shader-f16',
      reason:
        'Whisper Large-v3-Turbo membutuhkan WebGPU shader-f16. Kamu tetap bisa menggunakan transkrip manual tanpa Whisper.',
    };
  }

  return { compatible: false, backend: 'none', packageKey: null, backendLabel: 'Tidak Dikenal', reason: 'Model tidak dikenal' };
}

/**
 * Return static file descriptors for a component & packageKey, plus optional resolved dynamic shards.
 */
export function getComponentFiles(modelId, packageKey, dynamicShardNames = []) {
  const spec = getModelSpec(modelId);
  if (!spec) return [];
  if (spec.files) return spec.files.map((f) => ({ ...f }));
  const pkg = spec.packages?.[packageKey] || spec.packages?.['webgpu-f16'] || [];
  const out = pkg.map((f) => ({ ...f }));
  if (packageKey === 'onnx' && modelId === 'omnivoice-core' && Array.isArray(dynamicShardNames) && dynamicShardNames.length > 0) {
    for (const shard of dynamicShardNames) {
      if (!out.some((x) => x.id === shard)) {
        const known = OMNIVOICE_DYNAMIC_SHARDS[shard] || null;
        out.push({
          id: shard,
          name: shard,
          url: `${HF_OMNIVOICE_BASE}/${shard}`,
          kind: 'onnx-data',
          storage: 'cache',
          cacheName: CACHE_NAMES.OMNIVOICE,
          expectedMinBytes: known?.expectedMinBytes || 1024,
          revision: known?.revision || null,
          sha256: known?.sha256 || null,
        });
      }
    }
  }
  return out;
}

/** Return ALL possible URLs ever associated with a component (for clean independent delete). */
export function getAllPossibleComponentUrls(modelId, dynamicShardNames = []) {
  const spec = getModelSpec(modelId);
  if (!spec || !spec.packages) return { opfsUrls: [], cacheEntries: [], manifestUrls: [] };

  const opfsUrls = new Set();
  const cacheEntries = [];
  const manifestUrls = new Set();

  for (const pkgKey of Object.keys(spec.packages)) {
    const files = getComponentFiles(modelId, pkgKey, pkgKey === 'onnx' ? dynamicShardNames : []);
    for (const f of files) {
      if (!f.url) continue;
      if (f.storage === 'manifest-cache') {
        manifestUrls.add(f.url);
      } else if (f.storage === 'opfs-or-cache') {
        opfsUrls.add(f.url);
        if (f.cacheName) cacheEntries.push({ cacheName: f.cacheName, url: f.url });
      } else if (f.storage === 'cache' && f.cacheName) {
        cacheEntries.push({ cacheName: f.cacheName, url: f.url });
      }
    }
  }

  return {
    opfsUrls: [...opfsUrls],
    cacheEntries,
    manifestUrls: [...manifestUrls],
  };
}
