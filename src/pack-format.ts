/**
 * The MonPress pack: one component of a site's code (WordPress core, a theme or a plugin) as one immutable file.
 *
 * Layout: "MPK1" · u32 (little-endian) index length · index (UTF-8 JSON) · data.
 * Each file is compressed on its own (raw DEFLATE, or stored when that is smaller), so a file can be read without
 * reading the rest. That is what lets the runtime create every file up front at its real size and decompress one only
 * when PHP first reads it (src/pack-mount.ts): a request reads a few hundred of WordPress's ~3,800 files.
 *
 * Packs never change once built. Their name carries the SHA-256 of their bytes, so a cached copy can never be stale.
 */
import { deflateSync, inflateSync } from 'fflate'

export const PACK_MAGIC = 'MPK1'
export const PACK_VERSION = 1

/** Compression of one file's bytes in the data region. */
export const Codec = { Stored: 0, Deflate: 1 } as const
export type Codec = (typeof Codec)[keyof typeof Codec]

/** [relative path, size, offset into the data region, stored length, codec, mode] */
export type PackFileEntry = [path: string, size: number, offset: number, length: number, codec: Codec, mode: number]

export interface PackIndex {
  v: typeof PACK_VERSION
  /** core, theme or plugin */
  kind: 'core' | 'theme' | 'plugin'
  /** wordpress, or the theme or plugin's directory name */
  slug: string
  version: string
  /** Directories, relative, parents before children. */
  dirs: string[]
  files: PackFileEntry[]
}

export interface PackInput {
  kind: PackIndex['kind']
  slug: string
  version: string
  /** Relative path → bytes. Directories are derived from the paths; empty directories can be listed in `dirs`. */
  files: Map<string, Uint8Array>
  dirs?: string[]
  /** Mode bits per path (defaults: 0o644 for files). */
  modes?: Map<string, number>
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function parentDirs(path: string): string[] {
  const parts = path.split('/')
  const out: string[] = []
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'))
  return out
}

/** Build a pack. Deterministic: the same input gives the same bytes (paths sorted, fixed compression level). */
export function encodePack(input: PackInput): Uint8Array {
  const paths = [...input.files.keys()].sort()
  for (const path of paths) {
    if (!path || path.startsWith('/') || path.split('/').some((part) => part === '..' || part === '.' || part === '')) {
      throw new Error(`Unsafe path in pack: ${JSON.stringify(path)}`)
    }
  }
  const dirSet = new Set<string>(input.dirs ?? [])
  for (const path of paths) for (const dir of parentDirs(path)) dirSet.add(dir)
  const dirs = [...dirSet].sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0))

  const chunks: Uint8Array[] = []
  const files: PackFileEntry[] = []
  let offset = 0
  for (const path of paths) {
    const bytes = input.files.get(path)!
    const deflated = bytes.length > 64 ? deflateSync(bytes, { level: 9 }) : null
    const useDeflate = deflated !== null && deflated.length < bytes.length
    const stored = useDeflate ? deflated : bytes
    files.push([path, bytes.length, offset, stored.length, useDeflate ? Codec.Deflate : Codec.Stored, input.modes?.get(path) ?? 0o644])
    chunks.push(stored)
    offset += stored.length
  }
  const index: PackIndex = { v: PACK_VERSION, kind: input.kind, slug: input.slug, version: input.version, dirs, files }
  const indexBytes = encoder.encode(JSON.stringify(index))
  const out = new Uint8Array(8 + indexBytes.length + offset)
  out.set(encoder.encode(PACK_MAGIC), 0)
  new DataView(out.buffer).setUint32(4, indexBytes.length, true)
  out.set(indexBytes, 8)
  let at = 8 + indexBytes.length
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

export interface DecodedPack {
  index: PackIndex
  /** Start of the data region within `bytes`. */
  dataStart: number
  bytes: Uint8Array
}

export function decodePack(bytes: Uint8Array): DecodedPack {
  if (bytes.length < 8 || decoder.decode(bytes.subarray(0, 4)) !== PACK_MAGIC) throw new Error('Not a MonPress pack')
  const indexLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true)
  const index = JSON.parse(decoder.decode(bytes.subarray(8, 8 + indexLength))) as PackIndex
  if (index.v !== PACK_VERSION) throw new Error(`Unsupported pack version ${index.v}`)
  return { index, dataStart: 8 + indexLength, bytes }
}

/** The bytes of one file. Synchronous, because PHP's file reads are. */
export function readPackFile(pack: DecodedPack, entry: PackFileEntry): Uint8Array {
  const [, size, offset, length, codec] = entry
  const stored = pack.bytes.subarray(pack.dataStart + offset, pack.dataStart + offset + length)
  if (codec === Codec.Stored) return stored.slice()
  const out = inflateSync(stored, { out: new Uint8Array(size) })
  if (out.length !== size) throw new Error(`Pack file ${entry[0]} inflated to ${out.length} bytes, expected ${size}`)
  return out
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const input = bytes.buffer instanceof ArrayBuffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes)
  const digest = await crypto.subtle.digest('SHA-256', input)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** One component a site runs, as recorded in its manifest. */
export interface ManifestEntry {
  kind: PackIndex['kind']
  slug: string
  version: string
  /** Pack object names in the catalog, `<kind>/<slug>/<version>/<sha256>.mpk` */
  packs: string[]
}

/** Where a component's files go in the PHP filesystem. */
export function mountPointFor(kind: PackIndex['kind']): string {
  if (kind === 'core') return '/wordpress'
  if (kind === 'theme') return '/wordpress/wp-content/themes'
  return '/wordpress/wp-content/plugins'
}
