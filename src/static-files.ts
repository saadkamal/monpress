/**
 * Files a browser asks for directly (stylesheets, scripts, images, fonts) answered from the packs and the site's
 * storage without going through PHP, and without loading them into PHP's filesystem: a page's assets would otherwise
 * fill the isolate's memory with bytes PHP never reads.
 */
import { Codec, type PackFileEntry } from './pack-format.ts'
import type { PackSource } from './pack-store.ts'

const TYPES: Record<string, string> = {
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  map: 'application/json; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  mp4: 'video/mp4',
  webm: 'video/webm',
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml',
  zip: 'application/zip',
  csv: 'text/csv; charset=utf-8',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/** The content type of a file served directly, or null when it must go through PHP (or not be served at all). */
export function staticType(path: string): string | null {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : ''
  return TYPES[ext] ?? null
}

/** URL path → pack entry, for every pack file a browser may fetch directly. */
export class StaticIndex {
  private entries = new Map<string, { pack: PackSource; entry: PackFileEntry }>()

  add(pack: PackSource, urlPrefix: string) {
    for (const entry of pack.index.files) {
      if (staticType(entry[0])) this.entries.set(`${urlPrefix}/${entry[0]}`, { pack, entry })
    }
  }

  response(urlPath: string, method: string): Response | null {
    let path: string
    try {
      path = decodeURIComponent(urlPath)
    } catch {
      return null
    }
    const found = this.entries.get(path)
    if (!found) return null
    // A file stored whole is sent as it is; a compressed one is streamed and decompressed on the way, so even the
    // largest core script (13 MB) never sits in memory. Either way the length is known.
    const size = found.entry[1]
    const fixed = (globalThis as { FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array> }).FixedLengthStream
    const body = method === 'HEAD' ? null : found.entry[4] === Codec.Stored || !fixed ? found.pack.read(found.entry) : found.pack.stream(found.entry).pipeThrough(new fixed(size))
    return new Response(body, {
      headers: {
        'content-type': staticType(path)!,
        'content-length': String(size),
        // Pack files never change; a new version of a theme or plugin is a new pack (and a new ?ver= in its URLs).
        'cache-control': 'public, max-age=86400, stale-while-revalidate=604800',
        'x-content-type-options': 'nosniff',
        'x-monpress-static': 'pack',
      },
    })
  }
}
