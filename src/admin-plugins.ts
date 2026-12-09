import { Codec, type PackIndex } from './pack-format.ts'
import { type EmscriptenFS, type LoadedFiles, mountPack } from './lazy-fs.ts'
import { PackStore } from './pack-store.ts'

const PLUGINS = '/wordpress/wp-content/plugins'
const UPGRADE = '/wordpress/wp-content/upgrade/'
const PREFIX = 'wp-admin/'
const MAX_FILES = 4096
const MAX_BYTES = 32 * 1024 * 1024

export interface PluginAdminOperation {
  kind: 'install' | 'update' | 'delete'
  capability: string
  nonceAction: string
  nonce: string
  /** Uploaded packages acquire their slug after WordPress inspects the archive. */
  slugs: string[] | null
}

/** Match core's management controllers. The host verifies the same session, nonce, capability and target. */
export async function pluginAdminOperation(request: Request, body?: Uint8Array, sitePath?: string): Promise<PluginAdminOperation | null> {
  const url = new URL(request.url)
  const pathname = sitePath ?? url.pathname
  if (!request.headers.has('cookie') || !['/wp-admin/update.php', '/wp-admin/plugins.php', '/wp-admin/admin-ajax.php'].includes(pathname)) return null
  const type = request.headers.get('content-type') ?? ''
  const params = new URLSearchParams(url.search)
  if (body && type.startsWith('application/x-www-form-urlencoded')) {
    for (const [k, v] of new URLSearchParams(new TextDecoder().decode(body))) params.append(k, v)
  } else if (body && type.startsWith('multipart/form-data')) {
    try {
      const form = await new Response(body as BodyInit, { headers: { 'content-type': type } }).formData()
      for (const [name, value] of form.entries()) if (typeof value === 'string') params.append(name, value)
    } catch {
      return null
    }
  }
  const action = params.get('action')
  const nonce = params.get('_ajax_nonce') || params.get('_wpnonce')
  if (!nonce) return null
  const target = (name: string) => (params.get(name) ?? '').split('/')[0]
  if (pathname === '/wp-admin/admin-ajax.php') {
    if (action === 'install-plugin') return { kind: 'install', capability: 'install_plugins', nonceAction: 'updates', nonce, slugs: [target('slug')] }
    if (action === 'update-plugin') return { kind: 'update', capability: 'update_plugins', nonceAction: 'updates', nonce, slugs: [target('plugin')] }
    if (action === 'delete-plugin') return { kind: 'delete', capability: 'delete_plugins', nonceAction: 'updates', nonce, slugs: [target('plugin')] }
    return null
  }
  if (pathname === '/wp-admin/plugins.php') {
    if (action !== 'delete-selected' && params.get('action2') !== 'delete-selected') return null
    const slugs = [...params].filter(([key]) => /^checked\[\d*\]$/.test(key)).map(([, value]) => value.split('/')[0])
    return { kind: 'delete', capability: 'delete_plugins', nonceAction: 'bulk-plugins', nonce, slugs }
  }
  if (action === 'upload-plugin') {
    const replacing = ['update-plugin', 'downgrade-plugin'].includes(params.get('overwrite') ?? '')
    return { kind: replacing ? 'update' : 'install', capability: replacing ? 'update_plugins' : 'upload_plugins', nonceAction: 'plugin-upload', nonce, slugs: null }
  }
  if (action === 'install-plugin' || action === 'upgrade-plugin') {
    const installing = action === 'install-plugin'
    return { kind: installing ? 'install' : 'update', capability: installing ? 'install_plugins' : 'update_plugins', nonceAction: action + '_' + (params.get('plugin') ?? ''), nonce, slugs: [target('plugin')] }
  }
  if (action === 'update-selected') {
    const slugs = (params.get('plugins') ?? '').split(',').map(plugin => plugin.split('/')[0])
    return { kind: 'update', capability: 'update_plugins', nonceAction: 'bulk-update-plugins', nonce, slugs }
  }
  return null
}

export function permitsPluginChange(operation: PluginAdminOperation, action: string, slug: string): boolean {
  const allowed = operation.kind === 'delete' ? ['check-delete', 'delete'] : ['prepare', 'save']
  return allowed.includes(action) && (operation.slugs === null || operation.slugs.includes(slug))
}

/** Site-owned packages use the same chunked storage and lazy mounting as operator packs; ordinary PHP writes never enter it. */
export class AdminPlugins {
  private protected: Set<string>
  private pending: string | null = null

  constructor(private fs: EmscriptenFS, private packs: PackStore, private loaded: LoadedFiles) {
    fs.mkdirTree(PLUGINS)
    this.protected = new Set(fs.readdir(PLUGINS))
    for (const slug of packs.adminSlugs()) {
      if (!this.protected.has(slug)) this.mount(slug)
    }
  }

  protectOperatorCode(slug: string) {
    if (this.packs.has(PREFIX + slug)) throw new Error('This plugin is managed in wp-admin.')
    this.protected.add(slug)
  }

  installed(): string[] {
    return this.packs.adminSlugs().filter(slug => !this.protected.has(slug))
  }

  endRequest() { this.pending = null }

  private check(slug: string) {
    if (!/^[a-z0-9][a-z0-9_.-]{0,190}$/i.test(slug)) throw new Error('The plugin must have its own valid directory.')
    if (this.protected.has(slug)) throw new Error('This plugin is supplied by the hosting operator.')
  }

  private index(slug: string, root: string): PackIndex {
    const index: PackIndex = { v: 1, kind: 'plugin', slug, version: '', dirs: [slug], files: [] }
    let size = 0
    const walk = (dir: string, prefix: string) => {
      for (const name of this.fs.readdir(dir)) {
        if (name === '.' || name === '..') continue
        if (/[\\\x00-\x1f]/.test(name)) throw new Error('The plugin contains an invalid file name.')
        const path = prefix + '/' + name
        const full = dir + '/' + name
        const node = this.fs.lookupPath(full, { follow: false }).node
        if (path.length > 512 || index.dirs.length + index.files.length >= MAX_FILES) throw new Error('The plugin exceeds the package file or path limit.')
        if (this.fs.isDir(node.mode)) {
          index.dirs.push(path)
          walk(full, path)
        } else if (this.fs.isFile(node.mode)) {
          index.files.push([path, node.usedBytes, 0, node.usedBytes, Codec.Stored, node.mode & 0o777])
          size += node.usedBytes
          if (size > MAX_BYTES) throw new Error('The unpacked plugin exceeds 32 MiB.')
        } else throw new Error('The plugin contains an unsupported filesystem entry.')
      }
    }
    if (!this.fs.isDir(this.fs.lookupPath(root, { follow: false }).node.mode)) throw new Error('The plugin package has no directory.')
    walk(root, slug)
    if (new TextEncoder().encode(JSON.stringify(index)).length > 1024 * 1024) throw new Error('The plugin file index exceeds 1 MiB.')
    if (!index.files.length) throw new Error('The plugin directory is empty.')
    return index
  }

  private mount(slug: string) {
    mountPack(this.fs, this.packs.open(PREFIX + slug), PLUGINS, undefined, this.loaded)
  }

  change(operation: PluginAdminOperation, action: string, slug: string, source: string, previous: string): void {
    if (!permitsPluginChange(operation, action, slug)) throw new Error('This plugin action was not authorized.')
    this.check(slug)
    if (previous) {
      this.check(previous)
      if (slug !== previous) throw new Error('The update package must use the installed plugin directory.')
    }
    switch (action) {
      case 'prepare': {
        if (source.slice(source.lastIndexOf('/') + 1) !== slug || !source.startsWith(UPGRADE) || source.includes('\\') || source.split('/').some((s, i) => i && (!s || s === '.' || s === '..'))) throw new Error('Invalid plugin staging directory.')
        if (!this.fs.isDir(this.fs.lookupPath(UPGRADE.slice(0, -1), { follow: false }).node.mode)) throw new Error('Invalid plugin staging directory.')
        let path = UPGRADE.slice(0, -1)
        for (const segment of source.slice(UPGRADE.length).split('/')) {
          path += '/' + segment
          if (!this.fs.isDir(this.fs.lookupPath(path, { follow: false }).node.mode)) throw new Error('Invalid plugin staging directory.')
        }
        this.packs.checkAdminCapacity(this.index(slug, source))
        this.pending = slug
        break
      }
      case 'save': {
        if (operation.kind === 'install' && this.packs.has(PREFIX + slug)) throw new Error('Use the update action to replace an installed plugin.')
        if (this.pending !== slug) throw new Error('No plugin installation is in progress.')
        this.pending = null
        const index = this.index(slug, PLUGINS + '/' + slug)
        this.packs.saveAdminPlugin(index, (path) => this.fs.readFile(PLUGINS + '/' + path))
        this.mount(slug)
        break
      }
      case 'check-delete':
      case 'delete':
        if (!this.packs.has(PREFIX + slug)) throw new Error('Only plugins installed through wp-admin can be deleted here.')
        if (action === 'delete') this.packs.deleteAdminPlugin(slug)
        break
      default: throw new Error('Unknown plugin action.')
    }
  }
}
