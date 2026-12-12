/**
 * Constant-Memory Incremental Streaming SHA-256 (FIPS 180-4 / RFC 6234)
 *
 * Designed for Web Worker verification of large model files (> 25 MiB) on Safari iOS
 * and low-RAM devices where Web Crypto `subtle.digest()` would otherwise require
 * loading hundreds of megabytes into RAM at once.
 *
 * Memory footprint: ~1 KB internal state + caller's slice buffer (default 2 MiB).
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export const STREAM_SHA256_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB slice cap (iOS safe)

export class IncrementalSha256 {
  constructor() {
    this._h = new Uint32Array(8);
    this._w = new Int32Array(64);
    this._buf = new Uint8Array(64);
    this._bufLen = 0;
    this._bytesLo = 0; // unsigned 32-bit byte count low word
    this._bytesHi = 0; // unsigned 32-bit byte count high word (supports > 4 GiB)
    this._finished = false;
    this.reset();
  }

  reset() {
    const h = this._h;
    h[0] = 0x6a09e667;
    h[1] = 0xbb67ae85;
    h[2] = 0x3c6ef372;
    h[3] = 0xa54ff53a;
    h[4] = 0x510e527f;
    h[5] = 0x9b05688c;
    h[6] = 0x1f83d9ab;
    h[7] = 0x5be0cd19;
    this._bufLen = 0;
    this._bytesLo = 0;
    this._bytesHi = 0;
    this._finished = false;
    return this;
  }

  _compress(data, offset) {
    const h = this._h;
    const w = this._w;
    for (let i = 0; i < 16; i++) {
      const j = offset + (i << 2);
      w[i] = (data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3];
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }

    let a = h[0] | 0;
    let b = h[1] | 0;
    let c = h[2] | 0;
    let d = h[3] | 0;
    let e = h[4] | 0;
    let f = h[5] | 0;
    let g = h[6] | 0;
    let hh = h[7] | 0;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + (K[i] | 0) + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;

      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  update(chunk) {
    if (this._finished) throw new Error('IncrementalSha256 already finalized');
    const data =
      chunk instanceof Uint8Array
        ? chunk
        : chunk instanceof ArrayBuffer
        ? new Uint8Array(chunk)
        : ArrayBuffer.isView(chunk)
        ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : null;
    if (!data || data.byteLength === 0) return this;

    const len = data.byteLength;
    const prevLo = this._bytesLo;
    this._bytesLo = (prevLo + len) >>> 0;
    if (this._bytesLo < prevLo) this._bytesHi = (this._bytesHi + 1) >>> 0;
    if (len > 0xffffffff) {
      this._bytesHi = (this._bytesHi + Math.floor(len / 0x100000000)) >>> 0;
    }

    let pos = 0;
    if (this._bufLen > 0) {
      const need = 64 - this._bufLen;
      if (len < need) {
        this._buf.set(data, this._bufLen);
        this._bufLen += len;
        return this;
      }
      this._buf.set(data.subarray(0, need), this._bufLen);
      this._compress(this._buf, 0);
      this._bufLen = 0;
      pos = need;
    }

    while (pos + 64 <= len) {
      this._compress(data, pos);
      pos += 64;
    }

    if (pos < len) {
      this._buf.set(data.subarray(pos), 0);
      this._bufLen = len - pos;
    }
    return this;
  }

  digestHex() {
    if (!this._finished) {
      this._finished = true;
      const bitHi = ((this._bytesHi << 3) | (this._bytesLo >>> 29)) >>> 0;
      const bitLo = (this._bytesLo << 3) >>> 0;

      const buf = this._buf;
      let len = this._bufLen;
      buf[len++] = 0x80;

      if (len > 56) {
        buf.fill(0, len, 64);
        this._compress(buf, 0);
        len = 0;
      }
      buf.fill(0, len, 56);
      const dv = new DataView(buf.buffer, buf.byteOffset, 64);
      dv.setUint32(56, bitHi, false);
      dv.setUint32(60, bitLo, false);
      this._compress(buf, 0);
      this._bufLen = 0;
    }

    let hex = '';
    for (let i = 0; i < 8; i++) {
      hex += this._h[i].toString(16).padStart(8, '0');
    }
    return hex;
  }
}

/**
 * Streams a file/blob in fixed-size slices (`chunkBytes`, default 2 MiB) into IncrementalSha256.
 * Yields briefly every 16 MiB so the worker stays responsive to cancellation and browser timers.
 */
export async function computeSha256Streamed(readSlice, totalSize, { chunkBytes = STREAM_SHA256_CHUNK_BYTES, signal = null } = {}) {
  if (typeof readSlice !== 'function' || !(totalSize > 0)) return null;
  const checkAbort = () => {
    if (signal?.aborted) {
      throw Object.assign(new Error('Verifikasi SHA-256 dibatalkan oleh pengguna.'), { name: 'AbortError', code: 'aborted' });
    }
  };
  checkAbort();
  const hasher = new IncrementalSha256();
  const step = Math.max(64 * 1024, chunkBytes);
  let sinceYield = 0;

  for (let off = 0; off < totalSize; off += step) {
    checkAbort();
    const len = Math.min(step, totalSize - off);
    const sliceBuf = await readSlice(off, len);
    checkAbort();
    if (!sliceBuf || sliceBuf.byteLength !== len) {
      throw new Error(`Short read saat streaming SHA-256 pada offset ${off} (${sliceBuf?.byteLength || 0}/${len})`);
    }
    hasher.update(new Uint8Array(sliceBuf));
    sinceYield += len;
    if (sinceYield >= 16 * 1024 * 1024) {
      sinceYield = 0;
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  checkAbort();
  return hasher.digestHex();
}
