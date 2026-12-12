/**
 * Device Capability, Storage Diagnostics & Per-Model Compatibility (Phase 11 & 14)
 * Detects WebGPU (including shader-f16), WebAssembly SIMD, iOS/Android/Desktop,
 * OPFS availability, storage persistence, estimated storage quota, and RAM hints.
 */

export async function detectDeviceCapabilities() {
  const ua = navigator.userAgent || '';
  const isIOS =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  const isMobile = isIOS || isAndroid || /Mobile/i.test(ua);
  const isSafari = /^((?!chrome|android|crios|fxios|edgios|opios).)*safari/i.test(ua);
  const isStandalonePWA =
    (typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)')?.matches) ||
    navigator.standalone === true;

  const memoryGB = typeof navigator.deviceMemory === 'number' ? navigator.deviceMemory : null;
  const cores = navigator.hardwareConcurrency || 2;
  const lowMemory = isMobile || (memoryGB !== null && memoryGB <= 4);

  let hasWebGPU = false;
  let hasShaderF16 = false;
  let gpuInfo = null;
  if ('gpu' in navigator && navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (adapter) {
        hasWebGPU = true;
        hasShaderF16 = adapter.features.has('shader-f16');
        const info =
          adapter.info ||
          (adapter.requestAdapterInfo ? await adapter.requestAdapterInfo().catch(() => null) : null);
        if (info) {
          gpuInfo =
            [info.vendor, info.architecture, info.description].filter(Boolean).join(' ') ||
            'WebGPU Adapter';
        } else {
          gpuInfo = 'WebGPU Adapter';
        }
      }
    } catch {
      hasWebGPU = false;
    }
  }

  let hasWasmSimd = false;
  try {
    hasWasmSimd = WebAssembly.validate(
      new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10,
        1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
      ])
    );
  } catch {
    hasWasmSimd = false;
  }

  let hasOPFS = false;
  try {
    hasOPFS = !!(navigator.storage && typeof navigator.storage.getDirectory === 'function');
  } catch {
    hasOPFS = false;
  }

  let hasIndexedDB = false;
  try {
    hasIndexedDB = typeof indexedDB !== 'undefined';
  } catch {
    hasIndexedDB = false;
  }

  let hasCacheAPI = false;
  try {
    hasCacheAPI = typeof caches !== 'undefined';
  } catch {
    hasCacheAPI = false;
  }

  let storagePersisted = false;
  try {
    if (navigator.storage?.persisted) {
      storagePersisted = await navigator.storage.persisted();
    }
  } catch {
    storagePersisted = false;
  }

  const storage = await getStorageEstimate();

  const canRunOmniVoiceWebGPU = hasWebGPU && hasShaderF16;
  const canRunOmniVoice = canRunOmniVoiceWebGPU || !lowMemory;
  const canRunEncoder = canRunOmniVoiceWebGPU || !lowMemory;
  const canRunWhisper = canRunOmniVoiceWebGPU;

  return {
    isIOS,
    isAndroid,
    isMobile,
    isSafari,
    isStandalonePWA,
    isOnline: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
    lowMemory,
    memoryGB,
    cores,
    hasWebGPU,
    hasShaderF16,
    gpuInfo,
    hasWasmSimd,
    hasOPFS,
    hasIndexedDB,
    hasCacheAPI,
    storagePersisted,
    storage,
    canRunOmniVoiceWebGPU,
    canRunOmniVoice,
    canRunEncoder,
    canRunWhisper,
    recommendedEngine: 'arbo',
  };
}

export async function requestPersistentStorage() {
  try {
    if (navigator.storage?.persist) {
      return await navigator.storage.persist();
    }
  } catch { /* ignore */ }
  return false;
}

export async function getStorageEstimate() {
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      const usage = est.usage || 0;
      const quota = est.quota || 0;
      const remaining = quota > usage ? quota - usage : 0;
      return { usage, quota, remaining };
    }
  } catch { /* ignore */ }
  return { usage: 0, quota: 0, remaining: 0 };
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0 || !Number.isFinite(bytes)) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}
