// SPDX-License-Identifier: GPL-2.0-or-later
import { Unzip, UnzipInflate, unzipSync } from 'fflate'
import { sha256Hex } from './pack-format.ts'

export const MAX_PACKAGE_BYTES = 24 * 1024 * 1024
const MAX_EXPANDED = 64 * 1024 * 1024
const MAX_ENTRY = 8 * 1024 * 1024
const MANIFEST = 'migration.json'
const DIGEST = /^[a-f0-9]{64}$/
const MEDIA = /\.(?:jpe?g|jpe|png|gif|webp|avif|heic|heif|ico|mp3|m4a|ogg|oga|wav|flac|mp4|m4v|mov|webm|ogv|pdf|docx?|xlsx?|pptx?|odt|ods|odp|txt|csv|vtt|woff2?|ttf|otf)$/i
const EXECUTABLE = /\.(?:php\d*|phtml|phar|phps|pht|pgif|shtml|cgi|pl|py|html?|js|svg)(?:\.|$)/i

export function isMigrationUpload(request: Request) {
  return request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/zip'
}

export function rejectMigrationUpload(request: Request, targetUrl: string, visibility?: string): Response | null {
  const headers = { 'cache-control': 'no-store' }
  if (visibility === 'public') return Response.json({ error: 'Create a fresh private site for this package.' }, { status: 409, headers })
  const expected = request.headers.get('x-monpress-target-url')
  if (expected !== null && expected !== targetUrl) {
    return Response.json({ error: 'The destination address changed. Verify the canonical site URL before importing.' }, { status: 409, headers })
  }
  if (Number(request.headers.get('content-length')) > MAX_PACKAGE_BYTES) {
    return Response.json({ error: 'Migration ZIP exceeds 24 MiB.' }, { status: 413, headers })
  }
  return null
}

interface PackageFile { path: string; size: number; sha256: string }
interface PackageTable { name: string; rowsFile: string; rowCount: number; sha256: string }
export interface MigrationManifest {
  format: 'monpress-migration'
  version: 1
  files: PackageFile[]
  tables: PackageTable[]
  warnings: string[]
}

export function contentPath(path: string): boolean {
  if (typeof path !== 'string' || path.length > 512 || /[\\:\x00-\x1f\x7f]/.test(path)) return false
  const parts = path.split('/')
  if (parts.some(part => !part || part.startsWith('.')) || parts[0] !== 'wp-content') return false
  const [, area, slug] = parts
  if (area === 'uploads') return parts.length >= 3 && MEDIA.test(path) && !parts.slice(2).some(part => EXECUTABLE.test(part))
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(slug || '')) return false
  if (area === 'plugins' && parts.length === 3) return /\.php$/i.test(slug) && slug.toLowerCase() !== 'index.php'
  return (area === 'themes' || area === 'plugins') && parts.length >= 4
}

function invalid(message: string): never { throw new Error('Migration package: ' + message) }

/** Read only the manifest first. Validate the complete directory before inflating any site content. */
export function inspectPackage(bytes: Uint8Array) {
  if (bytes.length > MAX_PACKAGE_BYTES) invalid('the ZIP exceeds 24 MiB.')
  const sizes = new Map<string, number>()
  const names = new Set<string>()
  const directories = new Map<string, string>()
  let total = 0
  const result = unzipSync(bytes, { filter: entry => {
    const name = entry.name
    const kind = entry.attrs >>> 28
    if (kind !== 0 && kind !== 8) invalid('only regular files are supported.')
    if (name !== MANIFEST && !/^data\/[a-zA-Z0-9_]+\.ndjson$/.test(name) && !contentPath(name)) invalid('unsupported file path: ' + name)
    const normalized = name.normalize('NFC').toLowerCase()
    if (names.has(normalized) || names.size >= 8192) invalid('duplicate paths or more than 8,192 entries.')
    if (directories.has(normalized)) invalid('a file conflicts with a directory: ' + name)
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
      const dir = name.slice(0, i)
      const key = dir.normalize('NFC').toLowerCase()
      if (names.has(key) || (directories.has(key) && directories.get(key) !== dir)) invalid('conflicting directory: ' + dir)
      directories.set(key, dir)
    }
    names.add(normalized)
    sizes.set(name, entry.originalSize)
    total += entry.originalSize
    if (entry.originalSize > (name === MANIFEST ? 1024 * 1024 : MAX_ENTRY) || total > MAX_EXPANDED) invalid('expanded package exceeds its file or total size limit.')
    if (entry.compression !== 8 && entry.compression !== 0) invalid('unsupported ZIP compression.')
    return name === MANIFEST
  } })
  if (!result[MANIFEST]) invalid('migration.json is missing. Choose a ZIP created by Migrate to MonPress.')
  const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(result[MANIFEST])) as MigrationManifest
  if (manifest?.format !== 'monpress-migration' || manifest.version !== 1 || !Array.isArray(manifest.files) || !Array.isArray(manifest.tables)
    || !Array.isArray(manifest.warnings) || manifest.warnings.length > 256 || manifest.warnings.some(w => typeof w !== 'string' || w.length > 1024)) invalid('unsupported manifest.')
  const digests = new Map<string, string>()
  const add = (path: string, sha: string) => {
    if (!DIGEST.test(sha) || !sizes.has(path) || digests.has(path)) invalid('missing, repeated, or invalid file declaration: ' + path)
    digests.set(path, sha)
  }
  for (const file of manifest.files) {
    if (!contentPath(file.path) || sizes.get(file.path) !== file.size) invalid('invalid size or content path: ' + file.path)
    add(file.path, file.sha256)
  }
  for (const table of manifest.tables) {
    if (!/^[A-Za-z0-9_]{1,64}$/.test(table.name) || table.rowsFile !== 'data/' + table.name + '.ndjson' || !Number.isSafeInteger(table.rowCount) || table.rowCount < 0) invalid('invalid table declaration.')
    add(table.rowsFile, table.sha256)
  }
  if (digests.size + 1 !== sizes.size) invalid('the archive contains undeclared files.')
  return { manifest, sizes, digests, manifestBytes: result[MANIFEST], total }
}

/** Inflate one entry at a time. Limit actual output as well as declared sizes, including streaming ZIPs. */
export async function stagePackage(bytes: Uint8Array, archive: ReturnType<typeof inspectPackage>, save: (path: string, bytes: Uint8Array) => void) {
  const pending = new Set(archive.sizes.keys())
  const finished: { name: string; data: Uint8Array }[] = []
  const zip = new Unzip(file => {
    const name = file.name
    if (!pending.delete(name)) invalid('unexpected or repeated archive entry.')
    const data = new Uint8Array(archive.sizes.get(name)!)
    let offset = 0
    file.ondata = (error, block, final) => {
      if (error) throw error
      if (block.length + offset > data.length) invalid('expanded data exceeds its declaration.')
      data.set(block, offset)
      offset += block.length
      if (final) {
        if (offset !== data.length) invalid('incomplete file: ' + name)
        finished.push({ name, data })
      }
    }
    file.start()
  })
  zip.register(UnzipInflate)
  let completed = 0
  const manifestDigest = await sha256Hex(archive.manifestBytes)
  for (let off = 0; off < bytes.length; off += 4096) {
    const end = Math.min(off + 4096, bytes.length)
    zip.push(bytes.subarray(off, end), end === bytes.length)
    for (const { name, data } of finished) {
      const expected = name === MANIFEST ? manifestDigest : archive.digests.get(name)
      if (await sha256Hex(data) !== expected) invalid('checksum mismatch: ' + name)
      save(name, data)
      completed++
    }
    finished.length = 0
  }
  if (pending.size || completed !== archive.sizes.size) invalid('incomplete ZIP.')
}
