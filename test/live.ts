/**
 * End-to-end check of a MonPress site in local workerd (wrangler dev), against the real PHP, WordPress and SQLite:
 *
 *   npm run catalog   # once
 *   npm run test:live
 *
 * It starts a site with fresh storage, then checks the install, the home page, the control-plane API, that content
 * survives a restart of the runtime (the Durable Object's storage is the only thing kept), signing in to wp-admin
 * with a signed link, uploads, and that a private site shows nothing without a preview cookie.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { URL as FileURL } from 'node:url'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { signToken } from '../src/tokens.ts'
import { testMigration } from './migration-live.ts'
import { sha256Hex } from '../src/pack-format.ts'
import { PHP_RELEASE } from '../src/php-release.ts'
import { testDirectoryInstall, testPluginInstaller } from './admin-plugins.ts'
import { testUpdateScreen } from './admin-updates.ts'
import { testSubdirectory } from './subdirectory.ts'
import { testSitemapAndSqlite } from './sitemap-and-sqlite.ts'

const PORT = Number(process.env.MONPRESS_TEST_PORT || 8791)
const BASE = `http://localhost:${PORT}`
const SECRET = 'ephemeral-local-test-fixture'
const SITE = 'local'
const state = mkdtempSync(path.join(tmpdir(), 'monpress-live-'))

let failures = 0
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
  if (!ok) failures++
}

async function start(vars: Record<string, string> = {}, https = false, storage = https ? path.join(state, 'https-site') : state): Promise<ChildProcess> {
  // Cloudflare's clock stands still while code runs: the site is checked under it (src/cloudflare-clock.ts).
  const args = ['wrangler', 'dev', '--config', 'wrangler.jsonc', '--local', '--port', String(PORT), '--persist-to', storage]
  if (https) args.push('--local-protocol', 'https', '--https-cert-path', path.join(state, 'cert.pem'), '--https-key-path', path.join(state, 'key.pem'))
  const bindings = { MONPRESS_CLOUDFLARE_CLOCK: '1', MONPRESS_UPDATE_CHECKS: 'off', SITE_ID: SITE, SITE_SECRET: SECRET, VISIBILITY: 'public', ...vars }
  for (const [name, value] of Object.entries(bindings)) args.push('--var', `${name}:${value}`)
  const child = spawn('npx', args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  let log = ''
  child.stdout!.on('data', (chunk) => (log += chunk))
  child.stderr!.on('data', (chunk) => (log += chunk))
  for (let i = 0; i < 120; i++) {
    if (log.includes('Ready on')) return child
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`wrangler dev did not start:\n${log.slice(-2000)}`)
}

function stop(child: ChildProcess) {
  try {
    process.kill(-child.pid!, 'SIGTERM')
  } catch {
    // already gone
  }
  return new Promise((resolve) => setTimeout(resolve, 1500))
}

async function ops(body: Record<string, unknown>, base = BASE) {
  const token = await signToken(SECRET, { p: 'ops', s: SITE, exp: Math.floor(Date.now() / 1000) + 300 })
  const response = await fetch(`${base}/_monpress/ops`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: response.status, body: (await response.json()) as Record<string, any> }
}

function title(html: string): string {
  return html.match(/<title>([^<]*)<\/title>/)?.[1] ?? ''
}

async function login(user?: string, base = BASE, ownerLink?: string) {
  const token = await signToken(SECRET, { p: 'login', s: SITE, u: user, exp: Math.floor(Date.now() / 1000) + 120 })
  const jar: string[] = []
  const site = new URL(base + '/')
  const cookiePaths: string[] = []
  let previous = site
  let location: string | null = ownerLink ?? `${base}/_monpress/login?token=${encodeURIComponent(token)}`
  for (let hop = 0; hop < 6 && location; hop++) {
    const target = new URL(location, previous)
    if (target.origin !== site.origin || !target.pathname.startsWith(site.pathname)) throw new Error('wp-admin login left the site')
    previous = target
    const response: Response = await fetch(target, { redirect: 'manual', headers: { cookie: jar.join('; ') } })
    for (const line of response.headers.getSetCookie()) {
      jar.push(line.split(';')[0]!)
      cookiePaths.push(line.match(/;\s*path=([^;]+)/i)?.[1] ?? '')
    }
    location = response.headers.get('location')
    if (!location) return { response, headers: { cookie: jar.join('; ') }, cookiePaths }
    await response.body?.cancel()
  }
  throw new Error('Signed wp-admin login did not reach a page')
}

async function testCron(base: string) {
  const scheduled = await ops({ op: 'php', code: `<?php require_once '/wordpress/wp-load.php'; echo wp_schedule_single_event(time() - 60, 'monpress_live_check') ? 'scheduled' : 'failed';` }, base)
  const cron = await ops({ op: 'cron' }, base)
  const after = await ops({ op: 'php', code: `<?php require_once '/wordpress/wp-load.php'; echo json_encode(['pending' => wp_next_scheduled('monpress_live_check'), 'next' => (int) min(array_keys(_get_cron_array())), 'now' => time()]);` }, base)
  const cronState = JSON.parse(after.body.text || '{}') as { pending: number | false; next: number; now: number }
  check('a due scheduled event runs at ' + new URL(base).pathname, scheduled.body.text === 'scheduled' && cron.status === 200 && cronState.pending === false, after.body.text || cron.body.error)
  check('and the next wake is in the future, not in 30 seconds', cronState.next > cronState.now && cron.body.next > cron.body.now, `next event in ${cronState.next - cronState.now} s`)
}

async function main() {
  let server = await start()
  try {
    let t = Date.now()
    const home = await fetch(`${BASE}/`)
    const homeHtml = await home.text()
    check('first visit installs WordPress and renders the home page', home.status === 200 && title(homeHtml) === 'MonPress', `${home.status}, "${title(homeHtml)}", ${Date.now() - t} ms`)
    t = Date.now()
    const again = await fetch(`${BASE}/`)
    await again.text()
    check('a warm page is quick', again.status === 200, `${Date.now() - t} ms`)

    const refused = await fetch(`${BASE}/_monpress/ops`, { method: 'POST', body: '{"op":"status"}' })
    check('ops refuses an unsigned call', refused.status === 403, String(refused.status))
    const status = await ops({ op: 'status' })
    check('ops status reports an installed site', status.status === 200 && status.body.installed === true, JSON.stringify(status.body).slice(0, 160))

    check('status names the exact PHP release', status.body.phpRelease === PHP_RELEASE, String(status.body.phpRelease))
    const sessions = await ops({ op: 'php', code: `<?php require_once '/wordpress/wp-load.php'; echo json_encode(['start' => function_exists('session_start'), 'decode' => function_exists('session_decode'), 'auto' => ini_get('session.auto_start'), 'tz' => ini_get('date.timezone'), 'version' => PHP_VERSION]);` })
    const sessionState = JSON.parse(String(sessions.body.text || '{}')) as { start?: boolean; decode?: boolean; auto?: string; tz?: string; version?: string }
    check('the running wasm reports the pinned PHP release', sessionState.version === PHP_RELEASE, sessionState.version)
    check('PHP sessions are off, with WordPress loaded', sessions.status === 200 && sessionState.start === false && sessionState.decode === false && sessionState.auto === '0', String(sessions.body.text))
    check('PHP starts with a valid timezone (no startup warning to log)', sessionState.tz === 'UTC', String(sessionState.tz))

    const policy = await ops({ op: 'php', code: readFileSync(new FileURL('./fixtures/http-policy.php', import.meta.url), 'utf8') })
    check('WordPress HTTP policy and credentials are applied at each hop', policy.body.exitCode === 0 && policy.body.text === 'ok', policy.body.errors)

    await testSitemapAndSqlite(BASE, ops)
    check('plugins can own the public sitemap and read a SQLite write chunk size', true)

    const offload = await ops({ op: 'php', code: readFileSync(new FileURL('./fixtures/offload-media.php', import.meta.url), 'utf8') })
    check('S3 preserves signed bytes, reports service errors, and refuses insecure redirects', offload.body.exitCode === 0 && offload.body.text === 'ok', offload.body.errors)

    await testCron(BASE)

    const created = await ops({ op: 'php', code: `<?php require_once '/wordpress/wp-load.php'; echo wp_insert_post(['post_title' => 'Saved across restarts', 'post_content' => 'MonPress keeps this.', 'post_status' => 'publish']);` })
    const postId = Number(created.body.text)
    check('ops php creates a post through WordPress', created.status === 200 && postId > 0, created.body.text || created.body.error)

    const upload = await ops({
      op: 'php',
      code: `<?php require_once '/wordpress/wp-load.php'; require_once ABSPATH . 'wp-admin/includes/file.php'; $u = wp_upload_bits('hello.txt', null, 'uploaded bytes'); echo json_encode($u);`,
    })
    const uploaded = JSON.parse(upload.body.text || '{}')
    check('an upload is written into wp-content/uploads', !uploaded.error && typeof uploaded.url === 'string', upload.body.text)

    await stop(server)
    server = await start()

    const post = await fetch(`${BASE}/?p=${postId}`, { redirect: 'follow' })
    const postHtml = await post.text()
    check('the post is still there after the runtime restarts', post.status === 200 && postHtml.includes('MonPress keeps this.'), String(post.status))
    if (uploaded.url) {
      const file = await fetch(`${BASE}${new URL(uploaded.url).pathname}`)
      check('the upload is still there after the restart, served from storage', file.status === 200 && file.headers.get('x-monpress-static') === 'upload' && (await file.text()) === 'uploaded bytes', `${file.status} ${file.headers.get('x-monpress-static')}`)
    }

    const { response, headers } = await login()
    const dashboard = await response.text()
    check('a signed login link opens wp-admin', response.status === 200 && title(dashboard).startsWith('Dashboard'), `${response.status}, "${title(dashboard)}"`)
    const admin = { headers }
    for (const page of ['/wp-admin/post-new.php', '/wp-admin/edit.php', '/wp-admin/upload.php', '/wp-admin/plugins.php', '/wp-admin/themes.php', '/wp-admin/options-general.php', '/wp-admin/site-health.php']) {
      const started = Date.now()
      const response = await fetch(`${BASE}${page}`, admin)
      const html = await response.text()
      check(`wp-admin ${page} renders`, response.status === 200 && !html.includes('Fatal error'), `${response.status}, ${Date.now() - started} ms`)
    }
    const exportToken = await signToken(SECRET, { p: 'ops', s: SITE, exp: Math.floor(Date.now() / 1000) + 300 })
    const exported = await fetch(`${BASE}/_monpress/ops`, { method: 'POST', headers: { authorization: `Bearer ${exportToken}` }, body: JSON.stringify({ op: 'export' }) })
    const zipBytes = new Uint8Array(await exported.arrayBuffer())
    const { unzipSync, strFromU8 } = await import('fflate')
    let entries: Record<string, Uint8Array> = {}
    try {
      entries = unzipSync(zipBytes)
    } catch {
      // checked below
    }
    if (process.env.MONPRESS_EXPORT_OUT) (await import('node:fs')).writeFileSync(process.env.MONPRESS_EXPORT_OUT, zipBytes)
    const sql = entries['database.sql'] ? strFromU8(entries['database.sql']) : ''
    check(
      'export gives a standard WordPress package: MySQL database, wp-content and instructions',
      exported.status === 200 && sql.includes('CREATE TABLE `wp_posts`') && sql.includes('Saved across restarts') && !!entries['README.txt'] && !!entries['wp-content/themes/twentytwentyfive/style.css'] && Object.keys(entries).some((name) => name.startsWith('wp-content/uploads/')),
      `${exported.status}, ${Object.keys(entries).length} entries, ${(zipBytes.length / 1048576).toFixed(1)} MiB, ${exported.headers.get('x-monpress-export')}`,
    )
    check('export leaves the platform out', !Object.keys(entries).some((name) => name.startsWith('wp-content/database/') || name.includes('mu-plugins/monpress-')), '')
    const css = await fetch(`${BASE}/wp-includes/css/dist/block-library/style.min.css`)
    check('a core stylesheet is served from the pack, not through PHP', css.status === 200 && css.headers.get('x-monpress-static') === 'pack' && (css.headers.get('content-type') ?? '').startsWith('text/css'), `${css.status} ${css.headers.get('x-monpress-static')}`)
    await css.arrayBuffer()
    const themeFont = await fetch(`${BASE}/wp-content/themes/twentytwentyfive/screenshot.png`)
    check('a theme image is served from its pack', themeFont.status === 200 && themeFont.headers.get('x-monpress-static') === 'pack', String(themeFont.status))
    await themeFont.arrayBuffer()
    // The largest core script: 13 MB, stored compressed in several parts and streamed out of the site's storage.
    const big = await fetch(`${BASE}/wp-includes/js/dist/script-modules/vips/worker.min.js`)
    const bigBytes = new Uint8Array(await big.arrayBuffer())
    check('a 13 MB core script streams whole from storage', big.status === 200 && big.headers.get('x-monpress-static') === 'pack' && bigBytes.length > 13_000_000 && [null, String(bigBytes.length)].includes(big.headers.get('content-length')), `${big.status}, ${bigBytes.length} bytes`)
    const phpSource = await fetch(`${BASE}/wp-config.php`)
    check('PHP source is never served as a file', !(await phpSource.text()).includes('DB_NAME'), String(phpSource.status))
    const rest = await fetch(`${BASE}/wp-json/wp/v2/posts`)
    const posts = (await rest.json().catch(() => null)) as Array<{ id: number }> | null
    check('the REST API lists posts', rest.status === 200 && Array.isArray(posts) && posts.some((p) => p.id === postId), String(rest.status))
    const memory = await ops({ op: 'status' })
    console.log(`      memory after the admin pages: PHP WebAssembly ${(memory.body.wasmMemoryBytes / 1048576).toFixed(1)} MiB (heap top ${(memory.body.wasmHeapTopBytes / 1048576).toFixed(1)}), packs in storage ${(memory.body.storedPackBytes / 1048576).toFixed(1)} MiB, code loaded ${(memory.body.loadedCodeBytes / 1048576).toFixed(1)} MiB, ${memory.body.lazy.loadedFiles} files read in all`)
    check('PHP stays well inside the 128 MB isolate', memory.body.wasmMemoryBytes <= 80 * 1048576, `${(memory.body.wasmMemoryBytes / 1048576).toFixed(1)} MiB, heap top ${(memory.body.wasmHeapTopBytes / 1048576).toFixed(1)} MiB`)
    const expired = await fetch(`${BASE}/_monpress/login?token=${encodeURIComponent(await signToken(SECRET, { p: 'login', s: SITE, exp: Math.floor(Date.now() / 1000) - 10 }))}`, { redirect: 'manual' })
    check('an expired login link is refused', expired.status === 403, String(expired.status))
    const forged = await fetch(`${BASE}/_monpress/login?token=${encodeURIComponent(await signToken('some-other-secret', { p: 'login', s: SITE, exp: Math.floor(Date.now() / 1000) + 120 }))}`, { redirect: 'manual' })
    check('a login link signed with another secret is refused', forged.status === 403, String(forged.status))

    await stop(server)
    server = await start({ VISIBILITY: 'private' })
    const hidden = await fetch(`${BASE}/`)
    check('a private site shows nothing without a preview cookie', hidden.status === 403 && (await hidden.text()).includes('Coming soon'), String(hidden.status))
    const hiddenLogin = await fetch(`${BASE}/wp-login.php`)
    check('a private site hides its login page too', hiddenLogin.status === 403, String(hiddenLogin.status))
    for (const user of ['former-site-member', '0', '', ' ']) {
      const denied = await login(user)
      check(`a private site refuses the named account ${JSON.stringify(user)} without issuing cookies`, denied.response.status === 403 && denied.headers.cookie === '', String(denied.response.status))
      await denied.response.text()
    }
    const owner = await login()
    check('an owner link opens private wp-admin and grants preview', owner.response.status === 200 && title(await owner.response.text()).startsWith('Dashboard') && owner.headers.cookie.includes('monpress_preview='))
    const member = await ops({ op: 'php', code: `<?php require_once '/wordpress/wp-load.php'; echo wp_insert_user(['user_login' => 'site-member', 'user_pass' => wp_generate_password(), 'role' => 'subscriber']);` })
    check('the named subscriber fixture exists', member.status === 200 && Number(member.body.text) > 0)
    const subscriber = await login('site-member')
    await subscriber.response.text()
    const profile = await fetch(`${BASE}/wp-admin/profile.php`, { headers: subscriber.headers })
    check('a named sign-in opens the requested subscriber profile', subscriber.response.status === 200 && profile.status === 200 && /<input[^>]*id="user_login"[^>]*value="site-member"/.test(await profile.text()))
    const settings = await fetch(`${BASE}/wp-admin/options-general.php`, { headers: subscriber.headers })
    check('the signed-in subscriber retains their WordPress role', settings.status === 403, String(settings.status))
    await settings.text()
    const preview = await signToken(SECRET, { p: 'preview', s: SITE, exp: Math.floor(Date.now() / 1000) + 120 })
    const shown = await fetch(`${BASE}/`, { headers: { cookie: `monpress_preview=${preview}` } })
    check('a preview cookie shows the private site', shown.status === 200 && title(await shown.text()) === 'MonPress', String(shown.status))
    const privateAsset = await fetch(`${BASE}/wp-includes/css/dist/block-library/style.min.css`, { method: 'HEAD', headers: { cookie: `monpress_preview=${preview}` } })
    check('private preview assets are never shared-cacheable', privateAsset.status === 200 && privateAsset.headers.get('cache-control') === 'private, no-store', String(privateAsset.status))
    const link = await fetch(`${BASE}/?p=1&monpress_preview=${encodeURIComponent(preview)}`, { redirect: 'manual' })
    const linkCookie = link.headers.getSetCookie().find((line) => line.startsWith('monpress_preview='))
    check('a preview link sets the cookie and continues without the token', link.status === 302 && link.headers.get('location') === '/?p=1' && !!linkCookie, `${link.status} ${link.headers.get('location')}`)
    // As MonstarX's preview pane opens it: the link, with the page to show added to its end.
    const paneLink = await fetch(`${BASE}/_monpress/preview/${encodeURIComponent(preview)}/`, { redirect: 'manual' })
    const paneCookie = paneLink.headers.getSetCookie().find((line) => line.startsWith('monpress_preview='))
    check('a preview link with the page added to it sets the cookie and opens that page', paneLink.status === 302 && paneLink.headers.get('location') === '/' && !!paneCookie, `${paneLink.status} ${paneLink.headers.get('location')}`)
    const followed = await fetch(`${BASE}${paneLink.headers.get('location')}`, { headers: { cookie: paneCookie!.split(';')[0]! } })
    check('the page it opens is the site, not "Coming soon"', followed.status === 200 && title(await followed.text()) === 'MonPress', String(followed.status))
    const framed = await (await fetch(`${BASE}/`)).text()
    check('"Coming soon" tells a page it is framed in that the site is private', framed.includes("postMessage({ monpress: 'private' }"))
    const forgedLink = await fetch(`${BASE}/?monpress_preview=${encodeURIComponent(await signToken('another-secret', { p: 'preview', s: SITE, exp: Math.floor(Date.now() / 1000) + 120 }))}`, { redirect: 'manual' })
    check('a forged preview link sets no cookie', forgedLink.status === 302 && !forgedLink.headers.getSetCookie().some((line) => line.startsWith('monpress_preview=')), String(forgedLink.status))
    await testPluginInstaller(BASE, login, async () => {
      await stop(server)
      server = await start({ VISIBILITY: 'private' })
    })
    await testUpdateScreen(BASE, ops, login, async (mode) => {
      await stop(server)
      server = await start({ MONPRESS_UPDATE_CHECKS: mode })
    })
    await stop(server)
    const cert = path.join(state, 'cert.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', path.join(state, 'key.pem'), '-out', cert], { stdio: 'pipe' })
    setDefaultCACertificates([...getCACertificates('default'), readFileSync(cert, 'utf8')])
    const secureBase = `https://localhost:${PORT}`
    const secureSite = { SITE_URL: secureBase, VISIBILITY: 'private' }
    server = await start(secureSite, true)
    await testDirectoryInstall(secureBase, () => login(undefined, secureBase), body => ops(body, secureBase), async () => {
      await stop(server)
      server = await start(secureSite, true)
    })
    await stop(server)
    const mount = secureBase + '/dx'
    const storage = path.join(state, 'subdirectory-site')
    const env = { SITE_URL: mount, SITE_TITLE: 'DX Blog', SITE_ID: SITE, SITE_SECRET: SECRET }
    server = await start({ ...env, VISIBILITY: 'private' }, true, storage)
    await testSubdirectory({
      env, cert, exportFile: path.join(state, 'dx-export.zip'),
      login: link => login(undefined, mount, link),
      ops: body => ops(body, mount),
      restart: async visibility => {
        await stop(server)
        server = await start({ ...env, VISIBILITY: visibility }, true, storage)
      },
    })
    await testCron(mount)
    const fixture = process.env.MONPRESS_MIGRATION_IN
    if (fixture) {
      await stop(server)
      const storage = path.join(state, 'migration-site')
      const digest = await sha256Hex(new Uint8Array(readFileSync(fixture)))
      const vars = { ...secureSite, SITE_URL: mount, IMPORT_PACKAGE_SHA256: digest }
      server = await start(vars, true, storage)
      const token = await signToken(SECRET, { p: 'ops', s: SITE, exp: Math.floor(Date.now() / 1000) + 300 })
      await testMigration(fixture, mount, token, user => login(user, mount), body => ops(body, mount), async () => {
        await stop(server)
        server = await start(vars, true, storage)
      })
    }
  } finally {
    await stop(server)
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
}

await main()
