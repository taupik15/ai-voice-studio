/**
 * Device Capability & Storage Diagnostics
 * Detects WebGPU (including shader-f16), WebAssembly SIMD, iOS/Android,
 * OPFS availability, and browser storage quota.
 */

export async function detectDeviceCapabilities() {
  const ua = navigator.userAgent || '';
  const isIOS =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  const isMobile = isIOS || isAndroid || /Mobile/i.test(ua);
  const isSafari = /^((?!chrome|android).)*safari/i.test(ua);

  const memoryGB = navigator.deviceMemory || null;
  const cores = navigator.hardwareConcurrency || 2;
  const lowMemory = isMobile || (memoryGB !== null && memoryGB <= 4);

  // WebGPU + shader-f16 check
  let hasWebGPU = false;
  let hasShaderF16 = false;
  let gpuInfo = null;
  if ('gpu' in navigator && navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (adapter) {
        hasWebGPU = true;
        hasShaderF16 = adapter.features.has('shader-f16');
        const info = adapter.info || (adapter.requestAdapterInfo ? await adapter.requestAdapterInfo().catch(() => null) : null);
        if (info) {
          gpuInfo = [info.vendor, info.architecture, info.description].filter(Boolean).join(' ') || 'WebGPU Adapter';
        } else {
          gpuInfo = 'WebGPU Adapter';
        }
      }
    } catch {
      hasWebGPU = false;
    }
  }

  // WebAssembly SIMD check (minimal valid SIMD module)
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

  // OPFS & Storage Estimate
  let hasOPFS = false;
  try {
    hasOPFS = !!(navigator.storage && typeof navigator.storage.getDirectory === 'function');
  } catch {
    hasOPFS = false;
  }

  const storage = await getStorageEstimate();

  // OmniVoice custom WebGPU engine requires WebGPU + shader-f16
  const canRunOmniVoiceWebGPU = hasWebGPU && hasShaderF16;
  // On desktop without WebGPU, ONNX CPU fallback is possible (though slow); on phones it won't fit in RAM
  const canRunOmniVoice = canRunOmniVoiceWebGPU || !lowMemory;

  return {
    isIOS,
    isAndroid,
    isMobile,
    isSafari,
    lowMemory,
    memoryGB,
    cores,
    hasWebGPU,
    hasShaderF16,
    gpuInfo,
    hasWasmSimd,
    hasOPFS,
    storage,
    canRunOmniVoiceWebGPU,
    canRunOmniVoice,
    recommendedEngine: 'arbo',
  };
}

export async function getStorageEstimate() {
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      return {
        usage: est.usage || 0,
        quota: est.quota || 0,
      };
    }
  } catch { /* ignore */ }
  return { usage: 0, quota: 0 };
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}
