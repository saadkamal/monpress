/**
 * The site's code packs, kept in the site's own storage instead of in memory.
 *
 * A site runs WordPress core and a theme from the catalog: about 31 MB of compressed packs. Held in memory, they sat
 * beside PHP's 64 MiB of WebAssembly memory and the files PHP had read, and a site's isolate (128 MB for everything)
 * was reset over and over while a build wrote to it (UAT, 20 November 2026). Most of those bytes are scripts, images
 * and fonts that only browsers ask for.
 *
 * So the first boot with a pack copies it from the catalog into the Durable Object's SQLite storage, checked against
 * its checksum, in 1 MiB parts per file; every later boot reads only its index. A file's bytes are read from storage
 * when PHP first reads the file (synchronously, as PHP's reads are) or streamed to a browser that asks for it, and are
 * never all in memory at once. Packs no longer in the site's manifest are removed from storage.
 */
import { inflateSync } from 'fflate'
import { Codec, decodePack, readPackFile, type DecodedPack, type PackFileEntry, type PackIndex } from './pack-format.ts'
import type { SqlLike } from './file-store.ts'

/** Stored bytes per row. Durable Object SQLite values are limited to 2 MB; a few core scripts are larger than that. */
export const PACK_PART_BYTES = 1024 * 1024

/** One pack's files, wherever their bytes are. */
export interface PackSource {
  index: PackIndex
  /** A file's bytes, decompressed. Synchronous, because PHP's file reads are. */
  read(entry: PackFileEntry): Uint8Array
  /** A file's bytes as a stream, decompressed as it goes, so a large script never sits whole in memory. */
  stream(entry: PackFileEntry): ReadableStream<Uint8Array>
}

function inflated(entry: PackFileEntry, stored: Uint8Array): Uint8Array {
  const [path, size, , , codec] = entry
  if (codec === Codec.Stored) return stored
  const out = inflateSync(stored, { out: new Uint8Array(size) })
  if (out.length !== size) throw new Error(`Pack file ${path} inflated to ${out.length} bytes, expected ${size}`)
  return out
}

function decompressed(entry: PackFileEntry, stored: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  return entry[4] === Codec.Deflate ? stored.pipeThrough(new DecompressionStream('deflate-raw') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>) : stored
}

/** A pack held in memory (tests, tools). */
export function memoryPack(pack: DecodedPack): PackSource {
  return {
    index: pack.index,
    read: (entry) => readPackFile(pack, entry),
    stream(entry) {
      const [, , offset, length] = entry
      const stored = pack.bytes.slice(pack.dataStart + offset, pack.dataStart + offset + length)
      return decompressed(entry, new Blob([stored]).stream() as ReadableStream<Uint8Array>)
    },
  }
}

export class PackStore {
  constructor(
    private readonly sql: SqlLike,
    /** Runs its function as one atomic write (a Durable Object's `ctx.storage.transactionSync`). */
    private readonly atomically: <T>(work: () => T) => T = (work) => work(),
  ) {
    sql.exec('CREATE TABLE IF NOT EXISTS mp_packs (name TEXT PRIMARY KEY, idx TEXT NOT NULL, bytes INTEGER NOT NULL)')
    sql.exec('CREATE TABLE IF NOT EXISTS mp_pack_parts (pack TEXT NOT NULL, path TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (pack, path, part))')
  }

  has(name: string): boolean {
    return this.sql.exec('SELECT 1 AS found FROM mp_packs WHERE name = ?', name).toArray().length > 0
  }

  /** Copy a (checked) pack into storage: all of it or nothing. */
  import(name: string, bytes: Uint8Array): void {
    const pack = decodePack(bytes)
    this.atomically(() => {
      this.sql.exec('DELETE FROM mp_pack_parts WHERE pack = ?', name)
      for (const [path, , offset, length] of pack.index.files) {
        const start = pack.dataStart + offset
        for (let part = 0; part * PACK_PART_BYTES < length; part++) {
          const from = start + part * PACK_PART_BYTES
          this.sql.exec('INSERT INTO mp_pack_parts (pack, path, part, data) VALUES (?, ?, ?, ?)', name, path, part, bytes.subarray(from, Math.min(start + length, from + PACK_PART_BYTES)))
        }
      }
      this.sql.exec('INSERT OR REPLACE INTO mp_packs (name, idx, bytes) VALUES (?, ?, ?)', name, JSON.stringify(pack.index), bytes.length)
    })
  }

  /** Installed plugins belong to this site. Catalog refreshes retain these packs independently of the operator manifest. */
  adminSlugs(): string[] {
    return this.sql.exec("SELECT name FROM mp_packs WHERE name LIKE 'wp-admin/%'").toArray().map(row => String(row.name).slice('wp-admin/'.length))
  }

  checkAdminCapacity(index: PackIndex): void {
    // All stored file nodes mount into the isolate at boot; bound the total as well as each package.
    const usage = this.sql.exec(
      "SELECT COALESCE(SUM(bytes), 0) AS bytes, COALESCE(SUM(json_array_length(idx, '$.files') + json_array_length(idx, '$.dirs')), 0) AS entries FROM mp_packs WHERE name LIKE 'wp-admin/%' AND name != ?",
      'wp-admin/' + index.slug,
    ).toArray()[0]
    const bytes = index.files.reduce((sum, entry) => sum + entry[1], Number(usage.bytes))
    if (bytes > 128 * 1024 * 1024 || index.dirs.length + index.files.length + Number(usage.entries) > 16384) {
      throw new Error('This site exceeds its installed plugin limit of 128 MiB or 16,384 files and directories.')
    }
  }

  saveAdminPlugin(index: PackIndex, read: (path: string, size: number) => Uint8Array): void {
    this.checkAdminCapacity(index)
    this.saveComponent('wp-admin/' + index.slug, index, read)
  }

  saveComponent(name: string, index: PackIndex, read: (path: string, size: number) => Uint8Array) {
    this.atomically(() => {
      this.sql.exec('DELETE FROM mp_pack_parts WHERE pack = ?', name)
      let size = 0
      for (const [path, length] of index.files) {
        const data = read(path, length)
        if (length !== data.length) throw new Error('Plugin file size changed during installation.')
        size += length
        for (let offset = 0; offset < length; offset += PACK_PART_BYTES) {
          this.sql.exec('INSERT INTO mp_pack_parts (pack, path, part, data) VALUES (?, ?, ?, ?)', name, path, offset / PACK_PART_BYTES, data.subarray(offset, offset + PACK_PART_BYTES))
        }
      }
      this.sql.exec('INSERT OR REPLACE INTO mp_packs (name, idx, bytes) VALUES (?, ?, ?)', name, JSON.stringify(index), size)
    })
  }

  deleteAdminPlugin(slug: string): void {
    this.atomically(() => {
      this.sql.exec('DELETE FROM mp_pack_parts WHERE pack = ?', 'wp-admin/' + slug)
      this.sql.exec('DELETE FROM mp_packs WHERE name = ?', 'wp-admin/' + slug)
    })
  }

  /** A stored pack, read from storage file by file. */
  open(name: string): PackSource {
    const row = this.sql.exec('SELECT idx FROM mp_packs WHERE name = ?', name).toArray()[0] as { idx: string } | undefined
    if (!row) throw new Error(`Pack ${name} is not in this site's storage`)
    const index = JSON.parse(row.idx) as PackIndex
    const sql = this.sql
    const part = (path: string, n: number): Uint8Array | null => {
      const found = sql.exec('SELECT data FROM mp_pack_parts WHERE pack = ? AND path = ? AND part = ?', name, path, n).toArray()[0] as { data: ArrayBuffer } | undefined
      return found ? new Uint8Array(found.data) : null
    }
    return {
      index,
      read(entry) {
        const [path, , , length] = entry
        const stored = new Uint8Array(length)
        let at = 0
        for (let n = 0; at < length; n++) {
          const bytes = part(path, n)
          if (!bytes) throw new Error(`Pack ${name} is missing part ${n} of ${path}`)
          stored.set(bytes, at)
          at += bytes.length
        }
        return inflated(entry, stored)
      },
      stream(entry) {
        const [path, , , length] = entry
        let n = 0
        let sent = 0
        const stored = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= length) return controller.close()
            const bytes = part(path, n++)
            if (!bytes) return controller.error(new Error(`Pack ${name} is missing part ${n - 1} of ${path}`))
            sent += bytes.length
            controller.enqueue(bytes)
          },
        })
        return decompressed(entry, stored)
      },
    }
  }

  /** Remove every stored pack not named. Returns how many were removed. */
  retain(names: string[]): number {
    const keep = new Set(names)
    const stale = (this.sql.exec('SELECT name FROM mp_packs').toArray() as Array<{ name: string }>).map((row) => row.name).filter((name) => !keep.has(name) && !name.startsWith('wp-admin/'))
    if (stale.length) {
      this.atomically(() => {
        for (const name of stale) {
          this.sql.exec('DELETE FROM mp_pack_parts WHERE pack = ?', name)
          this.sql.exec('DELETE FROM mp_packs WHERE name = ?', name)
        }
      })
    }
    return stale.length
  }

  /** Compressed bytes of the stored packs. */
  size(): number {
    return ((this.sql.exec('SELECT SUM(bytes) AS total FROM mp_packs').toArray()[0] as { total: number | null } | undefined)?.total ?? 0)
  }
}
