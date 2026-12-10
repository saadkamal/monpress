// SPDX-License-Identifier: GPL-2.0-or-later
import { BLOCK_SIZE, type SqlLike } from './file-store.ts'
import { type EmscriptenFS, setLazyContents } from './lazy-fs.ts'
import { Codec, type PackIndex } from './pack-format.ts'
import type { PackStore } from './pack-store.ts'
import type { MigrationManifest } from './migration-package.ts'

/** Scratch rows are unreachable by WordPress. A retry discards them, including after an interrupted import. */
export class MigrationStore {
  constructor(private sql: SqlLike) {
    sql.exec('CREATE TABLE IF NOT EXISTS mp_migration_parts (path TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (path,idx))')
  }

  clear() { this.sql.exec('DELETE FROM mp_migration_parts') }

  write(path: string, bytes: Uint8Array) {
    for (let pos = 0; pos < bytes.length; pos += BLOCK_SIZE) {
      this.sql.exec('INSERT INTO mp_migration_parts VALUES (?,?,?)', path, pos / BLOCK_SIZE, bytes.subarray(pos, pos + BLOCK_SIZE))
    }
  }

  read(path: string, size: number) {
    const data = new Uint8Array(size)
    const parts = this.sql.exec('SELECT idx,data FROM mp_migration_parts WHERE path=? ORDER BY idx', path).toArray()
    for (const row of parts) data.set(new Uint8Array(row.data as ArrayBuffer), Number(row.idx) * BLOCK_SIZE)
    return data
  }

  mountDatabaseInputs(fs: EmscriptenFS, sizes: Map<string, number>) {
    const dir = '/tmp/monpress-migration/'
    fs.mkdirTree(dir + 'data')
    for (const [path, size] of sizes) {
      if (path !== 'migration.json' && !path.startsWith('data/')) continue
      fs.writeFile(dir + path, new Uint8Array())
      setLazyContents(fs.lookupPath(dir + path).node, size, () => this.read(path, size))
    }
  }

  private publishFile(path: string, size: number, target: string) {
    this.sql.exec('INSERT INTO mp_files (path,size,mode) VALUES (?,?,420)', target, size)
    this.sql.exec('INSERT INTO mp_blocks (path,idx,data) SELECT ?,idx,data FROM mp_migration_parts WHERE path=?', target, path)
  }

  /** Called in the same storage transaction that records the receipt and marks the site installed. */
  publish(manifest: MigrationManifest, packs: PackStore, databasePath: string, databaseBytes: Uint8Array) {
    this.write('database.sqlite', databaseBytes)
    this.publishFile('database.sqlite', databaseBytes.length, databasePath)
    const components = new Map<string, { index: PackIndex; dirs: Set<string>; area: string }>()
    for (const file of manifest.files) {
      const [, area, slug, ...rest] = file.path.split('/')
      if (area === 'uploads') {
        this.publishFile(file.path, file.size, '/wordpress/' + file.path)
        continue
      }
      const rel = [slug, ...rest].join('/')
      const key = area + '/' + slug
      let group = components.get(key)
      if (!group) {
        group = { area, dirs: new Set(), index: { v: 1, kind: area === 'themes' ? 'theme' : 'plugin', slug, version: '', dirs: [], files: [] } }
        components.set(key, group)
      }
      for (let at = rel.indexOf('/'); at >= 0; at = rel.indexOf('/', at + 1)) group.dirs.add(rel.slice(0, at))
      group.index.files.push([rel, file.size, 0, file.size, Codec.Stored, 0o644])
    }
    for (const [key, { index, dirs, area }] of components) {
      index.dirs = [...dirs].sort()
      const read = (path: string, size: number) => this.read('wp-content/' + area + '/' + path, size)
      if (index.kind === 'plugin' && dirs.size) packs.saveAdminPlugin(index, read)
      else packs.saveComponent('migration/' + key, index, read)
    }
    return [...components.keys()]
  }
}
