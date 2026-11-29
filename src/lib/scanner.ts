import type { Category, Ctl, FileEntry, Group, KeepRule, Progress, Root } from './types'

const EXT: Record<Category, string[]> = {
  image: 'jpg jpeg png gif webp bmp svg heic heif tif tiff avif ico raw cr2 nef'.split(' '),
  video: 'mp4 mov mkv avi webm wmv flv m4v mpg mpeg 3gp'.split(' '),
  audio: 'mp3 wav flac aac m4a ogg wma opus aiff'.split(' '),
  document: 'pdf doc docx xls xlsx ppt pptx txt md rtf csv odt ods odp pages numbers key epub json'.split(' '),
  archive: 'zip rar 7z tar gz bz2 xz iso dmg'.split(' '),
  application: 'exe msi apk app deb rpm jar bat sh'.split(' '),
  other: [],
}

export const CATEGORIES = Object.keys(EXT) as Category[]
export const categorize = (ext: string): Category => CATEGORIES.find(c => EXT[c].includes(ext)) ?? 'other'

export function fmtBytes(n: number) {
  if (n < 1024) return `${n} B`
  const u = ['KB', 'MB', 'GB', 'TB']
  let i = -1
  do { n /= 1024; i++ } while (n >= 1024 && i < u.length - 1)
  return `${n >= 100 ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`
}

export const getFile = (e: FileEntry): Promise<File> => (e.handle ? e.handle.getFile() : Promise.resolve(e.file!))

export const throttle = (fn: () => void, ms: number) => {
  let t = 0
  return (force = false) => { const n = performance.now(); if (force || n - t > ms) { t = n; fn() } }
}

const idle = async (c: Ctl) => { while (c.paused && !c.cancelled) await new Promise(r => setTimeout(r, 120)) }
let uid = 0

function makeEntry(f: File, path: string, rootIdx: number, extra: Partial<FileEntry>): FileEntry {
  const name = f.name
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
  return { id: `f${uid++}`, name, ext, mime: f.type, size: f.size, mtime: f.lastModified, path, rootIdx, category: categorize(ext), ...extra }
}

export interface IndexOpts { excludeDirs: Set<string>; excludeExts: Set<string> }
export interface Stats { folders: number; errors: number; changed: number }

/** Stage 1: recursively index a root. Directory handles never expose symlinks, and depth is capped to avoid loops. */
export async function indexRoot(
  root: Root, rootIdx: number, opt: IndexOpts, ctl: Ctl, out: FileEntry[], tick: (folder: string) => void, stats: Stats,
) {
  if (root.files) {
    const dirs = new Set<string>()
    for (const f of root.files) {
      const rel: string = (f as any).webkitRelativePath || f.name
      const parts = rel.split('/')
      if (parts.slice(1, -1).some(p => opt.excludeDirs.has(p.toLowerCase()))) continue
      const e = makeEntry(f, rel, rootIdx, { file: f })
      if (opt.excludeExts.has(e.ext)) continue
      dirs.add(parts.slice(0, -1).join('/'))
      out.push(e)
      if (out.length % 200 === 0) { await idle(ctl); if (ctl.cancelled) return; tick(rel) }
    }
    stats.folders += dirs.size
    tick(root.name)
    return
  }

  const flushHandles = async (handles: any[], dir: any, path: string) => {
    const CONCURRENCY = 16
    for (let i = 0; i < handles.length; i += CONCURRENCY) {
      if (ctl.cancelled) return
      await idle(ctl)
      const batch = handles.slice(i, i + CONCURRENCY)
      await Promise.all(batch.map(async h => {
        try {
          const f: File = await h.getFile()
          const e = makeEntry(f, `${path}/${f.name}`, rootIdx, { handle: h, parent: dir })
          if (!opt.excludeExts.has(e.ext)) out.push(e)
        } catch { stats.errors++ }
      }))
      tick(path)
    }
  }

  const dirQueue: { dir: any; path: string; depth: number }[] = [{ dir: root.dir, path: root.name, depth: 0 }]
  let inflight = 0
  await new Promise<void>(resolve => {
    const visit = async (dir: any, path: string, depth: number) => {
      if (ctl.cancelled || depth > 64) return
      await idle(ctl)
      stats.folders++
      tick(path)
      const files: any[] = []
      try {
        for await (const h of dir.values()) {
          if (ctl.cancelled) return
          if (h.kind === 'directory') {
            if (!opt.excludeDirs.has(h.name.toLowerCase())) dirQueue.push({ dir: h, path: `${path}/${h.name}`, depth: depth + 1 })
          } else {
            files.push(h)
            if (files.length >= 64) await flushHandles(files.splice(0), dir, path)
          }
        }
        if (files.length) await flushHandles(files, dir, path)
      } catch { stats.errors++ }
    }
    const pump = () => {
      if (inflight === 0 && (ctl.cancelled || dirQueue.length === 0)) return resolve()
      while (inflight < 4 && dirQueue.length > 0 && !ctl.cancelled) {
        const item = dirQueue.pop()!
        inflight++
        visit(item.dir, item.path, item.depth).finally(() => {
          inflight--
          pump()
        })
      }
    }
    pump()
  })
}

const QUICK_THRESHOLD = 1024 * 1024
const workerCount = () => Math.max(1, Math.min(6, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) ? navigator.hardwareConcurrency - 1 : 3))

function sendWorkerJob(
  w: Worker,
  msg: { file: File; mode: 'full' | 'quick' | 'dhash' },
): Promise<{ hash?: string; dhash?: string; unsupported?: boolean; error?: string }> {
  return new Promise(res => {
    const done = (data: any) => { w.onmessage = null; w.onerror = null; res(data) }
    w.onmessage = ev => done(ev.data)
    w.onerror = () => done({ error: 'worker' })
    try { w.postMessage(msg) } catch (err) { done({ error: String(err) }) }
  })
}

async function runWorkerBatch(
  workers: Worker[],
  queue: FileEntry[],
  mode: 'full' | 'quick',
  ctl: Ctl,
  stats: Stats,
  onHash: (e: FileEntry, hash: string) => void,
  onSkip: (e: FileEntry) => void,
) {
  let i = 0
  await Promise.all(workers.map(async w => {
    for (;;) {
      await idle(ctl)
      if (ctl.cancelled) break
      const e = queue[i++]
      if (!e) break
      try {
        const f = await getFile(e)
        if (f.size !== e.size || f.lastModified !== e.mtime) { stats.changed++; onSkip(e) }
        else {
          const r = await sendWorkerJob(w, { file: f, mode })
          if (!r.hash) throw new Error(r.error)
          onHash(e, r.hash)
        }
      } catch { stats.errors++; onSkip(e) }
    }
  }))
}

/** Stage 2: group by size, pre-filter >1 MB files via 3-point quick hash, then SHA-256 colliding candidates. */
export async function hashCandidates(
  entries: FileEntry[], ctl: Ctl, on: (p: Partial<Progress>) => void, stats: Stats, minSize = 0,
): Promise<Group[]> {
  const bySize = new Map<number, FileEntry[]>()
  for (const e of entries) {
    if (e.size > 0 && e.size >= minSize) {
      const a = bySize.get(e.size) ?? []
      a.push(e)
      bySize.set(e.size, a)
    }
  }
  const candidates = [...bySize.values()].filter(g => g.length > 1).flat()
  const total = candidates.length
  const totalBytes = candidates.reduce((s, e) => s + e.size, 0)
  let done = 0, bytes = 0, preBytes = 0, dups = 0, prechecked = 0
  const t0 = performance.now()
  const report = throttle(() => on({
    hashed: done > 0 ? done : prechecked,
    hashTotal: total,
    bytesDone: bytes + preBytes,
    bytesTotal: totalBytes,
    dupCopies: dups,
    speed: (bytes + preBytes) / Math.max(0.25, (performance.now() - t0) / 1000),
    errors: stats.errors,
    changed: stats.changed,
  }), 120)
  report(true)
  if (!total) return []

  const workers = Array.from({ length: workerCount() }, () => new Worker(new URL('./hash.worker.ts', import.meta.url), { type: 'module' }))

  try {
    const small = candidates.filter(e => e.size <= QUICK_THRESHOLD)
    const large = candidates.filter(e => e.size > QUICK_THRESHOLD)
    const fullQueue = [...small]

    if (large.length > 0 && !ctl.cancelled) {
      const quickBuckets = new Map<string, FileEntry[]>()
      await runWorkerBatch(
        workers, large, 'quick', ctl, stats,
        (e, h) => {
          const a = quickBuckets.get(h) ?? []; a.push(e); quickBuckets.set(h, a)
          prechecked++; preBytes += Math.min(e.size, 192 * 1024)
          on({ folder: e.path }); report()
        },
        e => { done++; bytes += e.size; on({ folder: e.path }); report() },
      )
      preBytes = 0
      for (const bucket of quickBuckets.values()) {
        if (bucket.length > 1) fullQueue.push(...bucket)
        else { done++; bytes += bucket[0].size }
      }
      report(true)
    }

    const seen = new Map<string, FileEntry[]>()
    if (fullQueue.length > 0 && !ctl.cancelled) {
      await runWorkerBatch(
        workers, fullQueue, 'full', ctl, stats,
        (e, h) => {
          const arr = seen.get(h) ?? []
          if (arr.length) dups++
          arr.push(e); seen.set(h, arr)
          done++; bytes += e.size
          on({ folder: e.path }); report()
        },
        e => { done++; bytes += e.size; on({ folder: e.path }); report() },
      )
    }
    report(true)
    return [...seen.entries()].filter(([, v]) => v.length > 1)
      .map(([hash, files]) => ({ hash, kind: 'exact' as const, files, size: files[0].size, keep: suggestKeep(files).id }))
  } finally {
    workers.forEach(w => w.terminate())
  }
}

const EXT_ALIAS: Record<string, string> = { jpeg: 'jpg', tiff: 'tif' }
const COPY_PREFIX = /^copy(?:\s*\(\d+\))?\s+of\s+/i
const COPY_SUFFIX = /(?:\s*[-_]\s*copy(?:\s*\(\d+\)|\s+\d+)?|\s+copy(?:\s+\d+)?|\s*\(\d+\))$/i

/** Strips copy markers such as "(1)", " - Copy", or "Copy of " to normalize filenames like hi(1).jpeg -> hi.jpg. */
export function parseCopyName(name: string): { key: string; isCopy: boolean } {
  const dot = name.lastIndexOf('.')
  const hasExt = dot > 0
  const rawStem = hasExt ? name.slice(0, dot) : name
  const ext = hasExt ? name.slice(dot + 1).toLowerCase() : ''
  const normExt = EXT_ALIAS[ext] ?? ext

  let stem = rawStem.trim()
  for (;;) {
    const next = stem.replace(COPY_PREFIX, '').replace(COPY_SUFFIX, '').trim()
    if (!next || next === stem) break
    stem = next
  }

  return {
    key: `${stem.toLowerCase()}${normExt ? `.${normExt}` : ''}`,
    isCopy: stem !== rawStem.trim(),
  }
}

/** Finds files that share a canonical copy name (e.g. hi.jpeg + hi(1).jpeg) and aren't already in the same exact-hash group. */
export function findCopyNameGroups(entries: FileEntry[], exactGroups: Group[], minSize = 0): Group[] {
  const exactGroupOf = new Map<string, string>()
  for (const g of exactGroups) for (const f of g.files) exactGroupOf.set(f.id, g.hash)

  const buckets = new Map<string, { files: FileEntry[]; hasCopyMarker: boolean }>()
  for (const e of entries) {
    if (e.size < minSize) continue
    const { key, isCopy } = parseCopyName(e.name)
    const b = buckets.get(key) ?? { files: [], hasCopyMarker: false }
    b.files.push(e)
    if (isCopy) b.hasCopyMarker = true
    buckets.set(key, b)
  }

  const out: Group[] = []
  for (const [key, { files, hasCopyMarker }] of buckets) {
    if (files.length < 2 || !hasCopyMarker) continue
    const firstExact = exactGroupOf.get(files[0].id)
    if (firstExact && files.every(f => exactGroupOf.get(f.id) === firstExact)) continue
    out.push({
      hash: `name:${key}`,
      kind: 'name',
      size: Math.max(...files.map(f => f.size)),
      files,
      keep: suggestKeep(files).id,
    })
  }
  return out
}

const RASTER_IMG = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif'])

export function hamming64(a: bigint, b: bigint): number {
  let x = a ^ b, count = 0
  while (x > 0n) { count += Number(x & 1n); x >>= 1n }
  return count
}

let dhashCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined

function getDHashCtx() {
  if (dhashCtx !== undefined) return dhashCtx
  const w = 9, h = 8
  const canvas = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(w, h)
    : Object.assign(document.createElement('canvas'), { width: w, height: h })
  dhashCtx = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null
  return dhashCtx
}

/** Computes a 64-bit difference hash (dHash) on a 9x8 grayscale downsample; returns null for solid/unreadable images. */
async function computeDHash(file: File): Promise<bigint | null> {
  if (typeof createImageBitmap !== 'function') return null
  const ctx = getDHashCtx()
  if (!ctx) return null
  let bmp: ImageBitmap | null = null
  try {
    try {
      bmp = await createImageBitmap(file, { resizeWidth: 9, resizeHeight: 8, resizeQuality: 'medium' })
    } catch {
      bmp = await createImageBitmap(file)
    }
    const w = 9, h = 8
    ctx.clearRect(0, 0, w, h)
    ctx.drawImage(bmp, 0, 0, w, h)
    const data = ctx.getImageData(0, 0, w, h).data
    const lum = new Float32Array(w * h)
    let minL = 255, maxL = 0
    for (let i = 0; i < w * h; i++) {
      const l = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]
      lum[i] = l
      if (l < minL) minL = l
      if (l > maxL) maxL = l
    }
    if (maxL - minL < 8) return null // Skip flat/solid placeholders to avoid false visual matches
    let hash = 0n
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < 8; x++) {
        const idx = y * w + x
        hash = (hash << 1n) | (lum[idx] > lum[idx + 1] ? 1n : 0n)
      }
    }
    return hash
  } catch {
    return null
  } finally {
    bmp?.close()
  }
}

/** Clusters dHash items within maxDist Hamming distance using 8-band pigeonhole indexing + Union-Find. */
export function clusterByHamming(items: { entry: FileEntry; hash: bigint }[], maxDist = 5): FileEntry[][] {
  const n = items.length
  if (n < 2) return []
  const parent = Array.from({ length: n }, (_, i) => i)
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])))
  const union = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra }

  const bands = Array.from({ length: 8 }, () => new Map<number, number[]>())
  for (let i = 0; i < n; i++) {
    const h = items[i].hash
    const seen = new Set<number>()
    for (let b = 0; b < 8; b++) {
      const key = Number((h >> BigInt(b * 8)) & 0xffn)
      const bucket = bands[b].get(key)
      if (bucket) {
        for (const j of bucket) {
          if (seen.has(j)) continue
          seen.add(j)
          if (find(i) !== find(j) && hamming64(h, items[j].hash) <= maxDist) union(i, j)
        }
        bucket.push(i)
      } else {
        bands[b].set(key, [i])
      }
    }
  }

  const groups = new Map<number, FileEntry[]>()
  for (let i = 0; i < n; i++) {
    const r = find(i)
    const arr = groups.get(r) ?? []
    arr.push(items[i].entry)
    groups.set(r, arr)
  }
  return [...groups.values()].filter(g => g.length > 1)
}

/** Stage 3 (optional): find visually similar raster photos (resized/recompressed copies) not already grouped. */
export async function findVisualImageGroups(
  entries: FileEntry[], existingGroups: Group[], ctl: Ctl, on: (p: Partial<Progress>) => void, minSize = 0,
): Promise<Group[]> {
  const existingOf = new Map<string, Set<string>>()
  const skipDuplicateExact = new Set<string>()
  for (const g of existingGroups) {
    for (const f of g.files) {
      const s = existingOf.get(f.id) ?? new Set<string>()
      s.add(g.hash)
      existingOf.set(f.id, s)
      if (g.kind === 'exact' && f.id !== g.keep) skipDuplicateExact.add(f.id)
    }
  }

  const imgs = entries.filter(e => e.size > 0 && e.size >= minSize && RASTER_IMG.has(e.ext) && !skipDuplicateExact.has(e.id))
  if (imgs.length < 2) return []

  const items: { entry: FileEntry; hash: bigint }[] = []
  let done = 0, idx = 0
  const report = throttle(() => on({ hashed: done, hashTotal: imgs.length }), 120)
  on({ phase: 'visual', hashed: 0, hashTotal: imgs.length })

  const workers = Math.min(4, imgs.length)
  await Promise.all(Array.from({ length: workers }, async () => {
    for (;;) {
      await idle(ctl)
      if (ctl.cancelled) return
      const e = imgs[idx++]
      if (!e) return
      try {
        const h = await computeDHash(await getFile(e))
        if (h !== null) items.push({ entry: e, hash: h })
      } catch { /* ignore unreadable image */ }
      done++
      on({ folder: e.path })
      report()
    }
  }))
  if (ctl.cancelled) return []
  report(true)

  const clusters = clusterByHamming(items, 5)
  const out: Group[] = []
  for (const files of clusters) {
    const firstSet = existingOf.get(files[0].id)
    if (firstSet && [...firstSet].some(gh => files.every(f => existingOf.get(f.id)?.has(gh)))) continue
    out.push({
      hash: `visual:${files[0].id}`,
      kind: 'visual',
      size: Math.max(...files.map(f => f.size)),
      files,
      keep: pickKeep(files, 'largest').id,
    })
  }
  return out
}

export const groupSavings = (g: Group) =>
  g.files.reduce((s, f) => s + (f.id === g.keep ? 0 : f.size), 0)

const TEMP = /(^|\/)(temp|tmp|cache|trash|backups?|downloads?|old)(\/|$)/i
const COPYISH = /(\bcopy\b|copy of|\(\d+\)|[-_ ]\d+\.\w+$)/i

const baseScore = (e: FileEntry) =>
  e.rootIdx * 5 + (TEMP.test(e.path) ? 20 : 0) + (COPYISH.test(e.name) ? 30 : 0) +
  e.path.split('/').length + e.name.length / 100 + e.mtime / 1e13

/** A suggestion only: prefers earlier-added folders, non-temp locations, original-looking names, shallow paths, older files. */
export function suggestKeep(files: FileEntry[]): FileEntry {
  return files.reduce((a, b) => (baseScore(b) < baseScore(a) ? b : a))
}

/** Picks which file in a group to keep under a given rule ('suggested' | 'largest' | 'newest' | 'oldest'). */
export function pickKeep(files: FileEntry[], rule: KeepRule = 'suggested'): FileEntry {
  if (rule === 'suggested') return suggestKeep(files)
  return files.reduce((a, b) => {
    if (rule === 'largest' && b.size !== a.size) return b.size > a.size ? b : a
    if (rule === 'newest' && b.mtime !== a.mtime) return b.mtime > a.mtime ? b : a
    if (rule === 'oldest' && b.mtime !== a.mtime) return b.mtime < a.mtime ? b : a
    return baseScore(b) < baseScore(a) ? b : a
  })
}
