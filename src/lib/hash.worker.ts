// High-throughput SHA-256 + perceptual dHash worker.
// Files <= 64 MB use hardware-accelerated Web Crypto; larger files stream in 2 MB slices
// through a zero-allocation incremental SHA-256 implementation.
const K = new Uint32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
])
const ror = (x: number, n: number) => (x >>> n) | (x << (32 - n))
const NATIVE_LIMIT = 64 * 1024 * 1024
const SLICE_SIZE = 2 * 1024 * 1024
const QUICK_CHUNK = 64 * 1024

export class Sha256 {
  h = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19])
  buf = new Uint8Array(64)
  w = new Uint32Array(64)
  n = 0
  len = 0

  update(d: Uint8Array) {
    this.len += d.length
    let i = 0
    if (this.n > 0) {
      const t = Math.min(64 - this.n, d.length)
      this.buf.set(d.subarray(0, t), this.n)
      this.n += t
      i += t
      if (this.n === 64) { this.block(this.buf, 0); this.n = 0 }
    }
    while (i + 64 <= d.length) {
      this.block(d, i)
      i += 64
    }
    if (i < d.length) {
      this.buf.set(d.subarray(i), 0)
      this.n = d.length - i
    }
  }

  block(b: Uint8Array, off: number) {
    const w = this.w
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4
      w[i] = ((b[j] << 24) | (b[j + 1] << 16) | (b[j + 2] << 8) | b[j + 3]) >>> 0
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2]
      const s0 = ror(x, 7) ^ ror(x, 18) ^ (x >>> 3)
      const s1 = ror(y, 17) ^ ror(y, 19) ^ (y >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    const H = this.h
    let a = H[0], bb = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7]
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0
      const t2 = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & bb) ^ (a & c) ^ (bb & c))) >>> 0
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = bb; bb = a; a = (t1 + t2) >>> 0
    }
    H[0] += a; H[1] += bb; H[2] += c; H[3] += d
    H[4] += e; H[5] += f; H[6] += g; H[7] += h
  }

  hex() {
    const bits = this.len * 8
    this.buf[this.n++] = 0x80
    if (this.n > 56) { this.buf.fill(0, this.n, 64); this.block(this.buf, 0); this.n = 0 }
    this.buf.fill(0, this.n, 56)
    const dv = new DataView(this.buf.buffer)
    dv.setUint32(56, Math.floor(bits / 2 ** 32)); dv.setUint32(60, bits >>> 0)
    this.block(this.buf, 0)
    return [...this.h].map(x => x.toString(16).padStart(8, '0')).join('')
  }
}

const toHex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('')

/** 3-point sample hash: size + head 64 KB + middle 64 KB + tail 64 KB. */
async function quickHashFile(file: File): Promise<string> {
  const size = file.size
  const headP = file.slice(0, QUICK_CHUNK).arrayBuffer()
  const midOff = size > QUICK_CHUNK * 3 ? Math.floor(size / 2 - QUICK_CHUNK / 2) : -1
  const midP = midOff >= 0 ? file.slice(midOff, midOff + QUICK_CHUNK).arrayBuffer() : Promise.resolve(new ArrayBuffer(0))
  const tailP = file.slice(Math.max(0, size - QUICK_CHUNK)).arrayBuffer()
  const [head, mid, tail] = await Promise.all([headP, midP, tailP])

  const buf = new Uint8Array(8 + head.byteLength + mid.byteLength + tail.byteLength)
  new DataView(buf.buffer).setFloat64(0, size)
  let off = 8
  buf.set(new Uint8Array(head), off); off += head.byteLength
  if (mid.byteLength) { buf.set(new Uint8Array(mid), off); off += mid.byteLength }
  buf.set(new Uint8Array(tail), off)
  return toHex(await crypto.subtle.digest('SHA-256', buf))
}

async function hashFile(file: File): Promise<string> {
  if (file.size <= NATIVE_LIMIT) return toHex(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))
  const sha = new Sha256()
  for (let off = 0; off < file.size; off += SLICE_SIZE) {
    const buf = await file.slice(off, Math.min(file.size, off + SLICE_SIZE)).arrayBuffer()
    sha.update(new Uint8Array(buf))
  }
  return sha.hex()
}

let dhashCtx: OffscreenCanvasRenderingContext2D | null | undefined

async function dhashFile(file: File): Promise<{ dhash?: string; unsupported?: boolean }> {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') return { unsupported: true }
  if (dhashCtx === undefined) {
    dhashCtx = new OffscreenCanvas(9, 8).getContext('2d', { willReadFrequently: true })
  }
  if (!dhashCtx) return { unsupported: true }
  let bmp: ImageBitmap | null = null
  try {
    try {
      bmp = await createImageBitmap(file, { resizeWidth: 9, resizeHeight: 8, resizeQuality: 'medium' })
    } catch {
      bmp = await createImageBitmap(file)
    }
    const w = 9, h = 8
    dhashCtx.clearRect(0, 0, w, h)
    dhashCtx.drawImage(bmp, 0, 0, w, h)
    const data = dhashCtx.getImageData(0, 0, w, h).data
    const lum = new Float32Array(w * h)
    let minL = 255, maxL = 0
    for (let i = 0; i < w * h; i++) {
      const l = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]
      lum[i] = l
      if (l < minL) minL = l
      if (l > maxL) maxL = l
    }
    if (maxL - minL < 8) return {}
    let hash = 0n
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < 8; x++) {
        const idx = y * w + x
        hash = (hash << 1n) | (lum[idx] > lum[idx + 1] ? 1n : 0n)
      }
    }
    return { dhash: hash.toString(16).padStart(16, '0') }
  } catch {
    return {}
  } finally {
    bmp?.close()
  }
}

export type WorkerMsg = { file: File; mode?: 'full' | 'quick' | 'dhash' }

if (typeof self !== 'undefined') {
  self.onmessage = async (e: MessageEvent<WorkerMsg>) => {
    try {
      const mode = e.data.mode ?? 'full'
      if (mode === 'dhash') {
        ;(self as any).postMessage(await dhashFile(e.data.file))
      } else {
        const hash = mode === 'quick' ? await quickHashFile(e.data.file) : await hashFile(e.data.file)
        ;(self as any).postMessage({ hash })
      }
    } catch (err) { (self as any).postMessage({ error: String(err) }) }
  }
}
