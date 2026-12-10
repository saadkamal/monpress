/**
 * Builds the MonPress code catalog from wordpress.org: WordPress core, the default theme and the plugins a new site
 * starts with, each verified against wordpress.org's checksums and turned into packs (src/pack-format.ts).
 *
 *   node scripts/build-catalog.ts [--out dist/catalog] [--max-pack-mib 20]
 *
 * Output: <out>/<kind>/<slug>/<version>/<sha256>.mpk for every pack, the SQLite integration plugin's zip (WordPress
 * Playground's boot installs it from a zip), and <out>/catalog.json with the default site manifest.
 * Nothing in WordPress is modified or left out: every file of the release is in a pack.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { URL } from 'node:url'
import { unzipSync } from 'fflate'
import { encodePack, type ManifestEntry, type PackInput } from '../src/pack-format.ts'

const args = new Map<string, string>()
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ''), process.argv[i + 1] ?? '')
const OUT = path.resolve(args.get('out') || 'dist/catalog')
// Workers static assets refuse files over 25 MiB; R2 has no such limit, but the same packs serve both.
const MAX_PACK_BYTES = Number(args.get('max-pack-mib') || 20) * 1024 * 1024

const stable = JSON.parse(readFileSync(new URL('../updates/stable.json', import.meta.url), 'utf8'))
const CORE_VERSION: string = args.get('core') || stable.wordpress
const SQLITE_VERSION = args.get('sqlite') || '3.2.0'
const DEFAULT_THEME = 'twentytwentyfive'

async function download(url: string): Promise<Uint8Array> {
  const response = await fetch(url, { headers: { 'user-agent': 'monpress-catalog-builder' } })
  if (!response.ok) throw new Error(`GET ${url}: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

const hex = (algorithm: string, bytes: Uint8Array) => createHash(algorithm).update(bytes).digest('hex')

/** Strip the zip's top folder ("wordpress/", "<slug>/") and keep files only. */
function filesOf(zip: Uint8Array, top: string): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>()
  for (const [name, bytes] of Object.entries(unzipSync(zip))) {
    if (name.endsWith('/')) continue
    if (!name.startsWith(`${top}/`)) throw new Error(`Unexpected zip entry outside ${top}/: ${name}`)
    out.set(name.slice(top.length + 1), bytes)
  }
  return out
}

/** Split one component's files into packs of at most MAX_PACK_BYTES (stored size), in path order. */
function packsFor(input: Omit<PackInput, 'files'> & { files: Map<string, Uint8Array> }): Uint8Array[] {
  const whole = encodePack(input)
  if (whole.length <= MAX_PACK_BYTES) return [whole]
  const parts: Map<string, Uint8Array>[] = [new Map()]
  let size = 0
  for (const [file, bytes] of [...input.files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    // Uncompressed size over-estimates the stored size, so parts stay under the limit.
    if (size > 0 && size + bytes.length > MAX_PACK_BYTES * 2.5) {
      parts.push(new Map())
      size = 0
    }
    parts.at(-1)!.set(file, bytes)
    size += bytes.length
  }
  const packs = parts.map((files) => encodePack({ ...input, files }))
  for (const pack of packs) if (pack.length > MAX_PACK_BYTES) throw new Error(`${input.slug} pack is ${pack.length} bytes; lower the split factor`)
  return packs
}

function write(kind: string, slug: string, version: string, bytes: Uint8Array, ext = 'mpk'): string {
  const name = `${kind}/${slug}/${version}/${hex('sha256', bytes)}.${ext}`
  mkdirSync(path.dirname(path.join(OUT, name)), { recursive: true })
  writeFileSync(path.join(OUT, name), bytes)
  return name
}

function component(kind: ManifestEntry['kind'], slug: string, version: string, files: Map<string, Uint8Array>): ManifestEntry {
  const packs = packsFor({ kind, slug, version, files }).map((bytes) => write(kind, slug, version, bytes))
  console.log(`${kind} ${slug} ${version}: ${files.size} files, ${packs.length} pack(s)`)
  return { kind, slug, version, packs }
}

/** A theme's version from its style.css header. */
function themeVersion(files: Map<string, Uint8Array>, slug: string): string {
  const css = new TextDecoder().decode(files.get(`${slug}/style.css`) ?? new Uint8Array())
  return css.match(/^\s*Version:\s*(\S+)/im)?.[1] ?? '0'
}

/** A plugin's version from the header of its main file (the top-level PHP file that names the plugin). */
function pluginVersion(files: Map<string, Uint8Array>, slug: string): string {
  for (const [file, bytes] of files) {
    if (!new RegExp(`^${slug}/[^/]+\\.php$`).test(file)) continue
    const head = new TextDecoder().decode(bytes.subarray(0, 8192))
    if (/^\s*\*?\s*Plugin Name:/im.test(head)) return head.match(/^\s*\*?\s*Version:\s*(\S+)/im)?.[1] ?? '0'
  }
  return '0'
}

async function main() {
  // WordPress core, checked against the release's published SHA-1.
  const coreUrl = `https://downloads.wordpress.org/release/wordpress-${CORE_VERSION}.zip`
  const coreZip = await download(coreUrl)
  const expected = new TextDecoder().decode(await download(`${coreUrl}.sha1`)).trim().split(/\s+/)[0]
  if (hex('sha1', coreZip) !== expected) throw new Error(`WordPress ${CORE_VERSION} zip does not match its published SHA-1`)
  const all = filesOf(coreZip, 'wordpress')

  // The bundled themes and plugins are components of their own; everything else is core (including
  // wp-content/index.php and the Hello Dolly file, exactly as the release ships them).
  const core = new Map<string, Uint8Array>()
  const bundled = new Map<string, { kind: 'theme' | 'plugin'; files: Map<string, Uint8Array> }>()
  for (const [file, bytes] of all) {
    const match = file.match(/^wp-content\/(themes|plugins)\/([^/]+)\/(.+)$/)
    if (!match) {
      core.set(file, bytes)
      continue
    }
    const key = `${match[1]}/${match[2]}`
    if (!bundled.has(key)) bundled.set(key, { kind: match[1] === 'themes' ? 'theme' : 'plugin', files: new Map() })
    bundled.get(key)!.files.set(`${match[2]}/${match[3]}`, bytes)
  }

  const manifest: ManifestEntry[] = [component('core', 'wordpress', CORE_VERSION, core)]
  for (const [key, { kind, files }] of bundled) {
    const slug = key.split('/')[1]!
    const version = kind === 'theme' ? themeVersion(files, slug) : pluginVersion(files, slug)
    const entry = component(kind, slug, version, files)
    // A new site starts with the default theme; the other bundled themes and Akismet stay in the catalog.
    if (kind === 'theme' && slug === DEFAULT_THEME) manifest.push(entry)
  }

  // The SQLite integration plugin, checked file by file against wordpress.org's plugin checksums.
  const sqliteZip = await download(`https://downloads.wordpress.org/plugin/sqlite-database-integration.${SQLITE_VERSION}.zip`)
  const checksums = (await (await fetch(`https://downloads.wordpress.org/plugin-checksums/sqlite-database-integration/${SQLITE_VERSION}.json`)).json()) as {
    files: Record<string, { sha256?: string | string[] }>
  }
  for (const [file, bytes] of filesOf(sqliteZip, 'sqlite-database-integration')) {
    const want = checksums.files[file]?.sha256
    const wanted = Array.isArray(want) ? want : want ? [want] : []
    if (!wanted.includes(hex('sha256', bytes))) throw new Error(`sqlite-database-integration ${SQLITE_VERSION}: ${file} does not match wordpress.org's checksum`)
  }
  const sqlite = write('plugin', 'sqlite-database-integration', SQLITE_VERSION, sqliteZip, 'zip')
  console.log(`plugin sqlite-database-integration ${SQLITE_VERSION}: verified, ${sqlite}`)

  execFileSync(process.execPath, [fileURLToPath(new URL('./build-migration-plugin.mjs', import.meta.url)), path.join(OUT, 'migrate-to-monpress.zip')])
  const catalog = { builtAt: new Date().toISOString(), core: CORE_VERSION, sqlite, defaultManifest: manifest }
  writeFileSync(path.join(OUT, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n')
  console.log(`catalog written to ${OUT}`)
}

await main()
