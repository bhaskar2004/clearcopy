import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle, Archive, Box, Check, ChevronDown, ChevronRight, ChevronsUpDown, Copy,
  Download, File as FileIcon, FileText, Film, Folder, FolderPlus, Image as ImageIcon, Maximize2,
  Music, PanelRight, Pause, Play, ScanSearch, Search, ShieldCheck, Sparkles, Terminal, Trash2, X,
} from 'lucide-react'
import type { Category, Ctl, FileEntry, Group, KeepRule, MatchKind, Progress, Root } from './lib/types'
import {
  CATEGORIES, findCopyNameGroups, findVisualImageGroups, fmtBytes, getFile, groupSavings,
  hashCandidates, indexRoot, pickKeep, throttle,
} from './lib/scanner'

const ICON: Record<Category, any> = {
  image: ImageIcon, video: Film, audio: Music, document: FileText, archive: Archive, application: Box, other: FileIcon,
}
const TEXT_EXT = new Set(['txt', 'md', 'json', 'csv', 'rtf', 'sh', 'bat'])
const P0: Progress = {
  phase: 'idle', folder: '', indexed: 0, folders: 0, hashed: 0, hashTotal: 0,
  bytesDone: 0, bytesTotal: 0, dupCopies: 0, speed: 0, errors: 0, changed: 0, startedAt: 0,
}
const fmtDate = (t: number) => new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
const fmtDur = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/'))
const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
const isPreviewable = (e: FileEntry) =>
  e.category === 'image' || e.category === 'video' || e.category === 'audio' || e.ext === 'pdf' || TEXT_EXT.has(e.ext)

const btn = 'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-40'
const primary = `${btn} bg-ink text-white hover:bg-ink/85`
const ghost = `${btn} border border-line bg-white hover:bg-neutral-50`
const hasFSA = typeof window !== 'undefined' && 'showDirectoryPicker' in window

type Sort = 'size' | 'name' | 'date' | 'folder'

const MIN_SIZES: [string, number][] = [
  ['Any size', 0],
  ['1 KB+', 1024],
  ['10 KB+', 10 * 1024],
  ['100 KB+', 100 * 1024],
  ['1 MB+', 1024 * 1024],
]

const BADGE: Record<MatchKind, { label: string; cls: string; title: string }> = {
  exact: { label: 'Exact duplicate', cls: 'bg-neutral-100 text-ink', title: 'Bit-for-bit identical SHA-256 content.' },
  name: { label: 'Copy name', cls: 'bg-amber-100 text-amber-900', title: 'Matched by copy naming pattern (e.g. hi.jpeg and hi(1).jpeg). Compare before deleting.' },
  visual: { label: 'Similar photo', cls: 'bg-sky-100 text-sky-900', title: 'Visually similar photo (likely resized or recompressed). Compare before deleting.' },
}

export default function App() {
  const [roots, setRoots] = useState<Root[]>([])
  const [exDirs, setExDirs] = useState('node_modules, .git')
  const [exExts, setExExts] = useState('')
  const [minSize, setMinSize] = useState(0)
  const [matchCopyNames, setMatchCopyNames] = useState(true)
  const [matchVisual, setMatchVisual] = useState(true)
  const [phase, setPhase] = useState<'home' | 'scan' | 'results'>('home')
  const [prog, setProg] = useState<Progress>(P0)
  const [paused, setPaused] = useState(false)
  const [groups, setGroups] = useState<Group[]>([])
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [cat, setCat] = useState<Category | 'all'>('all')
  const [kind, setKind] = useState<MatchKind | 'all'>('all')
  const [keepRule, setKeepRule] = useState<KeepRule>('suggested')
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<Sort>('size')
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [limit, setLimit] = useState(40)
  const [active, setActive] = useState<{ groupHash: string; fileId: string } | null>(null)
  const [showInspector, setShowInspector] = useState(true)
  const [preview, setPreview] = useState<{ files: FileEntry[]; groupHash?: string } | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [summary, setSummary] = useState<null | { n: number; bytes: number; failed: string[] }>(null)
  const [msg, setMsg] = useState('')
  const [toast, setToast] = useState('')
  const [dragging, setDragging] = useState(false)
  const [recovered, setRecovered] = useState(() => Number(localStorage.getItem('clearcopy:recovered') || 0))
  const [last, setLast] = useState<null | { at: number; files: number; folders: number; ms: number; bytes: number }>(null)
  const [installPrompt, setInstallPrompt] = useState<any>(null)
  const [isStandalone, setIsStandalone] = useState(() => typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches)
  const ctl = useRef<Ctl>({ paused: false, cancelled: false })
  const scanRoots = useRef<Root[]>([])
  const fallbackInput = useRef<HTMLInputElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!toast) return
    const id = setTimeout(() => setToast(''), 3200)
    return () => clearTimeout(id)
  }, [toast])

  useEffect(() => {
    const onPrompt = (e: Event) => { e.preventDefault(); setInstallPrompt(e) }
    const onInstalled = () => { setInstallPrompt(null); setIsStandalone(true); setToast('Clearcopy installed as a desktop app.') }
    window.addEventListener('beforeinstallprompt', onPrompt)
    window.addEventListener('appinstalled', onInstalled)
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt)
      window.removeEventListener('appinstalled', onInstalled)
    }
  }, [])

  /* ---------- folders ---------- */
  async function addDir(dir: any) {
    for (const r of roots) {
      if (!r.dir) continue
      if (await r.dir.isSameEntry(dir)) return setMsg(`“${dir.name}” is already in the list.`)
      const insideExisting = await r.dir.resolve?.(dir).catch(() => null)
      if (insideExisting) return setMsg(`“${dir.name}” is already covered inside “${r.name}”.`)
      const containsExisting = await dir.resolve?.(r.dir).catch(() => null)
      if (containsExisting) return setMsg(`“${r.name}” is inside “${dir.name}” — remove “${r.name}” first to avoid scanning files twice.`)
    }
    setRoots(r => [...r, { name: dir.name, dir }]); setMsg('')
  }
  async function pickFolder() {
    if (!hasFSA) return fallbackInput.current?.click()
    try { await addDir(await (window as any).showDirectoryPicker({ id: 'clearcopy' })) }
    catch (e: any) {
      if (e.name !== 'AbortError') {
        setMsg(`Couldn’t open that folder (${e.message}). Browsers block top-level folders like Downloads — try a subfolder or click “Scan read-only”.`)
      }
    }
  }
  function onFallback(files: FileList | null) {
    if (!files?.length) return
    const arr = Array.from(files)
    const firstRel = ((arr[0] as any).webkitRelativePath as string) || ''
    const name = firstRel.split('/')[0] || 'Selected folder'
    const dup = roots.some(r => r.files && r.name === name && r.files.length === arr.length && ((r.files[0] as any).webkitRelativePath || '') === firstRel)
    if (dup) setMsg(`“${name}” is already in the list.`)
    else { setRoots(r => [...r, { name, files: arr }]); setMsg('') }
    if (fallbackInput.current) fallbackInput.current.value = ''
  }
  async function onDrop(ev: React.DragEvent) {
    ev.preventDefault(); setDragging(false)
    for (const it of Array.from(ev.dataTransfer.items)) {
      try {
        const h = await (it as any).getAsFileSystemHandle?.()
        if (h?.kind === 'directory') await addDir(h)
        else setMsg('Drop folders only. Dropped files can’t be scanned for duplicates on their own.')
      } catch (e: any) {
        setMsg(`Couldn’t open dropped folder (${e?.message || 'access blocked'}). Try a subfolder or click “Scan read-only”.`)
      }
    }
  }

  /* ---------- scan ---------- */
  async function start() {
    const c: Ctl = { paused: false, cancelled: false }
    ctl.current = c; setPaused(false); scanRoots.current = roots
    setSel(new Set()); setMsg(''); setPhase('scan'); setProg({ ...P0, phase: 'index', startedAt: Date.now() })
    try {
      const t0 = Date.now()
      const stats = { folders: 0, errors: 0, changed: 0 }
      const entries: FileEntry[] = []
      const norm = (s: string) => s.split(',').map(x => x.trim().toLowerCase().replace(/^\./, '')).filter(Boolean)
      const opt = {
        excludeDirs: new Set(exDirs.split(',').map(x => x.trim().toLowerCase()).filter(Boolean)),
        excludeExts: new Set(norm(exExts)),
      }
      let cur = ''
      const upd = throttle(() => setProg(p => ({ ...p, folder: cur, indexed: entries.length, folders: stats.folders })), 100)
      for (let i = 0; i < roots.length; i++) await indexRoot(roots[i], i, opt, c, entries, f => { cur = f; upd() }, stats)
      if (c.cancelled) return cancelled()

      setProg(p => ({ ...p, phase: 'hash', indexed: entries.length, folders: stats.folders }))
      const exactGs = await hashCandidates(entries, c, patch => setProg(p => ({ ...p, ...patch })), stats, minSize)
      if (c.cancelled) return cancelled()

      const nameGs = matchCopyNames ? findCopyNameGroups(entries, exactGs, minSize) : []
      const visualGs = matchVisual
        ? await findVisualImageGroups(entries, [...exactGs, ...nameGs], c, patch => setProg(p => ({ ...p, ...patch })), minSize)
        : []
      if (c.cancelled) return cancelled()

      const gs = [...exactGs, ...nameGs, ...visualGs]
      gs.sort((a, b) => groupSavings(b) - groupSavings(a))
      setGroups(gs); setOpen(new Set(gs.slice(0, 8).map(g => g.hash))); setLimit(40)
      setActive(gs.length ? { groupHash: gs[0].hash, fileId: gs[0].keep } : null)
      setCat('all'); setKind('all'); setKeepRule('suggested'); setQ('')
      setLast({ at: Date.now(), files: entries.length, folders: stats.folders, ms: Date.now() - t0, bytes: entries.reduce((s, e) => s + e.size, 0) })
      setProg(p => ({ ...p, phase: 'done' })); setPhase('results')
    } catch (e: any) {
      c.cancelled = true
      setPhase('home')
      setMsg(`Scan stopped due to an unexpected error: ${e?.message || String(e)}`)
    }
  }
  function cancelled() { setPhase('home'); setMsg('Scan cancelled. Nothing was changed.') }
  function togglePause() { ctl.current.paused = !ctl.current.paused; setPaused(ctl.current.paused) }

  /* ---------- derived ---------- */
  const view = useMemo(() => {
    const t = q.trim().toLowerCase()
    const g = groups.filter(x =>
      (kind === 'all' || x.kind === kind) &&
      (cat === 'all' || x.files.some(f => f.category === cat)) &&
      (!t || x.files.some(f => f.name.toLowerCase().includes(t) || f.path.toLowerCase().includes(t))),
    )
    const by: Record<Sort, (a: Group, b: Group) => number> = {
      size: (a, b) => groupSavings(b) - groupSavings(a),
      name: (a, b) => a.files[0].name.localeCompare(b.files[0].name),
      date: (a, b) => Math.max(...b.files.map(f => f.mtime)) - Math.max(...a.files.map(f => f.mtime)),
      folder: (a, b) => a.files[0].path.localeCompare(b.files[0].path),
    }
    return [...g].sort(by[sort])
  }, [groups, cat, kind, q, sort])

  const exactCount = groups.filter(g => g.kind === 'exact').length
  const nameCount = groups.filter(g => g.kind === 'name').length
  const visualCount = groups.filter(g => g.kind === 'visual').length
  const kindTypes = [exactCount > 0, nameCount > 0, visualCount > 0].filter(Boolean).length

  const catCounts = useMemo(() => {
    const m = new Map<Category, number>()
    for (const g of groups) {
      const seenCat = new Set<Category>()
      for (const f of g.files) {
        if (!seenCat.has(f.category)) { seenCat.add(f.category); m.set(f.category, (m.get(f.category) ?? 0) + 1) }
      }
    }
    return m
  }, [groups])

  const dupCopies = groups.reduce((s, g) => s + g.files.length - 1, 0)
  const recoverable = groups.reduce((s, g) => s + groupSavings(g), 0)
  const byCat = CATEGORIES.map(c => ({ c, bytes: groups.filter(g => g.files[0].category === c).reduce((s, g) => s + groupSavings(g), 0) })).filter(x => x.bytes > 0)
  const chosen = Array.from(new Map(groups.flatMap(g => g.files.filter(f => sel.has(f.id))).map(f => [f.id, f])).values())
  const chosenBytes = chosen.reduce((s, f) => s + f.size, 0)
  const chosenGroups = groups.filter(g => g.files.some(f => sel.has(f.id))).length
  const canDelete = chosen.length > 0 && chosen.every(f => f.handle && f.parent)
  const visibleGroups = view.slice(0, limit)
  const allVisibleOpen = visibleGroups.length > 0 && visibleGroups.every(g => open.has(g.hash))

  const inspectedGroup = useMemo(() => {
    if (!visibleGroups.length && !groups.length) return undefined
    const found = active ? groups.find(g => g.hash === active.groupHash) : undefined
    return found ?? visibleGroups[0] ?? groups[0]
  }, [active, groups, visibleGroups])

  const inspectedFile = useMemo(() => {
    if (!inspectedGroup) return undefined
    return inspectedGroup.files.find(f => f.id === active?.fileId) ?? inspectedGroup.files.find(f => f.id === inspectedGroup.keep) ?? inspectedGroup.files[0]
  }, [inspectedGroup, active])

  /* ---------- keyboard shortcuts (desktop UX) ---------- */
  useEffect(() => {
    if (phase !== 'results' || preview || confirm || summary) return
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const tag = (e.target as HTMLElement | null)?.tagName
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        e.preventDefault()
        searchRef.current?.focus()
        return
      }
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        if (e.key === 'Escape' && e.target === searchRef.current) {
          setQ('')
          searchRef.current?.blur()
        }
        return
      }
      if (!visibleGroups.length) return
      const idx = Math.max(0, visibleGroups.findIndex(g => g.hash === inspectedGroup?.hash))
      if (e.key === 'ArrowDown' || e.key === 'j') {
        e.preventDefault()
        const next = visibleGroups[Math.min(visibleGroups.length - 1, idx + 1)]
        setActive({ groupHash: next.hash, fileId: next.keep })
      } else if (e.key === 'ArrowUp' || e.key === 'k') {
        e.preventDefault()
        const prev = visibleGroups[Math.max(0, idx - 1)]
        setActive({ groupHash: prev.hash, fileId: prev.keep })
      } else if ((e.key === 'Enter' || e.key === 'o') && inspectedGroup) {
        e.preventDefault()
        setOpen(o => { const n = new Set(o); n.has(inspectedGroup.hash) ? n.delete(inspectedGroup.hash) : n.add(inspectedGroup.hash); return n })
      } else if (e.key === 'c' && inspectedGroup && inspectedGroup.files.some(isPreviewable)) {
        e.preventDefault()
        setPreview({ files: inspectedGroup.files, groupHash: inspectedGroup.hash })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [phase, preview, confirm, summary, visibleGroups, inspectedGroup])

  /* ---------- selection ---------- */
  function toggle(id: string) {
    const n = new Set(sel)
    if (n.has(id)) n.delete(id)
    else {
      n.add(id)
      if (groups.some(gr => gr.files.some(f => f.id === id) && gr.files.every(f => n.has(f.id)))) {
        return setMsg('Keep at least one copy in every group.')
      }
    }
    setMsg(''); setSel(n)
  }

  function setGroupKeep(groupHash: string, fileId: string) {
    setGroups(gs => gs.map(g => (g.hash === groupHash ? { ...g, keep: fileId } : g)))
    setSel(s => { const n = new Set(s); n.delete(fileId); return n })
  }

  function applyKeepRule(targetGroups: Group[], rule: KeepRule) {
    const targets = new Set(targetGroups.map(g => g.hash))
    const nextGroups = groups.map(g => (targets.has(g.hash) ? { ...g, keep: pickKeep(g.files, rule).id } : g))
    setGroups(nextGroups)
    setSel(s => {
      const n = new Set(s)
      for (const g of nextGroups) {
        if (!targets.has(g.hash)) continue
        for (const f of g.files) n.delete(f.id)
        for (const f of g.files) {
          if (f.id === g.keep) continue
          n.add(f.id)
          if (nextGroups.some(gr => gr.files.some(x => x.id === f.id) && gr.files.every(x => n.has(x.id)))) n.delete(f.id)
        }
      }
      return n
    })
  }

  const clearGroup = (g: Group) => setSel(s => { const n = new Set(s); g.files.forEach(f => n.delete(f.id)); return n })
  const toggleAllVisible = () => setOpen(o => {
    const n = new Set(o)
    if (allVisibleOpen) visibleGroups.forEach(g => n.delete(g.hash))
    else visibleGroups.forEach(g => n.add(g.hash))
    return n
  })

  /* ---------- deletion ---------- */
  async function doDelete() {
    setBusy(true)
    const failed: string[] = []
    const deleted = new Set<string>()
    let bytes = 0
    try {
      if (groups.some(g => g.files.every(f => sel.has(f.id)))) throw new Error('A group would lose every copy.')
      const granted = new Set<number>()
      for (const f of chosen) {
        const root = scanRoots.current[f.rootIdx]
        if (!root?.dir || !f.parent || !f.handle) { failed.push(`${f.path} — outside the scanned folders or read-only`); continue }
        if (!granted.has(f.rootIdx)) {
          if ((await root.dir.requestPermission({ mode: 'readwrite' })) !== 'granted') { failed.push(`${f.path} — write permission denied`); continue }
          granted.add(f.rootIdx)
        }
        try {
          const cur: File = await f.handle.getFile()
          if (cur.size !== f.size || cur.lastModified !== f.mtime) { failed.push(`${f.path} — changed since the scan, skipped`); continue }
          await f.parent.removeEntry(f.name)
          deleted.add(f.id); bytes += f.size
        } catch (e: any) { failed.push(`${f.path} — ${e.message}`) }
      }
    } catch (e: any) { failed.push(e.message) }
    setGroups(gs => gs.map(g => {
      const files = g.files.filter(f => !deleted.has(f.id))
      if (files.length < 2) return null
      const keep = files.some(f => f.id === g.keep) ? g.keep : pickKeep(files, keepRule).id
      return { ...g, files, keep }
    }).filter((g): g is Group => g !== null))
    setSel(new Set())
    const total = recovered + bytes
    setRecovered(total); localStorage.setItem('clearcopy:recovered', String(total))
    setBusy(false); setConfirm(false); setSummary({ n: deleted.size, bytes, failed })
  }

  /* ---------- render ---------- */
  return (
    <div className="flex min-h-screen flex-col bg-paper lg:h-screen lg:overflow-hidden">
      {/* Desktop Titlebar */}
      <header className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-line bg-white px-3 sm:px-4">
        <div className="flex items-center gap-3">
          <button className="flex items-center gap-2 text-sm font-extrabold tracking-tight" onClick={() => phase !== 'scan' && setPhase('home')}>
            <span className="grid size-7 place-items-center rounded-lg bg-ink text-white"><Copy size={14} /></span>
            <span>Clearcopy</span>
          </button>
          {last && phase !== 'scan' && (
            <nav className="flex items-center rounded-lg border border-line bg-paper p-0.5 text-xs font-semibold" aria-label="Workspace views">
              <button onClick={() => setPhase('home')} className={`rounded-md px-2.5 py-1 transition ${phase === 'home' ? 'bg-white text-ink shadow-xs' : 'text-mute hover:text-ink'}`}>Setup</button>
              <button onClick={() => setPhase('results')} className={`rounded-md px-2.5 py-1 transition ${phase === 'results' ? 'bg-white text-ink shadow-xs' : 'text-mute hover:text-ink'}`}>Results <span className="hidden sm:inline">({groups.length})</span></button>
            </nav>
          )}
        </div>
        <div className="flex items-center gap-2">
          {recovered > 0 && (
            <span className="hidden rounded-full border border-accent/30 bg-accent/10 px-2.5 py-1 font-mono text-[11px] font-semibold text-[#047a41] sm:inline-flex">
              Recovered {fmtBytes(recovered)}
            </span>
          )}
          {phase === 'results' && groups.length > 0 && (
            <button
              onClick={() => setShowInspector(v => !v)}
              className={`hidden xl:inline-flex ${ghost} !px-2.5 !py-1.5`}
              title={showInspector ? 'Hide inspector pane' : 'Show inspector pane'}
              aria-pressed={showInspector}
            >
              <PanelRight size={14} />Inspector
            </button>
          )}
          {installPrompt && !isStandalone && (
            <button
              onClick={async () => { await installPrompt.prompt(); setInstallPrompt(null) }}
              className={`${ghost} !px-2.5 !py-1.5`}
              aria-label="Install app"
              title="Install app"
            >
              <Download size={14} /><span className="hidden sm:inline">Install app</span>
            </button>
          )}
          <span className="hidden items-center gap-1.5 text-xs font-medium text-mute md:flex"><ShieldCheck size={14} className="text-accent" />100% local</span>
        </div>
      </header>

      {/* Main Split-Pane Workspace */}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        {/* Left Sidebar: Scope, Options & Results Filters */}
        <aside className={`cc-scroll hidden shrink-0 border-b border-line bg-white lg:block lg:w-[300px] lg:overflow-y-auto lg:border-b-0 lg:border-r ${phase === 'scan' ? 'pointer-events-none opacity-55' : ''}`}>
          <div className="space-y-5 p-4">
            {/* Folders */}
            <section>
              <div className="mb-2 flex items-center justify-between">
                <h2 className="text-[11px] font-bold uppercase tracking-wider text-mute">Folders ({roots.length})</h2>
                {roots.length > 0 && <button className="text-[11px] font-semibold text-mute hover:text-ink" onClick={() => setRoots([])}>Clear</button>}
              </div>
              {roots.length === 0 ? (
                <p className="rounded-xl border border-dashed border-line bg-paper/60 px-3 py-4 text-center text-xs text-mute">No folders added yet.</p>
              ) : (
                <ul className="divide-y divide-line rounded-xl border border-line">
                  {roots.map((r, i) => (
                    <li key={i} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                      <span className="flex min-w-0 items-center gap-2">
                        <Folder size={14} className="shrink-0 text-ink/70" />
                        <span className="truncate font-semibold">{r.name}</span>
                        <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${r.files ? 'bg-amber-50 text-amber-800' : 'bg-accent/15 text-[#047a41]'}`}>
                          {r.files ? 'read-only' : 'rw'}
                        </span>
                      </span>
                      <button aria-label={`Remove ${r.name}`} className="rounded p-1 text-mute hover:bg-neutral-100 hover:text-ink" onClick={() => setRoots(roots.filter((_, j) => j !== i))}><X size={13} /></button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="mt-2.5 flex gap-1.5">
                <button className={`${primary} flex-1`} onClick={pickFolder}><Folder size={14} />{roots.length ? 'Add folder' : 'Choose folder'}</button>
                {hasFSA && <button className={ghost} onClick={() => fallbackInput.current?.click()} title="Read-only picker (works on Downloads)">Read-only</button>}
              </div>
            </section>

            {/* Scan Options */}
            <section className="border-t border-line pt-4">
              <h2 className="mb-2.5 text-[11px] font-bold uppercase tracking-wider text-mute">Scan Rules</h2>
              <div className="space-y-2.5">
                <label className="block text-xs font-semibold">Skip folders
                  <input value={exDirs} onChange={e => setExDirs(e.target.value)} className="mt-1 w-full rounded-lg border border-line bg-paper/40 px-2.5 py-1.5 text-xs font-normal" placeholder="node_modules, .git" /></label>
                <div className="grid grid-cols-2 gap-2">
                  <label className="block text-xs font-semibold">Skip ext
                    <input value={exExts} onChange={e => setExExts(e.target.value)} className="mt-1 w-full rounded-lg border border-line bg-paper/40 px-2.5 py-1.5 text-xs font-normal" placeholder="tmp, log" /></label>
                  <label className="block text-xs font-semibold">Min size
                    <select value={minSize} onChange={e => setMinSize(Number(e.target.value))} className="mt-1 w-full rounded-lg border border-line bg-white px-2 py-1.5 text-xs font-normal">
                      {MIN_SIZES.map(([label, bytes]) => <option key={bytes} value={bytes}>{label}</option>)}
                    </select>
                  </label>
                </div>
                <div className="space-y-2 rounded-xl bg-paper p-2.5">
                  <label className="flex cursor-pointer items-start gap-2 text-xs">
                    <input type="checkbox" checked={matchCopyNames} onChange={e => setMatchCopyNames(e.target.checked)} className="mt-0.5 size-3.5 accent-black" />
                    <span><b className="font-semibold">Copy-named files</b><span className="block text-[11px] text-mute"><code className="font-mono">hi.jpeg</code> & <code className="font-mono">hi(1).jpeg</code></span></span>
                  </label>
                  <label className="flex cursor-pointer items-start gap-2 text-xs">
                    <input type="checkbox" checked={matchVisual} onChange={e => setMatchVisual(e.target.checked)} className="mt-0.5 size-3.5 accent-black" />
                    <span><b className="font-semibold">Similar photos</b><span className="block text-[11px] text-mute">Resized / recompressed</span></span>
                  </label>
                </div>
                <button className={`${primary} w-full !py-2.5`} disabled={!roots.length || phase === 'scan'} onClick={start}>
                  <ScanSearch size={15} />{last ? 'Rescan folders' : 'Start scan'}
                </button>
              </div>
            </section>

            {/* Sidebar Results Filters */}
            {phase === 'results' && groups.length > 0 && (
              <section className="space-y-3 border-t border-line pt-4">
                <h2 className="text-[11px] font-bold uppercase tracking-wider text-mute">Filter Results</h2>
                {kindTypes > 1 && (
                  <div className="space-y-1">
                    {([
                      ['all', `All matches`, groups.length],
                      ['exact', `Exact duplicates`, exactCount],
                      ['name', `Copy names`, nameCount],
                      ['visual', `Similar photos`, visualCount],
                    ] as [MatchKind | 'all', string, number][]).filter(([, , n]) => n > 0).map(([k, label, n]) => (
                      <button
                        key={k}
                        onClick={() => setKind(k)}
                        className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${kind === k ? 'bg-ink text-white' : 'text-ink hover:bg-paper'}`}
                      >
                        <span>{label}</span>
                        <span className={`font-mono text-[11px] ${kind === k ? 'text-white/80' : 'text-mute'}`}>{n}</span>
                      </button>
                    ))}
                  </div>
                )}

                <div>
                  <p className="mb-1.5 text-[11px] font-semibold text-mute">File type</p>
                  <div className="flex flex-wrap gap-1">
                    <button onClick={() => setCat('all')} className={`rounded-md border px-2 py-1 text-[11px] font-semibold transition ${cat === 'all' ? 'border-ink bg-ink text-white' : 'border-line bg-white hover:bg-paper'}`}>All</button>
                    {CATEGORIES.filter(c => catCounts.has(c)).map(c => (
                      <button key={c} onClick={() => setCat(c)} className={`rounded-md border px-2 py-1 text-[11px] font-semibold capitalize transition ${cat === c ? 'border-ink bg-ink text-white' : 'border-line bg-white hover:bg-paper'}`}>
                        {c} <span className="opacity-70">{catCounts.get(c)}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {recoverable > 0 && (
                  <div className="rounded-xl border border-line bg-paper/60 p-3">
                    <div className="mb-1.5 flex justify-between text-[11px] text-mute"><span>Recoverable</span><span className="font-mono font-semibold text-ink">{fmtBytes(recoverable)}</span></div>
                    <div className="flex h-2 overflow-hidden rounded-full bg-neutral-200">
                      {byCat.map(({ c, bytes }, i) => <div key={c} title={`${c}: ${fmtBytes(bytes)}`} style={{ width: `${(bytes / recoverable) * 100}%`, background: `rgb(var(--ink) / ${Math.max(0.2, 1 - i * 0.14)})` }} />)}
                    </div>
                  </div>
                )}
              </section>
            )}
          </div>
        </aside>
        <input ref={fallbackInput} type="file" className="hidden" multiple onChange={e => onFallback(e.target.files)} {...({ webkitdirectory: '' } as any)} />

        {/* Center Main Pane */}
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          {msg && (
            <div className="pop mx-4 mt-3 flex items-start justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-2.5 text-xs">
              <span className="flex gap-2"><AlertTriangle size={15} className="mt-0.5 shrink-0 text-amber-700" /><span>{msg}</span></span>
              <button aria-label="Dismiss" onClick={() => setMsg('')}><X size={15} /></button>
            </div>
          )}

          {phase === 'home' && (
            <div className="cc-scroll flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8">
              <div className="mx-auto max-w-3xl">
                <h1 className="text-2xl font-extrabold tracking-tight sm:text-3xl lg:text-4xl">Find the copies you don’t need.</h1>
                <p className="mt-2 max-w-2xl text-sm leading-relaxed text-mute sm:mt-2.5">
                  Compare multiple folders locally for bit-exact duplicates, copy-named pairs like <code className="font-mono text-ink">hi(1).jpeg</code>, and visually similar photos. Review everything side-by-side before removing a single file.
                </p>

                <div
                  onDragOver={e => { e.preventDefault(); setDragging(true) }} onDragLeave={() => setDragging(false)} onDrop={onDrop}
                  className={`bg-dots mt-5 rounded-2xl border-2 border-dashed p-5 text-center transition sm:mt-6 sm:p-10 ${dragging ? 'border-ink bg-white ring-4 ring-ink/5 shadow-sm' : 'border-neutral-300 bg-white/85 hover:border-neutral-400'}`}
                >
                  <div className={`mx-auto mb-3 grid size-11 place-items-center rounded-xl border border-line bg-white shadow-xs transition sm:size-12 ${dragging ? 'scale-105' : ''}`}>
                    <FolderPlus className="text-ink" size={22} strokeWidth={1.75} />
                  </div>
                  <p className="text-sm font-semibold">{roots.length ? `${roots.length} folder${roots.length === 1 ? '' : 's'} ready to scan` : 'Choose a folder to get started'}</p>
                  <p className="mb-4 mt-1 text-xs text-mute">Drop folders here or choose them from your device. Everything is scanned locally.</p>
                  <div className="hidden flex-wrap justify-center gap-2 lg:flex">
                    <button className={primary} onClick={pickFolder}><Folder size={15} />{roots.length ? 'Add another folder' : 'Choose folder'}</button>
                    {hasFSA && <button className={ghost} onClick={() => fallbackInput.current?.click()}>Scan read-only</button>}
                  </div>
                  <div className="space-y-2 text-left lg:hidden">
                    {roots.length > 0 && (
                      <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-white">
                        {roots.map((r, i) => (
                          <li key={`${r.name}-${i}`} className="flex min-h-11 items-center gap-2 px-3 text-xs">
                            <Folder size={14} className="shrink-0 text-mute" />
                            <span className="min-w-0 flex-1 truncate font-semibold">{r.name}</span>
                            <span className="shrink-0 text-[10px] text-mute">{r.files ? 'Read-only' : 'Can delete'}</span>
                            <button aria-label={`Remove ${r.name}`} className="grid size-9 shrink-0 place-items-center rounded-lg text-mute hover:bg-paper" onClick={() => setRoots(roots.filter((_, j) => j !== i))}><X size={15} /></button>
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="grid grid-cols-2 gap-2">
                      <button className={roots.length ? ghost : primary} onClick={pickFolder}><Folder size={15} />{roots.length ? 'Add folder' : 'Choose folder'}</button>
                      {hasFSA && <button className={ghost} onClick={() => fallbackInput.current?.click()}>Read-only</button>}
                    </div>
                    <button className={`${primary} w-full !py-2.5`} disabled={!roots.length} onClick={start}>
                      <ScanSearch size={15} />{last ? 'Rescan folders' : 'Start scan'}
                    </button>
                  </div>
                </div>

                <details className="mt-4 rounded-xl border border-line bg-white p-3.5 lg:hidden">
                  <summary className="cursor-pointer text-xs font-semibold">Advanced scan options</summary>
                  <div className="mt-3 space-y-3">
                    <label className="block text-xs font-semibold">Skip folders
                      <input value={exDirs} onChange={e => setExDirs(e.target.value)} className="mt-1 min-h-10 w-full rounded-lg border border-line bg-paper/40 px-3 text-sm font-normal" placeholder="node_modules, .git" />
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="block text-xs font-semibold">Skip file types
                        <input value={exExts} onChange={e => setExExts(e.target.value)} className="mt-1 min-h-10 w-full rounded-lg border border-line bg-paper/40 px-3 text-sm font-normal" placeholder="tmp, log" />
                      </label>
                      <label className="block text-xs font-semibold">Minimum size
                        <select value={minSize} onChange={e => setMinSize(Number(e.target.value))} className="mt-1 min-h-10 w-full rounded-lg border border-line bg-white px-2.5 text-sm font-normal">
                          {MIN_SIZES.map(([label, bytes]) => <option key={bytes} value={bytes}>{label}</option>)}
                        </select>
                      </label>
                    </div>
                    <label className="flex min-h-10 cursor-pointer items-center gap-2 text-xs"><input type="checkbox" checked={matchCopyNames} onChange={e => setMatchCopyNames(e.target.checked)} className="size-4 accent-black" /><span>Find copy-named files</span></label>
                    <label className="flex min-h-10 cursor-pointer items-center gap-2 text-xs"><input type="checkbox" checked={matchVisual} onChange={e => setMatchVisual(e.target.checked)} className="size-4 accent-black" /><span>Find visually similar photos</span></label>
                  </div>
                </details>

                <div className="mt-5 hidden gap-3 lg:grid lg:grid-cols-3">
                  {[
                    ['1. Add folders', 'Combine folders like Photos and Backup to catch cross-folder copies.'],
                    ['2. Fast local scan', 'Size grouping + head/tail pre-hashing + Web Worker SHA-256 & photo dHash.'],
                    ['3. Inspect & clean', 'Use the desktop inspector or Compare popup before deleting or copying paths.'],
                  ].map(([t, d]) => (
                    <div key={t} className="rounded-xl border border-line bg-white p-4">
                      <div className="text-xs font-bold">{t}</div>
                      <p className="mt-1 text-xs leading-relaxed text-mute">{d}</p>
                    </div>
                  ))}
                </div>

                {hasFSA ? (
                  <p className="mt-4 hidden rounded-xl border border-line bg-white p-3.5 text-xs leading-relaxed text-mute sm:block">
                    Browsers block full access on top-level folders like <b>Downloads</b>, <b>Desktop</b>, or <b>Documents</b> (“contains system files”). Pick a subfolder inside Downloads for direct deletion, or click <b>Scan read-only</b> to scan Downloads and export cleanup paths or an <code className="font-mono text-ink">rm</code> command.
                  </p>
                ) : (
                  <p className="mt-4 hidden rounded-xl border border-line bg-white p-3.5 text-xs leading-relaxed text-mute sm:block">
                    This browser runs in read-only mode: you can scan and inspect duplicates, then copy paths to remove them yourself. Use Chrome, Edge or Brave for direct in-app deletion and PWA install.
                  </p>
                )}
              </div>
            </div>
          )}

          {phase === 'scan' && (
            <div className="grid flex-1 place-items-center p-6">
              <ScanView p={prog} paused={paused} showVisual={matchVisual} onPause={togglePause} onCancel={() => { ctl.current.cancelled = true }} />
            </div>
          )}

          {phase === 'results' && (
            <>
              {/* Desktop Workspace Toolbar */}
              <div className="grid grid-cols-2 items-center gap-2 border-b border-line bg-white px-3 py-2.5 sm:flex sm:px-4">
                <div className="relative col-span-2 min-w-0 sm:min-w-48 sm:flex-1">
                  <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-mute" />
                  <input
                    ref={searchRef}
                    value={q}
                    onChange={e => setQ(e.target.value)}
                    placeholder="Search names or paths  (/)"
                    className="min-h-10 w-full rounded-lg border border-line bg-paper/50 py-1.5 pl-8 pr-3 text-sm focus:bg-white sm:text-xs"
                  />
                </div>
                <select value={sort} onChange={e => setSort(e.target.value as Sort)} className="min-h-10 min-w-0 rounded-lg border border-line bg-white px-2.5 py-1.5 text-xs font-medium" aria-label="Sort groups">
                  <option value="size">Largest savings</option><option value="name">File name</option><option value="date">Newest</option><option value="folder">Folder</option>
                </select>
                <div className="col-span-2 flex min-w-0 items-center rounded-lg border border-line bg-white p-0.5 sm:col-span-1">
                  <select value={keepRule} onChange={e => setKeepRule(e.target.value as KeepRule)} className="min-h-9 min-w-0 flex-1 rounded-md bg-transparent px-2 py-1 text-xs font-medium focus:outline-none" aria-label="Keep rule">
                    <option value="suggested">Keep: Suggested</option>
                    <option value="largest">Keep: Largest</option>
                    <option value="newest">Keep: Newest</option>
                    <option value="oldest">Keep: Oldest</option>
                  </select>
                  <button className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-md bg-ink px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-ink/85" onClick={() => applyKeepRule(view, keepRule)}>
                    <Sparkles size={12} />Select extras
                  </button>
                </div>
                {visibleGroups.length > 0 && (
                  <button className={`${ghost} col-span-2 sm:col-span-1`} onClick={toggleAllVisible}><ChevronsUpDown size={13} />{allVisibleOpen ? 'Collapse' : 'Expand'}</button>
                )}
              </div>

              {groups.length > 0 && (
                <div className="cc-scroll space-y-2 overflow-x-auto border-b border-line bg-white px-3 py-2.5 lg:hidden">
                  {kindTypes > 1 && <div className="flex w-max gap-1.5">
                    {([
                      ['all', 'All matches', groups.length], ['exact', 'Exact', exactCount], ['name', 'Copy names', nameCount], ['visual', 'Similar photos', visualCount],
                    ] as [MatchKind | 'all', string, number][]).filter(([, , n]) => n > 0).map(([k, label, n]) => (
                      <button key={k} onClick={() => setKind(k)} className={`min-h-9 whitespace-nowrap rounded-full border px-3 text-xs font-semibold ${kind === k ? 'border-ink bg-ink text-white' : 'border-line bg-white text-ink'}`}>{label} <span className="opacity-70">{n}</span></button>
                    ))}
                  </div>}
                  <div className="flex w-max gap-1.5">
                    <button onClick={() => setCat('all')} className={`min-h-9 whitespace-nowrap rounded-full border px-3 text-xs font-semibold ${cat === 'all' ? 'border-ink bg-ink text-white' : 'border-line bg-white'}`}>All types</button>
                    {CATEGORIES.filter(c => catCounts.has(c)).map(c => (
                      <button key={c} onClick={() => setCat(c)} className={`min-h-9 whitespace-nowrap rounded-full border px-3 text-xs font-semibold capitalize ${cat === c ? 'border-ink bg-ink text-white' : 'border-line bg-white'}`}>{c} <span className="opacity-70">{catCounts.get(c)}</span></button>
                    ))}
                  </div>
                </div>
              )}

              {/* Group List */}
              <div className="cc-scroll flex-1 overflow-y-auto p-3 sm:p-4">
                {groups.length === 0 ? (
                  <div className="mx-auto mt-10 max-w-md rounded-2xl border border-line bg-white p-12 text-center">
                    <Check className="mx-auto mb-3 text-accent" />
                    <p className="font-semibold">Nothing to clean up here.</p>
                    <p className="mt-1 text-xs text-mute">Every file in the scanned folders looks unique under your current rules.</p>
                  </div>
                ) : view.length === 0 ? (
                  <p className="rounded-xl border border-line bg-white p-10 text-center text-xs text-mute">No groups match these filters.</p>
                ) : (
                  <>
                    <div className="mb-2.5 flex items-center justify-between text-[11px] text-mute">
                      <span>Showing <b className="font-semibold text-ink">{visibleGroups.length}</b> of <b className="font-semibold text-ink">{view.length}</b> groups</span>
                      <span className="hidden lg:inline">Keys: <kbd className="rounded border border-line bg-white px-1 font-mono">↑</kbd> <kbd className="rounded border border-line bg-white px-1 font-mono">↓</kbd> navigate · <kbd className="rounded border border-line bg-white px-1 font-mono">Enter</kbd> expand · <kbd className="rounded border border-line bg-white px-1 font-mono">c</kbd> compare</span>
                    </div>
                    <div className="space-y-2.5">
                      {visibleGroups.map(g => (
                        <GroupCard
                          key={g.hash}
                          g={g}
                          sel={sel}
                          isOpen={open.has(g.hash)}
                          isFocused={inspectedGroup?.hash === g.hash}
                          activeFileId={inspectedFile?.id}
                          onFocusGroup={() => setActive({ groupHash: g.hash, fileId: g.keep })}
                          onOpen={() => { setActive({ groupHash: g.hash, fileId: g.keep }); setOpen(o => { const n = new Set(o); n.has(g.hash) ? n.delete(g.hash) : n.add(g.hash); return n }) }}
                          onToggle={toggle}
                          onInspect={f => setActive({ groupHash: g.hash, fileId: f.id })}
                          onKeep={id => setGroupKeep(g.hash, id)}
                          onExtras={() => applyKeepRule([g], keepRule)}
                          onClear={() => clearGroup(g)}
                          onPreview={fs => setPreview({ files: fs, groupHash: g.hash })}
                          onCopy={p => { navigator.clipboard?.writeText(p); setToast('Path copied to clipboard.') }}
                        />
                      ))}
                    </div>
                    {view.length > limit && (
                      <button className={`${ghost} mx-auto mt-4`} onClick={() => setLimit(l => l + 40)}>Show more ({view.length - limit} left)</button>
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </main>

        {/* Right Desktop Inspector Pane */}
        {phase === 'results' && groups.length > 0 && showInspector && inspectedGroup && inspectedFile && (
          <aside className="hidden xl:flex xl:w-[340px] xl:shrink-0 xl:flex-col xl:border-l xl:border-line bg-white">
            <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
              <div className="min-w-0">
                <h2 className="text-xs font-bold uppercase tracking-wider text-mute">Inspector</h2>
              </div>
              {inspectedGroup.files.some(isPreviewable) && (
                <button className={`${ghost} !px-2.5 !py-1`} onClick={() => setPreview({ files: inspectedGroup.files, groupHash: inspectedGroup.hash })}>
                  <Maximize2 size={12} />Compare all
                </button>
              )}
            </div>
            <div className="cc-scroll flex-1 space-y-4 overflow-y-auto p-4">
              <div className="grid min-h-44 place-items-center overflow-hidden rounded-xl border border-line bg-neutral-100">
                <Media e={inspectedFile} big />
              </div>

              <div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${BADGE[inspectedGroup.kind].cls}`}>{BADGE[inspectedGroup.kind].label}</span>
                  {sel.has(inspectedFile.id) ? (
                    <span className="rounded-full bg-danger/10 px-2 py-0.5 text-[11px] font-semibold text-danger">{inspectedFile.handle ? 'Will delete' : 'Selected'}</span>
                  ) : inspectedGroup.keep === inspectedFile.id ? (
                    <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-semibold text-[#047a41]">Keeping</span>
                  ) : null}
                </div>
                <h3 className="mt-2 break-all text-sm font-bold">{inspectedFile.name}</h3>
                <p className="mt-0.5 break-all text-xs text-mute">{inspectedFile.path}</p>
              </div>

              <dl className="divide-y divide-line rounded-xl border border-line text-xs">
                {[
                  ['Size', fmtBytes(inspectedFile.size)],
                  ['Type', inspectedFile.ext ? `${inspectedFile.ext.toUpperCase()} (${inspectedFile.category})` : inspectedFile.category],
                  ['Modified', fmtDate(inspectedFile.mtime)],
                  ['Folder', dirOf(inspectedFile.path) || inspectedFile.path],
                ].map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-3 px-3 py-2">
                    <dt className="text-mute">{k}</dt>
                    <dd className="truncate text-right font-mono font-medium text-ink" title={v}>{v}</dd>
                  </div>
                ))}
              </dl>

              <div className="flex flex-wrap gap-1.5">
                {inspectedGroup.keep !== inspectedFile.id && (
                  <button className={ghost} onClick={() => setGroupKeep(inspectedGroup.hash, inspectedFile.id)}>Keep this</button>
                )}
                <button
                  className={sel.has(inspectedFile.id) ? primary : `${ghost} text-danger`}
                  onClick={() => toggle(inspectedFile.id)}
                >
                  {sel.has(inspectedFile.id) ? 'Deselect' : 'Select to delete'}
                </button>
                <button className={ghost} onClick={() => { navigator.clipboard?.writeText(inspectedFile.path); setToast('Path copied to clipboard.') }}>
                  <Copy size={13} />Copy path
                </button>
              </div>

              <div className="border-t border-line pt-3">
                <p className="mb-2 text-[11px] font-bold uppercase tracking-wider text-mute">Copies in group ({inspectedGroup.files.length})</p>
                <ul className="space-y-1">
                  {inspectedGroup.files.map(f => {
                    const isCur = f.id === inspectedFile.id
                    const isKeep = f.id === inspectedGroup.keep
                    const isSel = sel.has(f.id)
                    return (
                      <li key={f.id}>
                        <button
                          onClick={() => setActive({ groupHash: inspectedGroup.hash, fileId: f.id })}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition ${isCur ? 'border-ink bg-paper font-semibold' : 'border-line bg-white hover:bg-paper/60'}`}
                        >
                          <span className="min-w-0 flex-1 truncate">{f.name}</span>
                          <span className="shrink-0 font-mono text-[11px] text-mute">{fmtBytes(f.size)}</span>
                          {isSel ? (
                            <span className="size-2 shrink-0 rounded-full bg-danger" title="Selected" />
                          ) : isKeep ? (
                            <span className="size-2 shrink-0 rounded-full bg-accent" title="Keeping" />
                          ) : null}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
            </div>
          </aside>
        )}
      </div>

      {/* Bottom Desktop Status & Action Bar */}
      <footer className="sticky bottom-0 z-20 flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-2 border-t border-line bg-white/95 px-3 py-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] text-xs backdrop-blur lg:static lg:h-11 lg:min-h-0 lg:flex-nowrap lg:px-4 lg:py-0">
        <div className="flex min-w-0 items-center gap-3 text-mute">
          {phase === 'scan' ? (
            <span className="truncate font-mono">Scanning {prog.folder || '…'}</span>
          ) : last ? (
            <span className="truncate">
              <b className="font-mono text-ink">{last.files.toLocaleString()}</b> files · <b className="font-mono text-ink">{last.folders.toLocaleString()}</b> folders · <b className="font-mono text-ink">{groups.length}</b> groups · <b className="font-mono text-[#047a41]">{fmtBytes(recoverable)}</b> recoverable
            </span>
          ) : (
            <span>Ready — add folders to scan locally.</span>
          )}
        </div>
        {phase === 'results' && sel.size > 0 && (
          <div className="flex w-full shrink-0 items-center justify-end gap-2 sm:w-auto">
            <span className="hidden sm:inline"><b>{sel.size}</b> selected (<span className="font-mono">{fmtBytes(chosenBytes)}</span>)</span>
            <button className={`${ghost} !py-1`} onClick={() => setSel(new Set())}>Clear</button>
            <button className={`${primary} !py-1`} onClick={() => setConfirm(true)}><Trash2 size={13} />Review & delete</button>
          </div>
        )}
      </footer>

      {toast && (
        <div role="status" aria-live="polite" className="pop fixed bottom-20 right-3 z-50 flex max-w-[calc(100vw-1.5rem)] items-center gap-2.5 rounded-xl bg-ink px-4 py-2.5 text-xs font-semibold text-white shadow-lg sm:bottom-14 sm:right-5">
          <Check size={14} className="text-accent" />
          <span>{toast}</span>
          <button aria-label="Dismiss notification" className="ml-1 rounded p-0.5 text-white/70 hover:text-white" onClick={() => setToast('')}><X size={13} /></button>
        </div>
      )}

      {preview && (() => {
        const grp = preview.groupHash ? groups.find(g => g.hash === preview.groupHash) : undefined
        return (
          <Modal wide lightDismiss onClose={() => setPreview(null)}>
            {titleId => (
              <>
                <div className="flex items-center justify-between gap-3 border-b border-line px-6 py-4">
                  <div className="min-w-0">
                    <h1 id={titleId} className="truncate text-lg font-extrabold">
                      {preview.files.length > 1 ? `Compare copies (${preview.files.length})` : preview.files[0].name}
                    </h1>
                    <p className="text-xs text-mute">
                      {grp ? `${BADGE[grp.kind].label} · choose which copy to keep or delete` : 'Local file preview'}
                    </p>
                  </div>
                  <button className="rounded-lg p-1.5 text-mute hover:bg-neutral-100 hover:text-ink" aria-label="Close" onClick={() => setPreview(null)}><X size={18} /></button>
                </div>
                <div className="cc-scroll flex-1 overflow-auto p-6">
                  <div className={`grid gap-4 ${preview.files.length > 1 ? 'md:grid-cols-2' : ''}`}>
                    {preview.files.map(f => {
                      const isKeep = grp?.keep === f.id
                      const isSel = sel.has(f.id)
                      return (
                        <figure key={f.id} className={`flex flex-col rounded-xl border p-3 transition ${isSel ? 'border-danger/40 bg-red-50/40' : isKeep ? 'border-accent/40 bg-emerald-50/30' : 'border-line bg-white'}`}>
                          <div className="grid min-h-52 place-items-center overflow-hidden rounded-lg bg-neutral-100"><Media e={f} big /></div>
                          <figcaption className="mt-3 flex flex-1 flex-col justify-between gap-2.5 text-xs text-mute">
                            <div className="break-all">
                              <div className="mb-1 flex flex-wrap items-center gap-1.5">
                                <b className="text-sm text-ink">{f.name}</b>
                                {isSel && <span className="rounded-full bg-danger/10 px-2 py-0.5 text-[11px] font-semibold text-danger">{f.handle ? 'Will delete' : 'Selected'}</span>}
                                {!isSel && isKeep && <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-semibold text-[#047a41]">Keeping</span>}
                              </div>
                              <span className="block">{f.path}</span>
                              <span className="mt-0.5 block font-mono">{fmtBytes(f.size)} · {fmtDate(f.mtime)}</span>
                            </div>
                            {grp && (
                              <div className="flex flex-wrap gap-1.5 border-t border-line pt-2.5">
                                {!isKeep && (
                                  <button className="rounded-lg border border-line bg-white px-2.5 py-1 text-xs font-semibold text-ink hover:bg-neutral-50" onClick={() => setGroupKeep(grp.hash, f.id)}>Keep this</button>
                                )}
                                <button
                                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${isSel ? 'bg-ink text-white hover:bg-ink/85' : 'border border-line bg-white text-danger hover:bg-red-50'}`}
                                  onClick={() => toggle(f.id)}
                                >
                                  {isSel ? 'Deselect' : 'Select to delete'}
                                </button>
                              </div>
                            )}
                          </figcaption>
                        </figure>
                      )
                    })}
                  </div>
                </div>
                <div className="flex items-center justify-end gap-2 border-t border-line bg-paper/70 px-6 py-3.5">
                  <button autoFocus className={primary} onClick={() => setPreview(null)}>Done</button>
                </div>
              </>
            )}
          </Modal>
        )
      })()}

      {confirm && (
        <Modal lightDismiss={!busy} locked={busy} onClose={() => !busy && setConfirm(false)}>
          {titleId => (
            <>
              <div className="flex items-start justify-between gap-3 border-b border-line px-6 py-4">
                <div className="flex items-center gap-3">
                  <span className={`grid size-9 shrink-0 place-items-center rounded-xl ${canDelete ? 'bg-danger/10 text-danger' : 'bg-amber-100 text-amber-900'}`}>
                    {canDelete ? <Trash2 size={18} /> : <Terminal size={18} />}
                  </span>
                  <div>
                    <h1 id={titleId} className="text-lg font-extrabold">{canDelete ? `Delete ${chosen.length} files?` : `Review ${chosen.length} selected files`}</h1>
                    <p className="text-xs text-mute">{fmtBytes(chosenBytes)} across {chosenGroups} groups · 1 copy stays in every group</p>
                  </div>
                </div>
                <button disabled={busy} className="rounded-lg p-1.5 text-mute hover:bg-neutral-100 hover:text-ink disabled:opacity-40" aria-label="Close" onClick={() => setConfirm(false)}><X size={18} /></button>
              </div>
              <div className="cc-scroll flex-1 overflow-auto p-6">
                <ul className="cc-scroll max-h-60 divide-y divide-line overflow-auto rounded-xl border border-line text-xs">
                  {chosen.map(f => <li key={f.id} className="flex justify-between gap-3 px-3 py-2.5"><span className="break-all">{f.path}</span><span className="shrink-0 font-mono text-mute">{f.ext || 'file'} · {fmtBytes(f.size)}</span></li>)}
                </ul>
                {canDelete ? (
                  <p className="mt-4 flex gap-2.5 rounded-xl border border-danger/20 bg-red-50/60 p-3.5 text-xs leading-relaxed text-ink">
                    <AlertTriangle size={16} className="mt-0.5 shrink-0 text-danger" />
                    <span><b>These files will be deleted permanently.</b> Browsers can’t reach the Recycle Bin or Trash, so this can’t be undone. Your browser will ask for write access to the scanned folders.</span>
                  </p>
                ) : (
                  <p className="mt-4 rounded-xl border border-line bg-paper p-3.5 text-xs leading-relaxed text-mute">
                    This scan includes read-only folders, so Clearcopy can’t delete files directly. Copy the paths or a shell <code className="font-mono text-ink">rm</code> command (run it from the parent of your scanned folder).
                  </p>
                )}
              </div>
              <div className="flex flex-wrap justify-end gap-2 border-t border-line bg-paper/70 px-6 py-4">
                <button autoFocus className={ghost} disabled={busy} onClick={() => setConfirm(false)}>Cancel</button>
                {canDelete ? (
                  <button className={`${btn} bg-danger text-white hover:opacity-90`} disabled={busy} onClick={doDelete}><Trash2 size={16} />{busy ? 'Deleting…' : 'Delete permanently'}</button>
                ) : (
                  <>
                    <button className={ghost} onClick={() => { navigator.clipboard?.writeText(`rm -- ${chosen.map(f => shellQuote(f.path)).join(' ')}`); setConfirm(false); setToast('Copied rm command to clipboard.') }}>
                      <Terminal size={15} />Copy rm command
                    </button>
                    <button className={primary} onClick={() => { navigator.clipboard?.writeText(chosen.map(f => f.path).join('\n')); setConfirm(false); setToast('Copied paths to clipboard.') }}>
                      <Copy size={15} />Copy paths
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </Modal>
      )}

      {summary && (
        <Modal lightDismiss onClose={() => setSummary(null)}>
          {titleId => (
            <>
              <div className="flex items-center justify-between gap-3 border-b border-line px-6 py-4">
                <div className="flex items-center gap-3">
                  <span className="grid size-9 place-items-center rounded-xl bg-accent/15 text-[#047a41]"><Check size={18} /></span>
                  <div>
                    <h1 id={titleId} className="text-lg font-extrabold">{summary.n} files deleted</h1>
                    <p className="text-xs text-mute">{fmtBytes(summary.bytes)} recovered · Total: {fmtBytes(recovered)}</p>
                  </div>
                </div>
                <button className="rounded-lg p-1.5 text-mute hover:bg-neutral-100 hover:text-ink" aria-label="Close" onClick={() => setSummary(null)}><X size={18} /></button>
              </div>
              {summary.failed.length > 0 && (
                <div className="cc-scroll flex-1 overflow-auto p-6">
                  <p className="mb-2 text-xs font-semibold">{summary.failed.length} couldn’t be deleted</p>
                  <ul className="cc-scroll max-h-44 space-y-1.5 overflow-auto rounded-xl border border-line bg-paper p-3 text-xs text-mute">{summary.failed.map((f, i) => <li key={i} className="break-all">{f}</li>)}</ul>
                </div>
              )}
              <div className="border-t border-line bg-paper/70 px-6 py-4">
                <button autoFocus className={`${primary} w-full`} onClick={() => setSummary(null)}>Done</button>
              </div>
            </>
          )}
        </Modal>
      )}
    </div>
  )
}

function ScanView({ p, paused, showVisual, onPause, onCancel }: {
  p: Progress; paused: boolean; showVisual: boolean; onPause: () => void; onCancel: () => void
}) {
  const pct = p.hashTotal ? Math.min(100, (p.hashed / p.hashTotal) * 100) : 0
  const eta = p.speed > 0 ? Math.max(0, (p.bytesTotal - p.bytesDone) / p.speed) : 0
  const heading = paused
    ? 'Scan paused'
    : p.phase === 'index' ? 'Looking through your folders'
    : p.phase === 'visual' ? 'Checking visual similarity'
    : 'Comparing file contents'
  return (
    <section className="w-full max-w-xl rounded-2xl border border-line bg-white p-5 shadow-xs sm:p-7">
      <h1 className="text-xl font-extrabold">{heading}</h1>
      <p className="mt-1 truncate font-mono text-xs text-mute">{p.folder || '…'}</p>

      <div className="mt-6 space-y-5">
        <Step label="Indexing" detail={`${p.indexed.toLocaleString()} files · ${p.folders.toLocaleString()} folders`} pct={p.phase === 'index' ? null : 100} />
        <Step
          label="Hashing"
          detail={p.phase === 'index' ? 'Waiting for index' : p.phase === 'visual' ? 'Complete' : `${p.hashed.toLocaleString()} / ${p.hashTotal.toLocaleString()} files`}
          pct={p.phase === 'index' ? 0 : p.phase === 'visual' ? 100 : pct}
        />
        {showVisual && (
          <Step
            label="Visual similarity"
            detail={p.phase === 'visual' ? `${p.hashed.toLocaleString()} / ${p.hashTotal.toLocaleString()} photos` : 'Waiting for hash'}
            pct={p.phase === 'visual' ? pct : 0}
          />
        )}
      </div>

      <dl className="mt-6 grid grid-cols-3 gap-3 text-center">
        {[
          ['Duplicates so far', p.dupCopies.toLocaleString()],
          ['Speed', p.speed ? `${fmtBytes(p.speed)}/s` : '—'],
          ['Time left', p.phase === 'hash' && p.bytesDone > 0 ? (eta < 60 ? `${Math.ceil(eta)}s` : `${Math.ceil(eta / 60)} min`) : '—'],
        ].map(([k, v]) => <div key={k} className="rounded-xl bg-paper p-3"><dd className="font-mono text-lg tabular-nums">{v}</dd><dt className="text-xs text-mute">{k}</dt></div>)}
      </dl>

      <div className="mt-6 flex gap-2">
        <button className={ghost} onClick={onPause}>{paused ? <><Play size={14} />Resume</> : <><Pause size={14} />Pause</>}</button>
        <button className={ghost} onClick={onCancel}><X size={14} />Cancel</button>
      </div>
    </section>
  )
}

function Step({ label, detail, pct }: { label: string; detail: string; pct: number | null }) {
  return (
    <div>
      <div className="mb-1.5 flex justify-between text-sm"><span className="font-semibold">{label}</span><span className="text-xs text-mute">{detail}</span></div>
      <div className="relative h-2 overflow-hidden rounded-full bg-neutral-100">
        {pct === null
          ? <div className="absolute h-full w-1/3 rounded-full bg-ink" style={{ animation: 'bar 1.2s ease-in-out infinite' }} />
          : <div className="h-full rounded-full bg-ink transition-all duration-300" style={{ width: `${pct}%` }} />}
      </div>
    </div>
  )
}

function GroupCard(props: {
  g: Group; sel: Set<string>; isOpen: boolean; isFocused: boolean; activeFileId?: string
  onFocusGroup: () => void; onOpen: () => void; onToggle: (id: string) => void; onInspect: (f: FileEntry) => void
  onKeep: (id: string) => void; onExtras: () => void; onClear: () => void; onPreview: (f: FileEntry[]) => void; onCopy: (p: string) => void
}) {
  const { g, sel, isOpen, isFocused, activeFileId } = props
  const head = g.files.find(f => f.id === g.keep) ?? g.files[0]
  const canCompare = g.files.some(isPreviewable)
  const Icon = ICON[head.category]
  const savings = groupSavings(g)
  const badge = BADGE[g.kind]
  return (
    <article
      onClick={props.onFocusGroup}
      className={`rounded-xl border bg-white transition ${isFocused ? 'border-ink/40 ring-2 ring-ink/5' : 'border-line'}`}
    >
      <div className="flex flex-wrap items-center gap-2.5 px-3.5 py-2.5">
        <button onClick={e => { e.stopPropagation(); props.onOpen() }} className="flex min-w-0 flex-1 items-center gap-2.5 text-left" aria-expanded={isOpen}>
          {isOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          <Icon size={17} className="shrink-0" />
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold">{head.name}</span>
            {g.kind === 'exact' ? (
              <span className="text-xs text-mute">{g.files.length} identical · {fmtBytes(g.size)} each · <b className="font-semibold text-ink">{fmtBytes(savings)}</b> recoverable</span>
            ) : (
              <span className="text-xs text-mute">{g.files.length} {g.kind === 'visual' ? 'similar photos' : 'copy-named'} · <b className="font-semibold text-ink">{fmtBytes(savings)}</b> extras · contents differ</span>
            )}
          </span>
        </button>
        <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${badge.cls}`} title={badge.title}>{badge.label}</span>
        {canCompare && <button className={`${ghost} !px-2.5 !py-1`} onClick={e => { e.stopPropagation(); props.onPreview(g.files) }}><Maximize2 size={13} />Compare</button>}
        <button className={`${ghost} !px-2.5 !py-1`} onClick={e => { e.stopPropagation(); props.onExtras() }}>Select extras</button>
        {g.files.some(f => sel.has(f.id)) && <button className="text-xs font-semibold underline" onClick={e => { e.stopPropagation(); props.onClear() }}>Clear</button>}
      </div>
      {isOpen && (
        <ul className="divide-y divide-line border-t border-line">
          {g.files.map(f => (
            <Row
              key={f.id} f={f} keep={f.id === g.keep} checked={sel.has(f.id)} active={f.id === activeFileId}
              onInspect={() => props.onInspect(f)}
              onToggle={() => props.onToggle(f.id)} onKeep={() => props.onKeep(f.id)}
              onPreview={() => props.onPreview([f])} onCopy={() => props.onCopy(f.path)}
            />
          ))}
        </ul>
      )}
    </article>
  )
}

function Row({ f, keep, checked, active, onInspect, onToggle, onKeep, onPreview, onCopy }: {
  f: FileEntry; keep: boolean; checked: boolean; active: boolean
  onInspect: () => void; onToggle: () => void; onKeep: () => void; onPreview: () => void; onCopy: () => void
}) {
  const [meta, setMeta] = useState('')
  return (
    <li
      onClick={e => { e.stopPropagation(); onInspect() }}
      onDoubleClick={e => { e.stopPropagation(); onPreview() }}
      className={`flex cursor-pointer items-center gap-3 px-3.5 py-2.5 transition ${checked ? 'bg-red-50/55' : keep ? 'bg-emerald-50/35' : active ? 'bg-paper' : 'hover:bg-paper/60'}`}
    >
      <input type="checkbox" checked={checked} onClick={e => e.stopPropagation()} onChange={onToggle} className="size-4 accent-black" aria-label={`Select ${f.path}`} />
      <button onClick={e => { e.stopPropagation(); onPreview() }} className="size-12 shrink-0 overflow-hidden rounded-lg bg-neutral-100" aria-label={`Preview ${f.name}`}><Media e={f} onMeta={setMeta} /></button>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate text-sm font-semibold">{f.name}</span>
          {checked && <span className="shrink-0 rounded-full bg-danger/10 px-2 py-0.5 text-[11px] font-semibold text-danger">{f.handle ? 'Will delete' : 'Selected'}</span>}
          {!checked && keep && <span className="shrink-0 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-semibold text-[#047a41]" title="Marked to keep in this group.">Keeping</span>}
          {!keep && <button onClick={e => { e.stopPropagation(); onKeep() }} className="rounded px-1.5 py-0.5 text-[11px] font-semibold text-mute hover:bg-neutral-200/60 hover:text-ink">Keep this</button>}
        </div>
        <div className="truncate text-xs text-mute" title={f.path}>{dirOf(f.path)}</div>
        <div className="text-[11px] text-mute"><span className="font-mono">{fmtBytes(f.size)}</span> · {f.ext ? f.ext.toUpperCase() : 'File'} · {fmtDate(f.mtime)}{meta && ` · ${meta}`}</div>
      </div>
      <button onClick={e => { e.stopPropagation(); onCopy() }} className="rounded p-1.5 text-mute hover:bg-neutral-200/60 hover:text-ink" aria-label="Copy path" title="Copy path"><Copy size={14} /></button>
    </li>
  )
}

/** Lazily loads local previews (images, videos, audio, PDFs, or text snippets) once near the viewport; nothing leaves the browser. */
function Media({ e, big, onMeta }: { e: FileEntry; big?: boolean; onMeta?: (s: string) => void }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(Boolean(big) || typeof IntersectionObserver === 'undefined')
  const [url, setUrl] = useState<string>()
  const [text, setText] = useState<string>()
  const [bad, setBad] = useState(false)
  const isVisual = e.category === 'image' || e.category === 'video'
  const isAudio = big && e.category === 'audio'
  const isPdf = big && e.ext === 'pdf'
  const isText = big && TEXT_EXT.has(e.ext)
  const needsLoad = isVisual || isAudio || isPdf || isText

  useEffect(() => {
    if (visible || !needsLoad || !hostRef.current) return
    const io = new IntersectionObserver(
      entries => { if (entries.some(x => x.isIntersecting)) { setVisible(true); io.disconnect() } },
      { rootMargin: '240px' },
    )
    io.observe(hostRef.current)
    return () => io.disconnect()
  }, [visible, needsLoad])

  useEffect(() => {
    if (!visible) return
    let u: string | undefined, dead = false
    setBad(false); setUrl(undefined); setText(undefined)
    if (isVisual || isAudio || isPdf) {
      getFile(e).then(f => { if (!dead) { u = URL.createObjectURL(f); setUrl(u) } }).catch(() => !dead && setBad(true))
    } else if (isText) {
      getFile(e).then(f => f.slice(0, 4096).text()).then(t => { if (!dead) setText(t) }).catch(() => !dead && setBad(true))
    }
    return () => { dead = true; if (u) URL.revokeObjectURL(u) }
  }, [e.id, big, visible])

  const Icon = ICON[e.category]
  if (isText && text !== undefined && !bad) {
    return <pre className="cc-scroll max-h-64 w-full overflow-auto whitespace-pre-wrap break-words p-4 text-left font-mono text-xs leading-relaxed text-ink">{text || '(empty file)'}</pre>
  }
  if (isPdf && url && !bad) {
    return <iframe src={url} title={e.name} className="h-[52vh] w-full rounded border-0 bg-white" />
  }
  if (isAudio && url && !bad) {
    return (
      <div className="flex w-full flex-col items-center gap-3 p-6">
        <Music size={32} className="text-mute" />
        <audio src={url} controls className="w-full" onError={() => setBad(true)} />
      </div>
    )
  }
  if (!isVisual || bad || !url) {
    return <div ref={hostRef} className="grid size-full place-items-center p-6 text-mute"><Icon size={big ? 36 : 20} strokeWidth={1.5} /></div>
  }
  const cls = big ? 'max-h-[55vh] w-full object-contain' : 'size-full object-cover'
  return e.category === 'image'
    ? <img src={url} alt={e.name} loading="lazy" className={cls} onError={() => setBad(true)} onLoad={ev => onMeta?.(`${ev.currentTarget.naturalWidth}×${ev.currentTarget.naturalHeight}`)} />
    : <video src={url} className={cls} muted controls={big} preload="metadata" onError={() => setBad(true)} onLoadedMetadata={ev => onMeta?.(`${ev.currentTarget.videoWidth}×${ev.currentTarget.videoHeight} · ${fmtDur(ev.currentTarget.duration)}`)} />
}

/** Native modal <dialog> with focus management, scroll containment, Esc support, and optional light-dismiss fallback. */
function Modal({ children, onClose, wide, lightDismiss, locked }: {
  children: (titleId: string) => ReactNode; onClose: () => void; wide?: boolean; lightDismiss?: boolean; locked?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const onCloseRef = useRef(onClose)
  const lockedRef = useRef(locked)
  const lightRef = useRef(lightDismiss)
  onCloseRef.current = onClose
  lockedRef.current = locked
  lightRef.current = lightDismiss
  const closedby = locked ? 'none' : lightDismiss ? 'any' : 'closerequest'

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (!d.open) d.showModal()

    const onCancel = (e: Event) => {
      if (lockedRef.current) e.preventDefault()
    }
    const onNativeClose = () => onCloseRef.current()
    d.addEventListener('cancel', onCancel)
    d.addEventListener('close', onNativeClose)

    let cleanLightDismiss = () => {}
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e: PointerEvent) => {
        const r = d.getBoundingClientRect()
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
      }
      let pressedOutside = false
      const onDown = (e: PointerEvent) => { pressedOutside = outside(e) }
      const onUp = (e: PointerEvent) => {
        if (lightRef.current && !lockedRef.current && pressedOutside && outside(e)) d.close()
      }
      d.addEventListener('pointerdown', onDown)
      d.addEventListener('pointerup', onUp)
      cleanLightDismiss = () => { d.removeEventListener('pointerdown', onDown); d.removeEventListener('pointerup', onUp) }
    }

    return () => {
      d.removeEventListener('cancel', onCancel)
      d.removeEventListener('close', onNativeClose)
      cleanLightDismiss()
      if (d.open) d.close()
    }
  }, [])

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      {...({ closedby } as any)}
      className={`cc-dialog max-h-[90vh] w-[calc(100%-2rem)] overflow-hidden ${wide ? 'max-w-5xl' : 'max-w-lg'}`}
    >
      {children(titleId)}
    </dialog>
  )
}
