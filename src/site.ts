/**
 * One WordPress site: a Durable Object holding PHP, the site's code (from the catalog) and its data (its own storage).
 *
 * Requests run one at a time, as on a single PHP process. Each request's file changes are saved before its response
 * leaves (file-store.ts), so a site never shows a change it then loses.
 */
import { DurableObject } from 'cloudflare:workers'
import { cloudflareClock } from './cloudflare-clock.ts'
import { __private__dont__use, type PHP, type PHPRequestHandler } from '@php-wasm/universal'
import { bootWordPressAndRequestHandler } from '@wp-playground/wordpress'
import { mountPointFor, sha256Hex, type ManifestEntry } from './pack-format.ts'
import { PackStore } from './pack-store.ts'
import { LoadedFiles, mountPack, type EmscriptenFS, type LazyStats, type MemfsNode } from './lazy-fs.ts'
import { StaticIndex, staticType } from './static-files.ts'
import pluginPermission from './php/plugin-permission.php'
import { AdminPlugins, pluginAdminOperation, type PluginAdminOperation } from './admin-plugins.ts'
import installPlugin from './mu-plugins/monpress-plugin-installs.php'
import { FileStore } from './file-store.ts'
import { createPhpRuntime, phpHeapTop, PHP_ENV_DEFAULTS, PHP_VERSION } from './php-runtime.ts'
import { PHP_RELEASE } from './php-release.ts'
import { phpIniEntries } from './php-ini.ts'
import { signToken, verifyToken, wordpressSalts } from './tokens.ts'
import { previewCookie } from './cookies.ts'
import { siteBaseUrl, sitePathname } from './site-url.ts'
import { defaultAdminEmail, projectCodePath } from './paths.ts'
import { mailPayload } from './mail.ts'
import { httpTarget, resolveHttpHost } from './http-target.ts'
import { outboundBody } from './outbound-body.ts'
import httpPlugin from './mu-plugins/monpress-http.php'
import sqlitePlugin from './mu-plugins/monpress-sqlite.php'
import sitemapRedirect from './php/sitemap-redirect.php'
import offloadMediaPlugin from './mu-plugins/monpress-offload-media.php'
import platformPlugin from './mu-plugins/monpress-platform.php'
import updatesPlugin from './mu-plugins/monpress-updates.php'
import exportLibrary from './php/export.php'
import importLibrary from './php/import.php'
import { inspectPackage, MAX_PACKAGE_BYTES, stagePackage } from './migration-package.ts'
import { MigrationStore } from './migration-store.ts'

export const MONPRESS_VERSION = '0.1.0'

export interface Env {
  /** '1' in the live test: Cloudflare's still clock in local workerd (cloudflare-clock.ts). */
  MONPRESS_CLOUDFLARE_CLOCK?: string
  SITE: DurableObjectNamespace
  /** The code catalog in R2 (production). */
  CATALOG?: R2Bucket
  /** Or the catalog as static assets (local development: `dist/catalog`). */
  ASSETS?: Fetcher
  SITE_ID: string
  SITE_SECRET: string
  /** The public WordPress URL including its installation path. Defaults to the request's origin. */
  SITE_URL?: string
  /** Reserve this new private site for one migration package, even if a preview opens early. */
  IMPORT_PACKAGE_SHA256?: string
  SITE_TITLE?: string
  SITE_LANGUAGE?: string
  /** Set to 'off' to disable MonPress update metadata checks in wp-admin. */
  MONPRESS_UPDATE_CHECKS?: string
  ADMIN_EMAIL?: string
  ADMIN_USER?: string
  /** "public" once the site is published; anything else keeps it private to people with a preview cookie. */
  VISIBILITY?: string
  /** Where to send email: POST JSON with `Authorization: Bearer MAIL_TOKEN`. Without it, email reports as not set up. */
  MAIL_URL?: string
  MAIL_TOKEN?: string
  /** php.ini overrides as JSON, merged over MonPress's defaults (tuning without a new build). */
  PHP_INI?: string
  /** Environment variables for PHP's process as JSON (tuning; for example USE_ZEND_ALLOC). */
  PHP_ENV?: string
}

/** Writable WordPress paths whose files are kept. Everything else is code from the catalog or rebuilt at boot. */
export const PERSISTED_ROOTS = ['/wordpress/wp-content/database', '/wordpress/wp-content/uploads', '/wordpress/wp-content/languages', '/wordpress/wp-content/monpress']

const DOCROOT = '/wordpress'

/**
 * How many bytes of code read from the packs stay loaded between requests. Over it, the files read longest ago are
 * unloaded (their bytes are still in the pack). A WordPress page reads about 12 MiB of PHP.
 */
/** How soon events still due right after a run are tried again. */
export const CRON_RETRY_MS = 5 * 60_000

export const LOADED_CODE_BUDGET = 16 * 1024 * 1024
const textEncoder = new TextEncoder()

interface Catalog {
  sqlite: string
  defaultManifest: ManifestEntry[]
}

interface PendingLogin {
  user?: string
  redirect?: string
  previewCookie: string
  expires: number
}

/** Bytes of every file in PHP's filesystem whose contents are loaded, by top-level area. */
function loadedFileBytes(FS: EmscriptenFS): Record<string, number> {
  const out: Record<string, number> = {}
  const visit = (dir: string) => {
    for (const name of FS.readdir(dir)) {
      if (name === '.' || name === '..') continue
      const path = dir === '/' ? `/${name}` : `${dir}/${name}`
      if (path === '/dev' || path === '/proc') continue
      const node = FS.lookupPath(path, { follow: false }).node
      if (FS.isDir(node.mode)) visit(path)
      else if (FS.isFile(node.mode) && !Object.getOwnPropertyDescriptor(node, 'contents')?.get) {
        const area = path.startsWith('/internal/shared/opcache') ? 'opcache' : path.startsWith('/wordpress/wp-content/database') ? 'database' : path.startsWith('/wordpress') ? 'wordpress' : 'other'
        out[area] = (out[area] ?? 0) + (node.contents?.byteLength ?? 0)
      }
    }
  }
  visit('/')
  return out
}

const b64 = {
  encode(bytes: Uint8Array): string {
    let text = ''
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return btoa(text)
  },
  decode(text: string): Uint8Array {
    const raw = atob(text)
    const out = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
    return out
  },
}

function randomToken(bytes = 24): string {
  return b64.encode(crypto.getRandomValues(new Uint8Array(bytes))).replace(/[+/=]/g, '')
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
}

export class Site extends DurableObject<Env> {
  private sql = this.ctx.storage.sql
  private booting: Promise<PHPRequestHandler> | null = null
  private FS: EmscriptenFS | null = null
  private wasmMemory: { buffer: ArrayBuffer; heapTop: () => number | null } | null = null
  private plugins: AdminPlugins | null = null
  private pluginAdmin: PluginAdminOperation | null = null
  private restorePluginFiles = false
  private store: FileStore | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private logins = new Map<string, PendingLogin>()
  private deferred: Array<{ url: string; method: string; headers: Record<string, string>; body?: Uint8Array }> = []
  private nextCron = 0
  private cronRanAt = 0
  private imported = false
  private importing = false
  private origin = ''
  private lazyStats: LazyStats = { loadedFiles: 0, loadedBytes: 0 }
  private bootMs = 0
  private packs: PackStore
  private loadedFiles = new LoadedFiles()
  private staticIndex = new StaticIndex()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql.exec('CREATE TABLE IF NOT EXISTS mp_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS mp_code (path TEXT PRIMARY KEY, data BLOB NOT NULL)')
    this.imported = this.meta('migration_receipt') !== null
    this.packs = new PackStore(this.sql, (work) => this.ctx.storage.transactionSync(work))
  }

  private meta(key: string): string | null {
    return (this.sql.exec<{ value: string }>('SELECT value FROM mp_meta WHERE key = ?', key).toArray()[0]?.value as string | undefined) ?? null
  }

  private setMeta(key: string, value: string) {
    this.sql.exec('INSERT OR REPLACE INTO mp_meta (key, value) VALUES (?, ?)', key, value)
  }

  /** Run one unit of work at a time: PHP has one process here, and a request's save must not see the next one's writes. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work)
    this.queue = run.catch(() => undefined)
    return run
  }

  // ---------------------------------------------------------------- catalog

  private async readCatalog(name: string): Promise<Uint8Array> {
    if (this.env.CATALOG) {
      const object = await this.env.CATALOG.get(name)
      if (!object) throw new Error(`Catalog object missing: ${name}`)
      return new Uint8Array(await object.arrayBuffer())
    }
    if (this.env.ASSETS) {
      const response = await this.env.ASSETS.fetch(new Request(`https://catalog.monpress/${name}`))
      if (!response.ok) throw new Error(`Catalog object missing: ${name} (${response.status})`)
      return new Uint8Array(await response.arrayBuffer())
    }
    throw new Error('No code catalog is bound (CATALOG or ASSETS)')
  }

  /** A catalog object whose name ends in its SHA-256 is checked against it, so a damaged copy is never run. */
  private async readVerified(name: string): Promise<Uint8Array> {
    const expected = name.match(/(?:^|\/)([0-9a-f]{64})\.(?:mpk|zip)$/)?.[1]
    if (!expected) throw new Error('Catalog object names must include a SHA-256 digest')
    const bytes = await this.readCatalog(name)
    if ((await sha256Hex(bytes)) !== expected) throw new Error(`Catalog object ${name} does not match its checksum`)
    return bytes
  }

  private async catalog(): Promise<Catalog> {
    return JSON.parse(new TextDecoder().decode(await this.readCatalog('catalog.json'))) as Catalog
  }

  private async manifest(catalog: Catalog): Promise<ManifestEntry[]> {
    const stored = this.meta('manifest')
    return stored ? (JSON.parse(stored) as ManifestEntry[]) : catalog.defaultManifest
  }

  // ---------------------------------------------------------------- boot

  private siteBase(): URL {
    return siteBaseUrl(this.env.SITE_URL || this.origin)
  }

  private boot(forImport = false): Promise<PHPRequestHandler> {
    if (!forImport && this.env.IMPORT_PACKAGE_SHA256 && !this.imported) throw new Error('Waiting for the migration package.')
    this.booting ??= this.bootOnce(forImport).catch((error) => {
      this.booting = null
      throw error
    })
    return this.booting
  }

  private async bootOnce(forImport: boolean): Promise<PHPRequestHandler> {
    const started = Date.now()
    const catalog = await this.catalog()
    const importedComponents: string[] = JSON.parse(this.meta('migration_components') ?? '[]')
    const overrides = new Set(importedComponents)
    const manifest = (await this.manifest(catalog)).filter(entry =>
      entry.kind === 'core' || !overrides.has((entry.kind === 'theme' ? 'themes/' : 'plugins/') + entry.slug))

    // The site's packs live in its own storage (pack-store.ts). A pack it does not have yet is copied in from the catalog,
    // one at a time, before PHP starts: at most one pack is in memory then, never all of them beside PHP.
    const names = manifest.flatMap((entry) => entry.packs)
    for (const name of names) if (!this.packs.has(name)) this.packs.import(name, await this.readVerified(name))
    this.packs.retain([...names, ...importedComponents.map(key => 'migration/' + key)])
    const packs = manifest.map((entry) => ({ entry, packs: entry.packs.map((name) => this.packs.open(name)) }))
    const [sqliteZip, salts] = await Promise.all([this.readVerified(catalog.sqlite), wordpressSalts(this.env.SITE_SECRET)])

    const phpEnv = { ...PHP_ENV_DEFAULTS, ...(this.env.PHP_ENV ? (JSON.parse(this.env.PHP_ENV) as Record<string, string>) : {}) }
    const handler = await bootWordPressAndRequestHandler({
      createPhpRuntime: () => createPhpRuntime(phpEnv),
      phpVersion: PHP_VERSION,
      siteUrl: this.siteBase().href.slice(0, -1),
      cookieStore: false,
      createFiles: { 'internal/shared/mu-plugins/sitemap-redirect.php': sitemapRedirect },
      maxPhpInstances: 1,
      phpIniEntries: phpIniEntries(this.env.PHP_INI),
      wordpressInstallMode: 'do-not-attempt-installing',
      sqliteIntegrationPluginZip: new File([sqliteZip.slice().buffer as ArrayBuffer], 'sqlite-database-integration.zip'),
      constants: {
        ...salts,
        // The dedicated installer opts only plugin capabilities into file changes. Core and themes stay operator-managed.
        FS_METHOD: 'direct',
        DISALLOW_FILE_EDIT: true,
        DISALLOW_FILE_MODS: true,
        AUTOMATIC_UPDATER_DISABLED: true,
        MONPRESS_UPDATE_CHECKS: this.env.MONPRESS_UPDATE_CHECKS === 'off' ? 'off' : 'on',
        WP_AUTO_UPDATE_CORE: false,
        // Scheduled events are run by the host when they are due (monpress-platform.php).
        DISABLE_WP_CRON: true,
        WP_ENVIRONMENT_TYPE: 'production',
        WP_DEBUG: false,
      },
      onPHPInstanceCreated: async (php: PHP) => {
        php.onMessage((raw: string) => this.onPhpMessage(raw))
      },
      hooks: {
        beforeWordPressFiles: async (php: PHP) => {
          const module = (php as unknown as Record<symbol, { FS: EmscriptenFS; HEAPU8: Uint8Array }>)[__private__dont__use]
          const FS = module.FS
          this.wasmMemory = {
            get buffer() {
              return module.HEAPU8.buffer as ArrayBuffer
            },
            heapTop: phpHeapTop,
          }
          this.FS = FS
          this.loadedFiles = new LoadedFiles()
          this.staticIndex = new StaticIndex()
          for (const { entry, packs: sources } of packs) {
            for (const pack of sources) {
              const mountPoint = mountPointFor(entry.kind)
              mountPack(FS, pack, mountPoint, this.lazyStats, this.loadedFiles)
              this.staticIndex.add(pack, mountPoint.slice(DOCROOT.length))
            }
          }
          for (const component of importedComponents) {
            const name = 'migration/' + component
            if (!this.packs.has(name)) continue  // Directory plugins are mounted by AdminPlugins and remain updatable.
            const pack = this.packs.open(name)
            const mount = mountPointFor(pack.index.kind)
            mountPack(FS, pack, mount, this.lazyStats, this.loadedFiles)
            this.staticIndex.add(pack, mount.slice(DOCROOT.length))
          }
          this.mountProjectCode(FS)
          this.plugins = new AdminPlugins(FS, this.packs, this.loadedFiles)
          FS.mkdirTree(`${DOCROOT}/wp-content/mu-plugins`)
          FS.writeFile(`${DOCROOT}/wp-content/mu-plugins/monpress-http.php`, httpPlugin)
          FS.writeFile(`${DOCROOT}/wp-content/mu-plugins/monpress-sqlite.php`, sqlitePlugin)
          FS.writeFile(`${DOCROOT}/wp-content/mu-plugins/monpress-offload-media.php`, offloadMediaPlugin)
          FS.writeFile(`${DOCROOT}/wp-content/mu-plugins/monpress-platform.php`, platformPlugin)
          FS.writeFile(`${DOCROOT}/wp-content/mu-plugins/monpress-plugin-installs.php`, installPlugin)
          FS.writeFile(`${DOCROOT}/wp-content/mu-plugins/monpress-updates.php`, updatesPlugin)
          // Outside the document root: only the control plane's export runs it.
          FS.mkdirTree('/internal/monpress')
          FS.writeFile('/internal/monpress/export.php', exportLibrary)
          FS.writeFile('/internal/monpress/import.php', importLibrary)
          this.writeDatabasePath(FS)
          const memfs = FS.lookupPath('/').node.mount.type
          const store = new FileStore(this.sql, FS, PERSISTED_ROOTS, this.lazyStats)
          store.install(memfs as never)
          store.restore()
          this.store = store
        },
      },
    })

    if (this.meta('installed') !== '1') await this.install(handler, !forImport)
    this.bootMs = Date.now() - started
    console.log(`[monpress] booted ${this.env.SITE_ID} in ${this.bootMs} ms, PHP memory ${((this.wasmMemory?.buffer.byteLength ?? 0) / 1048576).toFixed(1)} MiB`)
    return handler
  }

  /** WordPress's own installer, with this site's title, owner email and a random administrator password. */
  private async install(handler: PHPRequestHandler, persist: boolean) {
    const form = new URLSearchParams({
      language: this.env.SITE_LANGUAGE || '',
      weblog_title: this.env.SITE_TITLE || 'My Site',
      user_name: this.env.ADMIN_USER || 'admin',
      admin_password: randomToken(24),
      admin_password2: '',
      pw_weak: '1',
      admin_email: this.env.ADMIN_EMAIL || defaultAdminEmail(this.siteBase().href),
      blog_public: this.env.VISIBILITY === 'public' ? '1' : '0',
      Submit: 'Install WordPress',
    })
    form.set('admin_password2', form.get('admin_password')!)
    const response = await handler.request({
      url: new URL('wp-admin/install.php?step=2', this.siteBase()).href,
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: textEncoder.encode(form.toString()),
    })
    if (!/Success|already installed/i.test(response.text)) throw new Error(`WordPress's installer did not finish (HTTP ${response.httpStatusCode}): ${response.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 600)}`)
    await this.runPhp(`<?php
      require_once '/wordpress/wp-load.php';
      update_option('permalink_structure', '/%postname%/');
      flush_rewrite_rules(false);
      echo 'ok';`, handler)
    if (persist) {
      this.store!.persist()
      this.setMeta('installed', '1')
    }
  }

  /**
   * WordPress's SQLite integration keeps the database in a hidden folder with a random name, recorded in
   * wp-content/database/db-path.php. That file is PHP, which the store never saves from a request, so the host writes
   * it at every boot instead, with the folder name chosen once and kept in the site's storage.
   */
  private writeDatabasePath(FS: EmscriptenFS) {
    let folder = this.meta('db_folder')
    if (!folder) {
      folder = `.ht.${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')}`
      this.setMeta('db_folder', folder)
    }
    FS.mkdirTree(`${DOCROOT}/wp-content/database/${folder}`)
    FS.writeFile(`${DOCROOT}/wp-content/database/db-path.php`, `<?php\n// Written by MonPress at every boot (the database lives in the site's storage).\nreturn __DIR__ . '/${folder}/.ht.sqlite';\n`)
  }

  private mountProjectCode(FS: EmscriptenFS) {
    for (const row of this.sql.exec<{ path: string; data: ArrayBuffer }>('SELECT path, data FROM mp_code').toArray()) {
      const full = `${DOCROOT}/wp-content/${row.path}`
      FS.mkdirTree(full.slice(0, full.lastIndexOf('/')))
      FS.writeFile(full, new Uint8Array(row.data))
    }
  }

  private async runPhp(code: string, booted?: PHPRequestHandler) {
    // During boot (the installer) the handler is passed in: waiting on boot() there would wait on itself.
    const handler = booted ?? (await this.boot())
    const php = await handler.getPrimaryPhp()
    const site = this.siteBase()
    return php.run({ code, env: { DOCUMENT_ROOT: DOCROOT, HTTP_HOST: site.host, SERVER_NAME: site.hostname, HTTPS: site.protocol === 'https:' ? 'on' : '' } })
  }

  // ---------------------------------------------------------------- PHP → host

  private async onPhpMessage(raw: string): Promise<string> {
    let message: Record<string, unknown>
    try {
      message = JSON.parse(raw)
    } catch {
      return ''
    }
    switch (message.type) {
      case 'monpress.http.target':
        return JSON.stringify(httpTarget(message.url, typeof message.base === 'string' ? message.base : undefined))
      case 'monpress.http.dns':
        if (this.privateMigration()) return JSON.stringify([])
        return JSON.stringify(await resolveHttpHost(String(message.host)))
      case 'monpress.http':
        return JSON.stringify(await this.outbound(message as never))
      case 'monpress.installed-plugins':
        return JSON.stringify(this.plugins?.installed() ?? [])
      case 'monpress.plugin-change':
        if (!this.pluginAdmin || !this.plugins) return JSON.stringify({ error: 'Use the WordPress plugin administration screen.' })
        try {
          this.plugins.change(this.pluginAdmin, String(message.action), String(message.slug), String(message.source), String(message.previous))
          return JSON.stringify({ ok: true })
        } catch (error) {
          if (message.action === 'save' || message.action === 'delete') this.restorePluginFiles = true
          return JSON.stringify({ error: error instanceof Error ? error.message : 'Could not save the plugin.' })
        }
      case 'monpress.cron':
        this.nextCron = Number(message.next) || 0
        return '{}'
      case 'monpress.mail':
        return JSON.stringify(await this.sendMail(message))
      case 'monpress.login': {
        const login = this.logins.get(String(message.code))
        this.logins.delete(String(message.code))
        if (!login || login.expires < Date.now()) return JSON.stringify({ ok: false })
        return JSON.stringify({ ok: true, user: login.user, redirect: login.redirect, preview_cookie: login.previewCookie })
      }
      default:
        return ''
    }
  }

  private privateMigration() {
    return this.importing || (this.imported && this.env.VISIBILITY !== 'public')
  }

  private async outbound(message: { url: string; method: string; headers: Record<string, string>; body: string | null; timeout: number; followRedirects: boolean; blocking: boolean; limitResponseSize?: number | null }) {
    try {
      if (this.privateMigration()) return { error: 'External requests are paused on this private migration preview.' }
      const canonical = httpTarget(message.url)
      if (!canonical) return { error: 'A valid HTTP URL is required.' }
      const target = new URL(canonical.url)
      const self = this.siteBase()
      if (target.host === self.host || target.hostname === 'localhost' || target.hostname === '127.0.0.1') {
        if (sitePathname(target.pathname, self) === null) return { error: 'Local callbacks must be within this WordPress installation.' }
        // The site asking itself. Its one PHP process is busy with this request, so a request that does not wait for
        // its answer (WP-Cron's spawn, background jobs) runs right after it; one that waits cannot be answered.
        if (!message.blocking) {
          this.deferred.push({ url: message.url, method: message.method, headers: message.headers, body: message.body ? b64.decode(message.body) : undefined })
          return { status: 200, statusText: 'OK', headers: {}, body: '' }
        }
        return { error: 'The site cannot request its own pages while it is answering a request.' }
      }
      // Everything this request has written so far is saved before anything outside can see its effects.
      this.store?.persist()
      const response = await fetch(target, {
        method: message.method,
        headers: message.headers,
        body: message.body && !['GET', 'HEAD'].includes(message.method) ? b64.decode(message.body) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(1, Math.min(message.timeout || 5, 60)) * 1000),
      })
      const headers: Record<string, string> = {}
      response.headers.forEach((value, name) => {
        if (name !== 'set-cookie') headers[name] = value
      })
      const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
      // PHP validates each Location before dispatching a new hop. Intermediate bodies can be discarded.
      const redirect = message.followRedirects && [301, 302, 303, 307, 308].includes(response.status) && !!headers.location
      const readBody = message.blocking && !redirect
      const body = readBody ? await outboundBody(response, message.limitResponseSize) : new Uint8Array(0)
      if (!readBody) await response.body?.cancel()
      return { status: response.status, statusText: response.statusText, headers, setCookies, body: b64.encode(body) }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Sends what wp_mail() built. The body is the common shape of transactional mail APIs: `text` or `html` (from the
   * message's Content-Type), `replyTo` and `fromName` from its headers.
   */
  private async sendMail(message: Record<string, unknown>): Promise<{ sent: boolean; error?: string }> {
    if (this.privateMigration()) return { sent: false, error: 'Mail is paused on this private migration preview.' }
    if (!this.env.MAIL_URL) return { sent: false, error: 'Email is not set up for this site.' }
    const payload = mailPayload(message)
    if (!payload.to.length) return { sent: false, error: 'The message has no recipient.' }
    try {
      const response = await fetch(this.env.MAIL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.env.MAIL_TOKEN ? { authorization: `Bearer ${this.env.MAIL_TOKEN}` } : {}) },
        body: JSON.stringify(payload),
      })
      if (!response.ok) return { sent: false, error: `The email service answered ${response.status}.` }
      return { sent: true }
    } catch (error) {
      return { sent: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  // ---------------------------------------------------------------- requests

  private async phpRequest(request: Request, body?: Uint8Array) {
    const site = this.siteBase()
    const requested = new URL(request.url)
    const pathname = sitePathname(requested.pathname, site)
    if (pathname === null) throw new Error('Request is outside this WordPress installation.')
    // Playground uses the full public path for REQUEST_URI and strips the configured mount for filesystem lookup.
    const publicUrl = new URL(site)
    publicUrl.pathname = requested.pathname
    publicUrl.search = requested.search
    const handler = await this.boot()
    const headers: Record<string, string> = {}
    request.headers.forEach((value, name) => {
      headers[name] = value
    })
    headers.host = site.host
    // Authenticate the outer HTTP request independently of the PHP-to-host message. Frontend PHP
    // and unrelated admin-ajax actions cannot promote executable files into the durable code store.
    const operation = await pluginAdminOperation(request, body, pathname)
    if (operation) {
      const php = await handler.getPrimaryPhp()
      // WordPress selects its admin cookie from $_SERVER['HTTPS']. Match the ordinary request handler.
      const permission = await php.run({
        code: pluginPermission,
        protocol: site.protocol.slice(0, -1),
        headers: { host: site.host, cookie: request.headers.get('cookie') ?? '' },
        $_SERVER: { DOCUMENT_ROOT: DOCROOT, HTTPS: site.protocol === 'https:' ? 'on' : '' },
        env: {
          MONPRESS_ADMIN_CAP: operation.capability,
          MONPRESS_ADMIN_NONCE: operation.nonce, MONPRESS_ADMIN_ACTION: operation.nonceAction,
        },
      })
      this.pluginAdmin = permission.exitCode === 0 && permission.text === 'allowed' ? operation : null
    }
    try {
      const response = await handler.request({ url: publicUrl.href, method: request.method as never, headers, body })
      this.store!.persist()
      return response
    } finally {
      this.pluginAdmin = null
      this.plugins?.endRequest()
      if (this.restorePluginFiles) {
        this.restorePluginFiles = false
        this.reset()
      }
    }
  }

  private afterRequest() {
    const evicted = this.loadedFiles.trim(LOADED_CODE_BUDGET)
    if (evicted) this.lazyStats.evictedFiles = (this.lazyStats.evictedFiles ?? 0) + evicted
    if (this.nextCron > 0 && !this.privateMigration()) {
      // Due events are run 30 s after a request at the soonest. Still due right after a run (an event that fails every
      // time, or WordPress's own lock held by a run that died), they are tried again in a few minutes, not every 30 s.
      const overdue = this.nextCron * 1000 <= Date.now()
      const at = Math.max(this.nextCron * 1000, Date.now() + (overdue && Date.now() - this.cronRanAt < 60_000 ? CRON_RETRY_MS : 30_000))
      void this.ctx.storage.getAlarm().then((current) => {
        if (current === null || Math.abs(current - at) > 1000) return this.ctx.storage.setAlarm(at)
      })
    }
    if (this.deferred.length) {
      const jobs = this.deferred.splice(0)
      for (const job of jobs) {
        void this.exclusive(async () => {
          await this.phpRequest(new Request(job.url, { method: job.method, headers: job.headers, body: job.body && !['GET', 'HEAD'].includes(job.method) ? (job.body as BodyInit) : undefined }), job.body)
        }).catch((error) => console.error('[monpress] deferred request failed', error))
      }
    }
  }

  /**
   * WordPress's scheduled events, run as a server's system cron runs them: wp-cron.php with no `doing_wp_cron` of its
   * own, so WordPress takes its lock and runs what is due. Called with `?doing_wp_cron=<time>`, WordPress runs only when
   * that matches the lock a spawning request set, which here none does: nothing ever ran, the events stayed due, and
   * every site was woken (and booted) every 30 seconds for nothing (UAT, 20 November 2026).
   */
  private async runCron() {
    if (this.privateMigration() || (this.env.IMPORT_PACKAGE_SHA256 && !this.imported)) return
    await this.exclusive(async () => {
      await this.phpRequest(new Request(new URL('wp-cron.php', this.siteBase())))
    })
    this.cronRanAt = Date.now()
    this.afterRequest()
  }

  async alarm() {
    await this.runCron()
  }

  override async fetch(request: Request): Promise<Response> {
    cloudflareClock(this.env.MONPRESS_CLOUDFLARE_CLOCK)
    const url = new URL(request.url)
    this.origin ||= url.origin
    const pathname = sitePathname(url.pathname, this.siteBase())
    if (pathname === null) return new Response('Not found', { status: 404 })
    if (pathname === '/_monpress/ops') return this.ops(request)
    if (this.env.IMPORT_PACKAGE_SHA256 && !this.imported) return json({ error: 'Waiting for the migration package.' }, 409)
    if (pathname === '/wp-cron.php' && this.privateMigration()) return new Response(null, { status: 204 })
    if (pathname === '/_monpress/login') return this.login(request, url)
    if (request.method === 'GET' || request.method === 'HEAD') {
      const direct = await this.direct(pathname, request.method)
      if (direct) return direct
    }
    return this.serveWordPress(request, pathname)
  }

  private async serveWordPress(request: Request, pathname: string): Promise<Response> {
    let body: Uint8Array | undefined
    if (!['GET', 'HEAD'].includes(request.method)) {
      const url = new URL(request.url)
      if (pathname === '/wp-admin/update.php' && url.searchParams.get('action') === 'upload-plugin') {
        // A 16 MiB archive plus room for the ordinary multipart fields.
        const limit = 17 * 1024 * 1024
        if (Number(request.headers.get('content-length')) > limit) return new Response('Plugin upload is too large.', { status: 413 })
        body = await outboundBody(new Response(request.body), limit + 1)
        if (body.length > limit) return new Response('Plugin upload is too large.', { status: 413 })
      } else {
        body = new Uint8Array(await request.arrayBuffer())
      }
    }
    const response = await this.exclusive(() => this.phpRequest(request, body))
    this.afterRequest()
    const headers = new Headers()
    for (const [name, values] of Object.entries(response.headers)) for (const value of values) headers.append(name, value)
    headers.set('x-powered-by', `MonPress ${MONPRESS_VERSION}`)
    return new Response(request.method === 'HEAD' ? null : response.bytes, { status: response.httpStatusCode, headers })
  }

  /**
   * Stylesheets, scripts, images and fonts from the packs, and uploads from storage, answered without PHP and without
   * loading them into PHP's filesystem.
   */
  private async direct(pathname: string, method: string): Promise<Response | null> {
    if (!staticType(pathname)) return null
    await this.exclusive(() => this.boot())
    const fromPack = this.staticIndex.response(pathname, method)
    if (fromPack) return fromPack
    // A deleted plugin asset must not fall through to WordPress's permalink guessing.
    if (pathname.startsWith('/wp-content/plugins/')) {
      let path: string
      try {
        path = decodeURIComponent(pathname)
      } catch {
        return new Response('Not found', { status: 404 })
      }
      if (path.split('/').includes('..') || !this.FS!.analyzePath(DOCROOT + path).exists) {
        return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } })
      }
    }
    if (pathname.startsWith('/wp-content/uploads/')) {
      let path: string
      try {
        path = decodeURIComponent(pathname)
      } catch {
        return null
      }
      if (path.split('/').includes('..')) return null
      const bytes = this.store?.read(`${DOCROOT}${path}`)
      if (!bytes) return null
      return new Response(method === 'HEAD' ? null : bytes, {
        headers: { 'content-type': staticType(path)!, 'content-length': String(bytes.length), 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff', 'x-monpress-static': 'upload' },
      })
    }
    return null
  }

  /** Exchange a signed link for cookies only after WordPress resolves its requested account. */
  private async login(request: Request, url: URL): Promise<Response> {
    const claims = await verifyToken(this.env.SITE_SECRET, url.searchParams.get('token') ?? '', 'login', this.env.SITE_ID)
    if (!claims) return new Response('This sign-in link is invalid or expired. Open the site again from its control panel.', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } })
    await this.exclusive(() => this.boot())
    const code = randomToken(18)
    const preview = await signToken(this.env.SITE_SECRET, { p: 'preview', s: this.env.SITE_ID, exp: Math.floor(Date.now() / 1000) + 7 * 86400, n: randomToken(6) })
    const base = this.siteBase()
    let redirect = claims.r
    if (redirect && base.pathname !== '/') {
      const destination = URL.canParse(redirect, base) ? new URL(redirect, base) : null
      redirect = destination?.origin === base.origin && sitePathname(destination.pathname, base) !== null ? destination.href : undefined
    }
    this.logins.set(code, { user: claims.u, redirect, previewCookie: previewCookie(preview, base.protocol === 'https:', undefined, base.pathname), expires: Date.now() + 60_000 })
    try {
      const callback = new URL(base)
      callback.searchParams.set('monpress_login', code)
      const response = await this.serveWordPress(new Request(callback, { headers: request.headers }), '/')
      response.headers.set('cache-control', 'no-store')
      response.headers.set('referrer-policy', 'no-referrer')
      return response
    } finally {
      this.logins.delete(code)
    }
  }

  // ---------------------------------------------------------------- ops (control plane)

  private async ops(request: Request): Promise<Response> {
    if (request.method !== 'POST') return json({ error: 'POST only' }, 405)
    const bearer = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
    if (!(await verifyToken(this.env.SITE_SECRET, bearer, 'ops', this.env.SITE_ID))) return json({ error: 'Not allowed' }, 403)
    if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/zip') {
      return this.exclusive(() => this.importSite(request))
    }
    let body: Record<string, unknown>
    try {
      body = (await request.json()) as Record<string, unknown>
    } catch {
      return json({ error: 'Send a JSON body' }, 400)
    }
    try {
      if (this.env.IMPORT_PACKAGE_SHA256 && !this.imported && body.op !== 'status') return json({ error: 'Waiting for the migration package.' }, 409)
      if (body.op === 'export') return await this.exclusive(() => this.exportSite())
      // What the alarm does, on demand (tests, operators): it takes the site's turn itself, so it is not run inside one.
      if (body.op === 'cron') {
        await this.runCron()
        return json({ next: this.nextCron, now: Math.floor(Date.now() / 1000) })
      }
      return json(await this.exclusive(() => this.op(body)))
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500)
    }
  }

  private async op(body: Record<string, unknown>): Promise<unknown> {
    switch (body.op) {
      case 'status': {
        const handler = this.booting ? await this.booting : null
        return {
          monpress: MONPRESS_VERSION,
          php: PHP_VERSION,
          phpRelease: PHP_RELEASE,
          booted: handler !== null,
          bootMs: this.bootMs,
          installed: this.meta('installed') === '1',
          migration: JSON.parse(this.meta('migration_receipt') ?? 'null'),
          manifest: JSON.parse(this.meta('manifest') ?? 'null'),
          storedBytes: this.store?.size() ?? null,
          lazy: this.lazyStats,
          // PHP's WebAssembly memory only grows; with the files read so far it is most of what this site's isolate holds.
          wasmMemoryBytes: this.wasmMemory?.buffer.byteLength ?? null,
          wasmHeapTopBytes: this.wasmMemory?.heapTop() ?? null,
          // The code packs are in the site's storage, not in memory (pack-store.ts).
          storedPackBytes: this.packs.size(),
          // JavaScript-side memory: every file whose bytes are loaded (code read so far, OPcache's compiled scripts, the
          // database, uploads touched).
          loadedCodeBytes: this.loadedFiles.total,
          fileBytes: this.FS ? loadedFileBytes(this.FS) : null,
          nextCron: this.nextCron,
        }
      }
      case 'php': {
        const result = await this.runPhp(String(body.code ?? ''))
        const saved = this.store!.persist()
        return { text: result.text, errors: result.errors, exitCode: result.exitCode, saved }
      }
      case 'code.put': {
        await this.boot()
        const files = (body.files ?? []) as Array<{ path: string; data: string }>
        for (const file of files) {
          const path = projectCodePath(file.path)
          if (!path) throw new Error(`Not a theme or plugin path: ${file.path}`)
          if (path.startsWith('plugins/')) this.plugins!.protectOperatorCode(path.split('/')[1])
          const bytes = b64.decode(file.data)
          this.sql.exec('INSERT OR REPLACE INTO mp_code (path, data) VALUES (?, ?)', path, bytes)
          const full = `${DOCROOT}/wp-content/${path}`
          this.FS!.mkdirTree(full.slice(0, full.lastIndexOf('/')))
          this.FS!.writeFile(full, bytes)
        }
        return { written: files.length }
      }
      case 'code.delete': {
        await this.boot()
        const paths = (body.paths ?? []) as string[]
        for (const raw of paths) {
          const path = projectCodePath(raw)
          if (!path) throw new Error(`Not a theme or plugin path: ${raw}`)
          if (path.startsWith('plugins/') && this.packs.has('wp-admin/' + path.split('/')[1])) throw new Error('This plugin is managed in wp-admin.')
          this.sql.exec('DELETE FROM mp_code WHERE path = ?', path)
          const full = `${DOCROOT}/wp-content/${path}`
          if (this.FS!.analyzePath(full).exists) this.FS!.unlink(full)
        }
        return { deleted: paths.length }
      }
      case 'code.list':
        return { files: this.sql.exec<{ path: string; size: number }>('SELECT path, length(data) AS size FROM mp_code ORDER BY path').toArray() }
      case 'manifest.set': {
        const manifest = body.manifest as ManifestEntry[]
        if (!Array.isArray(manifest) || !manifest.some((entry) => entry.kind === 'core')) throw new Error('A manifest needs WordPress core')
        // An explicit operator selection replaces the imported copy of the same component.
        const selected = new Set(manifest.filter(entry => entry.kind !== 'core')
          .map(entry => (entry.kind === 'theme' ? 'themes/' : 'plugins/') + entry.slug))
        const imported: string[] = JSON.parse(this.meta('migration_components') ?? '[]')
        this.ctx.storage.transactionSync(() => {
          this.setMeta('manifest', JSON.stringify(manifest))
          if (imported.length) this.setMeta('migration_components', JSON.stringify(imported.filter(key => !selected.has(key))))
        })
        this.reset()
        return { ok: true }
      }
      default:
        throw new Error(`Unknown op ${String(body.op)}`)
    }
  }

  /** Only an authenticated operator can import executable WordPress code. Publish the database, code,
   * uploads and receipt together; ordinary traffic never sees a partial site. */
  private async importSite(request: Request): Promise<Response> {
    if (this.env.VISIBILITY === 'public') return json({ error: 'Create a fresh private site for this package.' }, 409)
    if (this.meta('installed') && !this.imported) return json({ error: 'This site is already installed. Create a fresh private site.' }, 409)
    if (Number(request.headers.get('content-length')) > MAX_PACKAGE_BYTES) return json({ error: 'Migration ZIP exceeds 24 MiB.' }, 413)
    let bytes = await outboundBody(new Response(request.body), MAX_PACKAGE_BYTES + 1)
    if (bytes.length > MAX_PACKAGE_BYTES) return json({ error: 'Migration ZIP exceeds 24 MiB.' }, 413)
    const sha256 = await sha256Hex(bytes)
    if (this.env.IMPORT_PACKAGE_SHA256 && this.env.IMPORT_PACKAGE_SHA256 !== sha256) return json({ error: 'This project is reserved for a different migration package.' }, 409)
    const previous = this.meta('migration_receipt')
    if (previous) {
      const receipt = JSON.parse(previous)
      return receipt.sha256 === sha256 ? json(receipt) : json({ error: 'This site already contains a different migration.' }, 409)
    }
    if (this.booting || this.meta('manifest') || this.sql.exec('SELECT 1 FROM mp_code LIMIT 1').toArray().length) {
      return json({ error: 'Import requires a fresh site without project code or an existing installation.' }, 409)
    }
    const staging = new MigrationStore(this.sql)
    staging.clear()
    try {
      const archive = inspectPackage(bytes)
      await stagePackage(bytes, archive, (path, data) => staging.write(path, data))
      bytes = new Uint8Array(0)
      this.importing = true
      const handler = await this.boot(true)
      const fs = this.FS!
      staging.mountDatabaseInputs(fs, archive.sizes)
      const php = await handler.getPrimaryPhp()
      const result = await php.run({
        code: `<?php
          try {
            define('SHORTINIT', true);
            require '/wordpress/wp-load.php';
            require '/internal/monpress/import.php';
            echo json_encode(monpress_import_database('/tmp/monpress-migration', '/tmp/monpress-import.sqlite', getenv('MONPRESS_TARGET_URL'), null, true));
          } catch (Throwable $e) { echo json_encode(['error' => $e->getMessage()]); }`,
        env: { MONPRESS_TARGET_URL: this.siteBase().href.slice(0, -1), DOCUMENT_ROOT: DOCROOT },
      })
      let db
      try { db = JSON.parse(result.text) } catch { throw new Error('Database conversion did not finish. Check the source schema and the target WordPress version.') }
      if (db?.error) throw new Error(String(db.error).slice(0, 500))
      if (result.exitCode !== 0 || !Number.isSafeInteger(db?.tables) || !Number.isSafeInteger(db.rows) || !Array.isArray(db.activePlugins)) {
        throw new Error('The database importer returned an incomplete report.')
      }
      const paths = new Set(archive.manifest.files.map(file => file.path))
      for (const plugin of db.activePlugins) {
        if (!paths.has('wp-content/plugins/' + plugin)) throw new Error('Package is missing an active plugin: ' + plugin)
      }
      for (const theme of [db.template, db.stylesheet]) {
        if (!paths.has('wp-content/themes/' + theme + '/style.css')) throw new Error('Package is missing an active theme: ' + theme)
      }
      const receipt = { ...db, sha256, files: paths.size, bytes: archive.total, warnings: archive.manifest.warnings }
      const output = fs.lookupPath('/tmp/monpress-import.sqlite').node
      if (!output.contents || !output.usedBytes) throw new Error('The database importer produced an empty file.')
      const database = output.contents.subarray(0, output.usedBytes)
      const databasePath = DOCROOT + '/wp-content/database/' + this.meta('db_folder') + '/.ht.sqlite'
      this.ctx.storage.transactionSync(() => {
        const components = staging.publish(archive.manifest, this.packs, databasePath, database)
        this.setMeta('migration_components', JSON.stringify(components))
        this.setMeta('installed', '1')
        this.setMeta('migration_receipt', JSON.stringify(receipt))
        staging.clear()
      })
      this.imported = true
      return json(receipt)
    } catch (error) {
      staging.clear()
      return json({ error: error instanceof Error ? error.message : 'Migration failed.' }, 422)
    } finally {
      this.importing = false
      this.nextCron = 0
      this.reset()
    }
  }

  /**
   * The whole site as a standard WordPress package (database.sql in MySQL, wp-content, README.txt), so it can move to
   * any WordPress host.
   */
  private async exportSite(): Promise<Response> {
    await this.boot()
    const zipPath = '/tmp/monpress-export.zip'
    const result = await this.runPhp(`<?php
      require_once '/wordpress/wp-load.php';
      require_once '/internal/monpress/export.php';
      echo json_encode(monpress_export('${zipPath}'));`)
    let stats: Record<string, unknown>
    try {
      stats = JSON.parse(result.text) as Record<string, unknown>
    } catch {
      throw new Error(`The export did not finish: ${(result.errors || result.text).slice(0, 500)}`)
    }
    const bytes = this.FS!.readFile(zipPath)
    this.FS!.unlink(zipPath)
    const slug = this.siteBase().hostname.replace(/[^a-z0-9.-]/gi, '-')
    return new Response(bytes, {
      headers: {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${slug}-wordpress-${new Date().toISOString().slice(0, 10)}.zip"`,
        'cache-control': 'no-store',
        'x-monpress-export': JSON.stringify(stats),
      },
    })
  }

  /** Drop the running PHP so the next request boots with the current manifest and code. */
  private reset() {
    this.booting = null
    this.FS = null
    this.store = null
    this.plugins = null
    this.wasmMemory = null
  }
}


export type { MemfsNode }
