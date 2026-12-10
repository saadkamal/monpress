// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright © 2026 the MonPress contributors, including project creator Saad Kamal.
/**
 * MonPress: stock WordPress on Cloudflare. One Worker script per site; this is its front door.
 *
 * It keeps a site that is not public yet private (only people with a preview cookie from a signed sign-in link see it),
 * gives every cookie the attributes a site shown inside another page needs, and hands everything else to the site's
 * Durable Object, where WordPress runs.
 *
 * A control panel shows a private site through a preview link, and adds the page to open to its end:
 * `/_monpress/preview/<signed preview token>` + `/about/`. (The older `?monpress_preview=<token>` form still works, but
 * a page added to it lands inside the token: MonstarX's preview pane did exactly that, and every WordPress preview on
 * UAT showed "Coming soon" — 20 November 2026.)
 */
import { rejectUnauthorizedOps, verifyToken } from './tokens.ts'
import { cookieValue, frameSafeCookie, previewCookie, previewLink } from './cookies.ts'
import { siteBaseUrl, sitePathname } from './site-url.ts'
import { isMigrationUpload, rejectMigrationUpload } from './migration-package.ts'
import { staticType } from './static-files.ts'
import type { Env } from './site.ts'
import { cloudflareClock } from './cloudflare-clock.ts'

export { Site } from './site.ts'

/**
 * What a visitor without a preview cookie sees. Inside a frame it also tells the page around it, so a control panel
 * can say what is happening instead of leaving "Coming soon" on screen (the message carries nothing secret).
 */
function privatePage(): Response {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Coming soon</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#f6f6f7;color:#17171a}main{max-width:26rem;padding:2rem;text-align:center}h1{font-size:1.4rem;margin:0 0 .5rem}p{margin:0;color:#5c5c66}@media(prefers-color-scheme:dark){body{background:#111113;color:#ececef}p{color:#a0a0aa}}</style>
<main><h1>Coming soon</h1><p>This site isn't public yet.</p></main>
<script>if (window.parent !== window) window.parent.postMessage({ monpress: 'private' }, '*')</script>`
  return new Response(html, { status: 403, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } })
}

function withFrameSafeCookies(response: Response, secure: boolean): Response {
  if (!secure) return response
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  if (!cookies.length) return response
  const headers = new Headers(response.headers)
  headers.delete('set-cookie')
  for (const line of cookies) headers.append('set-cookie', frameSafeCookie(line))
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/** A public site's stylesheets, scripts, images and fonts are kept at Cloudflare's edge, so most never reach the site. */
async function cachedStatic(request: Request, ctx: ExecutionContext, load: () => Promise<Response>): Promise<Response> {
  const cache = (caches as unknown as { default: Cache }).default
  const hit = await cache.match(request)
  if (hit) return hit
  const response = await load()
  if (response.ok && response.headers.has('x-monpress-static')) ctx.waitUntil(cache.put(request, response.clone()))
  return response
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    cloudflareClock(env.MONPRESS_CLOUDFLARE_CLOCK)
    const url = new URL(request.url)
    const base = siteBaseUrl(env.SITE_URL || url.origin)
    const path = sitePathname(url.pathname, base)
    if (path === null) return new Response('Not found', { status: 404 })
    if (url.pathname === base.pathname.slice(0, -1)) {
      return new Response(null, { status: 308, headers: { location: base.href + url.search, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } })
    }
    // The exporter contains only public plugin source. It can be downloaded before installing the destination.
    if (path === '/_monpress/migration-plugin.zip' && ['GET', 'HEAD'].includes(request.method)) {
      const object = env.CATALOG
        ? await env.CATALOG.get('migrate-to-monpress.zip')
        : await env.ASSETS?.fetch(new Request('https://catalog.monpress/migrate-to-monpress.zip'))
      if (!object || (object instanceof Response && !object.ok)) return new Response('Build or update the MonPress code catalog to download the plugin.', { status: 404 })
      return new Response(request.method === 'HEAD' ? null : object.body, { headers: {
        'content-type': 'application/zip', 'content-disposition': 'attachment; filename="migrate-to-monpress.zip"', 'x-content-type-options': 'nosniff',
      } })
    }
    if (path === '/_monpress/ops') {
      // Reject at ingress before starting a streaming upload to the Durable Object.
      const rejection = await rejectUnauthorizedOps(request, env.SITE_SECRET, env.SITE_ID)
      if (rejection) return rejection
      if (isMigrationUpload(request)) {
        const invalid = rejectMigrationUpload(request, base.href, env.VISIBILITY)
        if (invalid) return invalid
      }
    }
    const site = env.SITE.get(env.SITE.idFromName('site'))
    // Sign-in links and control-plane calls carry their own signed tokens.
    if (path === '/_monpress/login' || path === '/_monpress/ops') return withFrameSafeCookies(await site.fetch(request), base.protocol === 'https:')
    // A preview link: set the preview cookie and continue to the page it names, without the token, so a private site
    // can be shown in its control panel's frame and moved around in as usual.
    const link = previewLink(url, base)
    if (link) {
      const claims = await verifyToken(env.SITE_SECRET, link.token, 'preview', env.SITE_ID)
      const headers = new Headers({ location: link.location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
      if (claims) headers.append('set-cookie', previewCookie(link.token, base.protocol === 'https:', Math.max(60, claims.exp - Math.floor(Date.now() / 1000)), base.pathname))
      return new Response(null, { status: 302, headers })
    }
    if (path.startsWith('/_monpress/')) return new Response('Not found', { status: 404 })
    if (env.VISIBILITY !== 'public') {
      const preview = cookieValue(request, 'monpress_preview')
      if (!preview || !(await verifyToken(env.SITE_SECRET, preview, 'preview', env.SITE_ID))) return privatePage()
      const response = withFrameSafeCookies(await site.fetch(request), base.protocol === 'https:')
      const headers = new Headers(response.headers)
      headers.set('cache-control', 'private, no-store')
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
    }
    if (request.method === 'GET' && !request.headers.has('cookie') && staticType(path)) {
      return cachedStatic(request, ctx, () => site.fetch(request))
    }
    return withFrameSafeCookies(await site.fetch(request), base.protocol === 'https:')
  },
} satisfies ExportedHandler<Env>
