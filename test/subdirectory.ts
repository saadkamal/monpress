import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { strFromU8, unzipSync } from 'fflate'
import { signToken } from '../src/tokens.ts'
import { testDirectoryInstall } from './admin-plugins.ts'

type MountedSite = {
  env: { SITE_URL: string; SITE_ID: string; SITE_SECRET: string }
  cert: string
  exportFile: string
  login: (ownerLink?: string) => Promise<{ response: Response; headers: { cookie: string }; cookiePaths: string[] }>
  ops: (body: Record<string, unknown>) => Promise<{ status: number; body: Record<string, any> }>
  restart: (visibility: 'private' | 'public') => Promise<void>
}

export async function testSubdirectory({ env, cert, exportFile, login, ops, restart }: MountedSite) {
  const base = env.SITE_URL
  const origin = new URL(base).origin
  const cli = { env: { ...process.env, ...env, NODE_EXTRA_CA_CERTS: cert }, encoding: 'utf8' as const }
  const bare = await fetch(base + '?from=newsletter', { redirect: 'manual' })
  assert.equal(bare.status, 308)
  assert.equal(new URL(bare.headers.get('location')!, origin).href, base + '/?from=newsletter')
  for (const outside of ['/', '/dxtra/', '/wp-login.php', '/_monpress/ops']) {
    const res = await fetch(origin + outside, { redirect: 'manual' })
    assert.equal(res.status, 404, outside + ' is outside this site')
    await res.body?.cancel()
  }
  assert.equal((await fetch(base + '/wp-login.php')).status, 403)
  const token = await signToken(env.SITE_SECRET, { p: 'preview', s: env.SITE_ID, exp: Math.floor(Date.now() / 1000) + 120 })
  const preview = await fetch(base + '/_monpress/preview/' + token + '/?from=preview', { redirect: 'manual' })
  assert.equal(preview.status, 302)
  assert.equal(new URL(preview.headers.get('location')!, origin).href, base + '/?from=preview')
  const previewCookie = preview.headers.getSetCookie().find(line => line.startsWith('monpress_preview='))
  assert.ok(previewCookie && /;\s*path=\/dx\/?(?:;|$)/i.test(previewCookie), 'Preview cookie is scoped to /dx')
  const privatePage = await fetch(base + '/', { headers: { cookie: previewCookie.split(';')[0]! } })
  assert.equal(privatePage.status, 200)
  assert.match(await privatePage.text(), /<title>DX Blog<\/title>/)

  const link = execFileSync(process.execPath, ['scripts/admin-link.ts'], cli).trim()
  assert.equal(new URL(link).pathname, '/dx/_monpress/login')
  const owner = await login(link)
  assert.equal(owner.response.status, 200)
  assert.match(await owner.response.text(), /<title>Dashboard/)
  assert.ok(owner.cookiePaths.length && owner.cookiePaths.every(value => value === '/dx' || value.startsWith('/dx/')), 'Login cookies are scoped to /dx')
  const nonce = await (await fetch(base + '/wp-admin/admin-ajax.php?action=rest-nonce', { headers: owner.headers })).text()
  assert.match(nonce, /^[a-z0-9]{10}$/i)
  const headers = { ...owner.headers, 'X-WP-Nonce': nonce }
  const post = await fetch(base + '/wp-json/wp/v2/posts', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Subdirectory article', slug: 'subdirectory-article', content: 'A mounted WordPress site.', status: 'publish' }),
  })
  assert.equal(post.status, 201, 'The signed-in user can publish via the mounted REST API')
  const article = await post.json() as { link: string }
  assert.equal(article.link, base + '/subdirectory-article/')
  // A complete 1×1 RGB PNG exercises WordPress's native image upload and binary delivery.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgmLIEAAHQATl+cRSGAAAAAElFTkSuQmCC', 'base64')
  const file = new FormData()
  file.append('file', new File([png], 'mounted.png', { type: 'image/png' }))
  const media = await fetch(base + '/wp-json/wp/v2/media', { method: 'POST', headers, body: file })
  assert.equal(media.status, 201)
  const upload = await media.json() as { source_url: string }
  assert.ok(upload.source_url.startsWith(base + '/wp-content/uploads/'))

  // Exercise the same HTTPS installer used at the domain root, then publish the private staging site.
  const removeDirectoryPlugin = await testDirectoryInstall(base, () => login(), ops, () => restart('public'))
  const published = await fetch(article.link, { redirect: 'error' })
  assert.equal(published.status, 200)
  const html = await published.text()
  assert.ok(html.includes('A mounted WordPress site.'))
  const canonical = html.match(/<link\s+rel=["']canonical["']\s+href=["']([^"']+)/i)?.[1]
  assert.equal(canonical, article.link)
  // A CDN can connect to the Worker at a different origin while preserving the public path.
  const upstream = new URL(article.link)
  upstream.hostname = '127.0.0.1'
  const proxied = await fetch(upstream, { redirect: 'manual' })
  assert.equal(proxied.status, 200, 'A request for a canonical article must not redirect back to itself at the CDN')
  assert.equal((await proxied.text()).match(/<link\s+rel=["']canonical["']\s+href=["']([^"']+)/i)?.[1], article.link)
  upstream.pathname = upstream.pathname.replace(/\/$/, '')
  const redirect = await fetch(upstream, { redirect: 'manual' })
  assert.equal(redirect.status, 301)
  assert.equal(new URL(redirect.headers.get('location')!, article.link).href, article.link)
  const loginPage = await fetch(base + '/wp-login.php')
  assert.equal(loginPage.status, 200)
  const loginForm = (await loginPage.text()).match(/<form[^>]*id="loginform"[^>]*action="([^"]+)"/)?.[1]
  assert.equal(loginForm, base + '/wp-login.php')
  const editor = await ops({ op: 'php', code: "<?php require '/wordpress/wp-load.php'; echo wp_insert_user(['user_login'=>'dx-editor','user_pass'=>'local-test-only','role'=>'editor']);" })
  assert.ok(Number(editor.body.text) > 0)
  const cookies = loginPage.headers.getSetCookie().map(line => line.split(';')[0]).join('; ')
  const profile = base + '/wp-admin/profile.php'
  const signedIn = await fetch(loginForm, { method: 'POST', redirect: 'manual', headers: { cookie: cookies },
    body: new URLSearchParams({ log: 'dx-editor', pwd: 'local-test-only', redirect_to: profile, testcookie: '1' }) })
  assert.equal(signedIn.status, 302)
  assert.equal(signedIn.headers.get('location'), profile)
  const editorCookies = signedIn.headers.getSetCookie().map(line => line.split(';')[0]!).join('; ')
  const editorProfile = await fetch(profile, { headers: { cookie: editorCookies }, redirect: 'error' })
  assert.equal(editorProfile.status, 200)
  assert.match(await editorProfile.text(), /<input[^>]*id="user_login"[^>]*value="dx-editor"/)
  const asset = await fetch(upload.source_url, { redirect: 'error' })
  assert.equal(asset.status, 200)
  assert.equal(asset.headers.get('content-type'), 'image/png')
  assert.equal(asset.headers.get('x-monpress-static'), 'upload')
  assert.deepEqual(Buffer.from(await asset.arrayBuffer()), png)
  const style = await fetch(base + '/wp-includes/css/dist/block-library/style.min.css')
  assert.equal(style.headers.get('x-monpress-static'), 'pack')
  await style.body?.cancel()
  // A private staging install initially asks search engines not to index it.
  const indexable = await ops({ op: 'php', code: "<?php require '/wordpress/wp-load.php'; update_option('blog_public', '1');" })
  assert.equal(indexable.body.exitCode, 0)
  const sitemap = await fetch(base + '/sitemap.xml')
  assert.ok(sitemap.url.startsWith(base + '/'), 'Sitemap redirects stay under the mount')
  assert.equal(sitemap.status, 200)
  assert.ok((await sitemap.text()).includes('<loc>' + base + '/wp-sitemap-'))

  execFileSync(process.execPath, ['scripts/export.ts', exportFile], cli)
  const archive = unzipSync(readFileSync(exportFile))
  assert.ok(strFromU8(archive['database.sql']!).includes('Subdirectory article'))
  const exportedImage = Object.keys(archive).find(p => p.startsWith('wp-content/uploads/') && p.endsWith('/mounted.png'))
  assert.ok(exportedImage)
  assert.deepEqual(Buffer.from(archive[exportedImage]!), png)
  await removeDirectoryPlugin()
  await restart('private')
  const hidden = await fetch(upload.source_url, { redirect: 'error' })
  assert.equal(hidden.status, 403, 'Unpublishing also protects previously public images')
  assert.match(hidden.headers.get('cache-control') ?? '', /no-store/)
  await hidden.body?.cancel()
  console.log('PASS  /dx/ directory plugin deactivation and deletion through wp-admin')
  console.log('PASS  /dx/ private preview, scoped owner login, publication, canonical URL, media, sitemap and CLI export')
}
