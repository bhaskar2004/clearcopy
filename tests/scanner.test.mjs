import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'esbuild'

const cacheDir = resolve(process.cwd(), 'node_modules/.cache/clearcopy-test')
let scanner
let workerMod

before(async () => {
  mkdirSync(cacheDir, { recursive: true })
  await build({
    entryPoints: ['src/lib/scanner.ts', 'src/lib/hash.worker.ts'],
    outdir: cacheDir,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
  })
  scanner = await import(resolve(cacheDir, 'scanner.js'))
  workerMod = await import(resolve(cacheDir, 'hash.worker.js'))
})

const entry = (id, name, path, { size = 1000, mtime = 1000, rootIdx = 0, category = 'image' } = {}) => ({
  id, name, ext: name.split('.').pop().toLowerCase(), mime: 'image/jpeg',
  size, mtime, path, rootIdx, category,
})

describe('parseCopyName', () => {
  it('normalizes browser and OS copy naming patterns', () => {
    assert.deepEqual(scanner.parseCopyName('hi.jpeg'), { key: 'hi.jpg', isCopy: false })
    assert.deepEqual(scanner.parseCopyName('hi(1).jpeg'), { key: 'hi.jpg', isCopy: true })
    assert.deepEqual(scanner.parseCopyName('hi (2).jpeg'), { key: 'hi.jpg', isCopy: true })
    assert.deepEqual(scanner.parseCopyName('hi - Copy.jpeg'), { key: 'hi.jpg', isCopy: true })
    assert.deepEqual(scanner.parseCopyName('hi - Copy (2).jpeg'), { key: 'hi.jpg', isCopy: true })
    assert.deepEqual(scanner.parseCopyName('Copy of hi.jpeg'), { key: 'hi.jpg', isCopy: true })
    assert.deepEqual(scanner.parseCopyName('Copy (2) of hi (1).jpg'), { key: 'hi.jpg', isCopy: true })
  })

  it('does not strip the entire filename stem or mix different extensions', () => {
    assert.deepEqual(scanner.parseCopyName('(1).jpeg'), { key: '(1).jpg', isCopy: false })
    assert.deepEqual(scanner.parseCopyName('hi(1).png'), { key: 'hi.png', isCopy: true })
  })
})

describe('findCopyNameGroups', () => {
  it('groups copy-named files, ignores plain same-name files, and skips exact-matched sets', () => {
    const f1 = entry('1', 'hi.jpeg', 'Downloads/hi.jpeg', { size: 2048, mtime: 1000 })
    const f2 = entry('2', 'hi(1).jpeg', 'Downloads/hi(1).jpeg', { size: 1900, mtime: 2000 })
    const r1 = entry('3', 'readme.txt', 'A/readme.txt', { size: 100 })
    const r2 = entry('4', 'readme.txt', 'B/readme.txt', { size: 200 })
    const e1 = entry('5', 'exact.png', 'P/exact.png', { size: 500 })
    const e2 = entry('6', 'exact(1).png', 'P/exact(1).png', { size: 500 })

    const exact = [{ hash: 'h1', kind: 'exact', size: 500, files: [e1, e2], keep: '5' }]
    const groups = scanner.findCopyNameGroups([f1, f2, r1, r2, e1, e2], exact)

    assert.equal(groups.length, 1)
    assert.equal(groups[0].kind, 'name')
    assert.equal(groups[0].keep, '1')
    assert.equal(scanner.groupSavings(groups[0]), 1900)
  })

  it('respects minSize threshold', () => {
    const f1 = entry('1', 'hi.jpeg', 'Downloads/hi.jpeg', { size: 500 })
    const f2 = entry('2', 'hi(1).jpeg', 'Downloads/hi(1).jpeg', { size: 500 })
    assert.equal(scanner.findCopyNameGroups([f1, f2], [], 1024).length, 0)
  })
})

describe('visual dHash clustering', () => {
  it('computes hamming64 and clusters visually similar hashes within threshold', () => {
    assert.equal(scanner.hamming64(0b1011n, 0b1001n), 1)
    const a = entry('a', 'IMG_01.jpg', 'A/IMG_01.jpg', { size: 4000 })
    const b = entry('b', 'WhatsApp.jpeg', 'B/WhatsApp.jpeg', { size: 1200 })
    const c = entry('c', 'unrelated.jpg', 'A/unrelated.jpg', { size: 3000 })

    const base = 0x123456789abcdef0n
    const near = base ^ 0b101001n // Hamming distance 3
    const far = base ^ 0xffffffffffffffffn // Hamming distance 64

    const clusters = scanner.clusterByHamming([
      { entry: a, hash: base },
      { entry: b, hash: near },
      { entry: c, hash: far },
    ], 6)

    assert.equal(clusters.length, 1)
    assert.deepEqual(clusters[0].map(f => f.id), ['a', 'b'])
  })
})

describe('pickKeep', () => {
  it('selects expected copy for largest, newest, oldest, and suggested rules', () => {
    const a = entry('a', 'photo.jpg', 'Root1/photo.jpg', { size: 1000, mtime: 3000, rootIdx: 0 })
    const b = entry('b', 'photo(1).jpg', 'Root2/photo(1).jpg', { size: 5000, mtime: 5000, rootIdx: 1 })
    const c = entry('c', 'photo_old.jpg', 'Root2/photo_old.jpg', { size: 2000, mtime: 1000, rootIdx: 1 })

    assert.equal(scanner.pickKeep([a, b, c], 'suggested').id, 'a')
    assert.equal(scanner.pickKeep([a, b, c], 'largest').id, 'b')
    assert.equal(scanner.pickKeep([a, b, c], 'newest').id, 'b')
    assert.equal(scanner.pickKeep([a, b, c], 'oldest').id, 'c')
  })
})

describe('Sha256 incremental implementation', () => {
  it('matches Node native SHA-256 across edge lengths and chunk boundaries', () => {
    for (const len of [0, 1, 55, 56, 63, 64, 65, 131073]) {
      const data = new Uint8Array(len)
      for (let i = 0; i < len; i++) data[i] = (i * 31 + 7) & 0xff
      const sha = new workerMod.Sha256()
      for (let off = 0; off < data.length; off += 4093) {
        sha.update(data.subarray(off, Math.min(data.length, off + 4093)))
      }
      const expected = createHash('sha256').update(data).digest('hex')
      assert.equal(sha.hex(), expected, `mismatch at length ${len}`)
    }
  })
})
