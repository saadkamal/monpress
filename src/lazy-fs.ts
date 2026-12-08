/**
 * Files whose bytes arrive only when PHP first reads them.
 *
 * PHP's filesystem here is Emscripten's MEMFS, where a file node keeps its bytes in `node.contents` and its size in
 * `node.usedBytes`. A lazy file is a node created at its real size whose `contents` is a getter: the first read (or
 * write, or stat of the bytes) loads them once and replaces the getter with the plain value, so MEMFS never knows the
 * difference. Nothing in PHP, Emscripten or WordPress is patched for this. A WordPress request reads a few hundred of
 * its ~3,800 files, so most of a site's code never leaves its compressed pack.
 */
import { decodePack } from './pack-format.ts'
import { memoryPack, type PackSource } from './pack-store.ts'

/** The slice of Emscripten's FS this module uses. */
export interface EmscriptenFS {
  mkdirTree(path: string): void
  writeFile(path: string, data: Uint8Array | string): void
  readFile(path: string): Uint8Array
  readdir(path: string): string[]
  lookupPath(path: string, options?: { follow?: boolean }): { node: MemfsNode }
  getPath(node: MemfsNode): string
  isDir(mode: number): boolean
  isFile(mode: number): boolean
  analyzePath(path: string): { exists: boolean }
  stat(path: string): { mode: number; size: number }
  unlink(path: string): void
  rmdir(path: string): void
}

export interface MemfsNode {
  mode: number
  usedBytes: number
  contents: Uint8Array | null
  name: string
  parent: MemfsNode
  mount: { type: MemfsType }
  [key: symbol]: unknown
}

export interface MemfsType {
  stream_ops: { write: (...args: never[]) => number }
  node_ops: { setattr: (...args: never[]) => void }
}

const EMPTY = new Uint8Array(0)

export interface LazyStats {
  /** Files whose bytes have been loaded since boot. */
  loadedFiles: number
  loadedBytes: number
  /** Files unloaded again to stay inside the memory budget. */
  evictedFiles?: number
}

/**
 * Pack files whose bytes are loaded, oldest first, so they can be unloaded again: their bytes are still in the pack,
 * so unloading only puts the getter back. A file PHP wrote to since loading is left alone (its contents changed).
 */
export class LoadedFiles {
  private loaded = new Map<MemfsNode, { size: number; bytes: Uint8Array; reload: () => void }>()
  total = 0

  add(node: MemfsNode, bytes: Uint8Array, reload: () => void) {
    this.loaded.set(node, { size: bytes.length, bytes, reload })
    this.total += bytes.length
  }

  /** Unload the oldest files until at most `budget` bytes remain loaded. Returns the number unloaded. */
  trim(budget: number): number {
    let evicted = 0
    for (const [node, entry] of this.loaded) {
      if (this.total <= budget) break
      this.loaded.delete(node)
      this.total -= entry.size
      if (node.contents !== entry.bytes) continue
      entry.reload()
      evicted++
    }
    return evicted
  }
}

export function setLazyContents(node: MemfsNode, size: number, load: () => Uint8Array, stats?: LazyStats, loaded?: LoadedFiles): void {
  node.usedBytes = size
  const settle = (value: Uint8Array | null) => {
    Object.defineProperty(node, 'contents', { value, writable: true, configurable: true, enumerable: true })
  }
  Object.defineProperty(node, 'contents', {
    configurable: true,
    enumerable: true,
    get() {
      const bytes = load()
      if (bytes.length !== size) throw new Error(`Lazy file ${node.name}: loaded ${bytes.length} bytes, expected ${size}`)
      settle(bytes)
      loaded?.add(node, bytes, () => setLazyContents(node, size, load, stats, loaded))
      if (stats) {
        stats.loadedFiles++
        stats.loadedBytes += size
      }
      return bytes
    },
    set: settle,
  })
}

export function joinPath(dir: string, rel: string): string {
  return rel ? `${dir.replace(/\/+$/, '')}/${rel}` : dir
}

/** Create every directory and file of a pack under `mountPoint`, each file lazy. Returns the number of files. */
export function mountPack(FS: EmscriptenFS, pack: PackSource, mountPoint: string, stats?: LazyStats, loaded?: LoadedFiles): number {
  FS.mkdirTree(mountPoint)
  for (const dir of pack.index.dirs) FS.mkdirTree(joinPath(mountPoint, dir))
  for (const entry of pack.index.files) {
    const path = joinPath(mountPoint, entry[0])
    FS.writeFile(path, EMPTY)
    const node = FS.lookupPath(path).node
    node.mode = (node.mode & ~0o777) | (entry[5] & 0o777)
    setLazyContents(node, entry[1], () => pack.read(entry), stats, loaded)
  }
  return pack.index.files.length
}

export function mountPackBytes(FS: EmscriptenFS, bytes: Uint8Array, mountPoint: string, stats?: LazyStats, loaded?: LoadedFiles): PackSource {
  const pack = memoryPack(decodePack(bytes))
  mountPack(FS, pack, mountPoint, stats, loaded)
  return pack
}
