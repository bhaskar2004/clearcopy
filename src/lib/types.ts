export type Category = 'image' | 'video' | 'audio' | 'document' | 'archive' | 'application' | 'other'

export interface Root {
  name: string
  dir?: any // FileSystemDirectoryHandle (File System Access API)
  files?: File[] // fallback mode (webkitdirectory) — read-only
}

export interface FileEntry {
  id: string
  name: string
  ext: string
  mime: string
  size: number
  mtime: number
  path: string // display path, starts with the root folder name
  rootIdx: number
  category: Category
  handle?: any // FileSystemFileHandle
  parent?: any // FileSystemDirectoryHandle — needed for removeEntry
  file?: File // fallback mode only
}

export type MatchKind = 'exact' | 'name' | 'visual'
export type KeepRule = 'suggested' | 'largest' | 'newest' | 'oldest'

export interface Group { hash: string; kind: MatchKind; size: number; files: FileEntry[]; keep: string }

export interface Progress {
  phase: 'idle' | 'index' | 'hash' | 'visual' | 'done'
  folder: string
  indexed: number
  folders: number
  hashed: number
  hashTotal: number
  bytesDone: number
  bytesTotal: number
  dupCopies: number
  speed: number
  errors: number
  changed: number
  startedAt: number
}

export interface Ctl { paused: boolean; cancelled: boolean }
