/**
 * The site's writable files, kept in the Durable Object's own SQLite storage.
 *
 * WordPress keeps its database in a SQLite file (WordPress's SQLite Database Integration, as in WordPress Playground),
 * and writes uploads and translations as ordinary files. They all live in PHP's in-memory filesystem while it runs.
 * This store makes them permanent without changing how PHP or SQLite see them:
 *
 *   - Every write PHP makes under a persisted root marks the touched 32 KB blocks dirty (a wrapper around MEMFS's
 *     write, installed at runtime; nothing is patched).
 *   - After each request, and before any request the site sends out, `persist()` writes the dirty blocks, new files,
 *     size changes and deletions in one synchronous transaction. Durable Objects commit it as a unit, and hold the
 *     response until it is durable, so a request's changes are saved all together or not at all.
 *   - At boot, persisted files are recreated at their real size and read back block by block only when PHP reads
 *     them (lazy-fs.ts). The database is real SQLite throughout: transactions, savepoints and functions work as
 *     WordPress expects, with no SQL translation of our own.
 *
 * Only data is persisted. A file PHP writes that could run as code (a .php file outside the translation format) is
 * never saved, so nothing a request writes can become code the site runs later.
 */
import { joinPath, setLazyContents, type EmscriptenFS, type LazyStats, type MemfsNode } from './lazy-fs.ts'

export const BLOCK_SIZE = 32 * 1024

/** The slice of a Durable Object's `ctx.storage.sql` this module uses (synchronous). */
export interface SqlLike {
  exec(query: string, ...bindings: any[]): { toArray(): Record<string, unknown>[] }
}

function rows<T>(sql: SqlLike, query: string, ...bindings: unknown[]): T[] {
  return sql.exec(query, ...bindings).toArray() as T[]
}

const DIRTY = Symbol('monpress.dirty')
const TRACKED = Symbol('monpress.tracked')

interface DirtyState {
  blocks: Set<number>
  resized: boolean
}

type WriteFn = (stream: { node: MemfsNode }, buffer: Uint8Array, offset: number, length: number, position: number, canOwn?: boolean) => number
type SetattrFn = (node: MemfsNode, attr: { size?: number }) => void

/** The parts of Emscripten's MEMFS object the store wraps. */
export interface MemfsInternals {
  stream_ops: { write: WriteFn }
  ops_table?: { file: { stream: { write: WriteFn }; node: { setattr: SetattrFn } } }
}

export interface PersistStats {
  filesWritten: number
  blocksWritten: number
  filesDeleted: number
}

/** Whether a path under a persisted root may be saved. Code is never persisted from PHP. */
export function persistable(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (/\.(php\d?|phtml|phar|phps|pht|pgif|shtml|htaccess)$/i.test(name) || name === '.htaccess' || name === '.user.ini') {
    // WordPress 6.5+ language packs are PHP files that return arrays (*.l10n.php); only those, only in languages/.
    return /\/wp-content\/languages\//.test(path) && /\.l10n\.php$/i.test(name)
  }
  return true
}

export class FileStore {
  private dirty = new Map<MemfsNode, DirtyState>()
  private installed = false

  constructor(
    private readonly sql: SqlLike,
    private readonly FS: EmscriptenFS,
    private readonly roots: string[],
    private readonly stats?: LazyStats,
  ) {
    sql.exec('CREATE TABLE IF NOT EXISTS mp_files (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mode INTEGER NOT NULL)')
    sql.exec('CREATE TABLE IF NOT EXISTS mp_blocks (path TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (path, idx))')
  }

  private underRoot(path: string): boolean {
    return this.roots.some((root) => path === root || path.startsWith(`${root}/`))
  }

  private tracked(node: MemfsNode): boolean {
    let flag = node[TRACKED] as boolean | undefined
    if (flag === undefined) {
      flag = this.underRoot(this.FS.getPath(node))
      node[TRACKED] = flag
    }
    return flag
  }

  private mark(node: MemfsNode, from: number, length: number, resized: boolean) {
    if ((length <= 0 && !resized) || !this.tracked(node)) return
    let state = this.dirty.get(node)
    if (!state) {
      state = { blocks: new Set(), resized: false }
      this.dirty.set(node, state)
      node[DIRTY] = state
    }
    if (length > 0) {
      for (let block = Math.floor(from / BLOCK_SIZE); block <= Math.floor((from + length - 1) / BLOCK_SIZE); block++) state.blocks.add(block)
    }
    if (resized) state.resized = true
  }

  /**
   * Wrap MEMFS's write and setattr once, so writes under the roots are tracked. MEMFS copies its functions into a table
   * per node type (`ops_table.file`) that every file node points at, so that table is what gets wrapped; the base
   * `stream_ops.write` is wrapped too, for msync, which calls it directly.
   */
  install(memfs: MemfsInternals) {
    if (this.installed) return
    if (!memfs.ops_table?.file) throw new Error('MEMFS has not built its file operations yet')
    this.installed = true
    const store = this
    const wrapWrite = (holder: { write: WriteFn }) => {
      const write = holder.write
      holder.write = function (this: unknown, stream, buffer, offset, length, position, canOwn) {
        const before = stream.node.usedBytes
        const written = write.call(this, stream, buffer, offset, length, position, canOwn)
        store.mark(stream.node, position, written, stream.node.usedBytes !== before)
        return written
      }
    }
    wrapWrite(memfs.ops_table.file.stream)
    if (memfs.stream_ops.write !== memfs.ops_table.file.stream.write) wrapWrite(memfs.stream_ops)
    const holder = memfs.ops_table.file.node
    const setattr = holder.setattr
    holder.setattr = function (this: unknown, node, attr) {
      setattr.call(this, node, attr)
      if (attr.size !== undefined) store.mark(node, attr.size, 0, true)
    }
  }

  /** Recreate every persisted file, lazily. */
  restore(): number {
    const restored = rows<{ path: string; size: number; mode: number }>(this.sql, 'SELECT path, size, mode FROM mp_files')
    for (const row of restored) {
      this.FS.mkdirTree(row.path.slice(0, row.path.lastIndexOf('/')) || '/')
      this.FS.writeFile(row.path, new Uint8Array(0))
      const node = this.FS.lookupPath(row.path).node
      node.mode = (node.mode & ~0o777) | (row.mode & 0o777)
      // A restored file is known to the store already; its creation above was not a change.
      this.dirty.delete(node)
      delete node[DIRTY]
      setLazyContents(node, row.size, () => this.readBlocks(row.path, row.size), this.stats)
    }
    return restored.length
  }

  private readBlocks(path: string, size: number): Uint8Array {
    const out = new Uint8Array(size)
    for (const row of rows<{ idx: number; data: ArrayBuffer }>(this.sql, 'SELECT idx, data FROM mp_blocks WHERE path = ? ORDER BY idx', path)) {
      const bytes = new Uint8Array(row.data)
      out.set(bytes.subarray(0, Math.max(0, Math.min(bytes.length, size - row.idx * BLOCK_SIZE))), row.idx * BLOCK_SIZE)
    }
    return out
  }

  /** Every file under the persisted roots, by path. */
  private walk(): Map<string, MemfsNode> {
    const files = new Map<string, MemfsNode>()
    const visit = (dir: string) => {
      if (!this.FS.analyzePath(dir).exists) return
      for (const name of this.FS.readdir(dir)) {
        if (name === '.' || name === '..') continue
        const path = joinPath(dir, name)
        const node = this.FS.lookupPath(path, { follow: false }).node
        if (this.FS.isDir(node.mode)) visit(path)
        else if (this.FS.isFile(node.mode)) files.set(path, node)
      }
    }
    for (const root of this.roots) visit(root)
    return files
  }

  private writeBlock(path: string, node: MemfsNode, idx: number) {
    const start = idx * BLOCK_SIZE
    const contents = node.contents ?? new Uint8Array(0)
    const end = Math.min(node.usedBytes, start + BLOCK_SIZE)
    if (start >= end) {
      this.sql.exec('DELETE FROM mp_blocks WHERE path = ? AND idx = ?', path, idx)
      return
    }
    this.sql.exec('INSERT OR REPLACE INTO mp_blocks (path, idx, data) VALUES (?, ?, ?)', path, idx, contents.slice(start, end))
  }

  /**
   * Save what changed since the last call. Synchronous on purpose: with no await inside, the Durable Object commits
   * every statement here as one atomic write.
   */
  persist(): PersistStats {
    const stats: PersistStats = { filesWritten: 0, blocksWritten: 0, filesDeleted: 0 }
    const known = new Map(rows<{ path: string; size: number }>(this.sql, 'SELECT path, size FROM mp_files').map((row) => [row.path, row.size]))
    const current = this.walk()
    for (const path of known.keys()) {
      if (current.has(path) && persistable(path)) continue
      this.sql.exec('DELETE FROM mp_blocks WHERE path = ?', path)
      this.sql.exec('DELETE FROM mp_files WHERE path = ?', path)
      stats.filesDeleted++
    }
    for (const [path, node] of current) {
      if (!persistable(path)) continue
      const size = known.get(path)
      const state = node[DIRTY] as DirtyState | undefined
      const isNew = size === undefined
      if (!isNew && !state && size === node.usedBytes) continue
      const blocks = Math.ceil(node.usedBytes / BLOCK_SIZE)
      if (isNew || !state) {
        // New here (created, copied or renamed into a root) or changed without a tracked write: write it whole.
        this.sql.exec('DELETE FROM mp_blocks WHERE path = ?', path)
        for (let idx = 0; idx < blocks; idx++) this.writeBlock(path, node, idx)
        stats.blocksWritten += blocks
      } else {
        for (const idx of state.blocks) {
          if (idx < blocks) this.writeBlock(path, node, idx)
          stats.blocksWritten++
        }
        if (state.resized) {
          this.sql.exec('DELETE FROM mp_blocks WHERE path = ? AND idx >= ?', path, blocks)
          if (blocks > 0) this.writeBlock(path, node, blocks - 1)
        }
      }
      this.sql.exec('INSERT OR REPLACE INTO mp_files (path, size, mode) VALUES (?, ?, ?)', path, node.usedBytes, node.mode & 0o777)
      stats.filesWritten++
    }
    for (const node of this.dirty.keys()) delete node[DIRTY]
    this.dirty.clear()
    return stats
  }

  /** A stored file's bytes without loading it into PHP's filesystem (uploads served to browsers), or null. */
  read(path: string): Uint8Array | null {
    const row = rows<{ size: number }>(this.sql, 'SELECT size FROM mp_files WHERE path = ?', path)[0]
    return row ? this.readBlocks(path, row.size) : null
  }

  /** Total bytes stored, for status. */
  size(): number {
    return rows<{ total: number | null }>(this.sql, 'SELECT SUM(size) AS total FROM mp_files')[0]?.total ?? 0
  }
}
