/** Cookie and preview-link helpers shared by the front Worker and the site. */

import { sitePathname } from './site-url.ts'

export function cookieValue(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(/;\s*/)) {
    const at = part.indexOf('=')
    if (at > 0 && part.slice(0, at) === name) return part.slice(at + 1)
  }
  return null
}

/**
 * WordPress sets its cookies without a SameSite attribute, which browsers treat as Lax: inside a frame on another site
 * (the site's control panel) they would never be sent. Over HTTPS they become SameSite=None, Secure and Partitioned:
 * in its own tab the site behaves exactly as before, and in a frame it gets cookies of its own for that frame only.
 */
export function frameSafeCookie(line: string): string {
  let out = line
  if (!/;\s*secure\b/i.test(out)) out += '; Secure'
  if (!/;\s*samesite=/i.test(out)) out += '; SameSite=None'
  if (/;\s*samesite=none/i.test(out) && !/;\s*partitioned\b/i.test(out)) out += '; Partitioned'
  return out
}

/** The cookie that lets the owner see a site that is not public yet. */
export function previewCookie(token: string, secure: boolean, maxAgeSeconds = 7 * 86400, path = '/'): string {
  return `monpress_preview=${token}; Path=${path}; HttpOnly; Max-Age=${maxAgeSeconds}; ${secure ? 'Secure; SameSite=None; Partitioned' : 'SameSite=Lax'}`
}

/** Where a preview link starts: `/_monpress/preview/<token>`, followed by the page to open. */
export const PREVIEW_LINK_PREFIX = '/_monpress/preview/'

/**
 * The token a preview link carries and the page it continues to, or null when the address is not a preview link.
 *
 *   /_monpress/preview/<token>/about/?x=1  ->  token, /about/?x=1
 *   /_monpress/preview/<token>             ->  token, /
 *   /about/?monpress_preview=<token>&x=1   ->  token, /about/?x=1   (the older form)
 *
 * In the older form a page added after the token (`?monpress_preview=<token>/about/`) is taken as that page: a token
 * never contains a slash (base64url and a dot).
 */
export function previewLink(url: URL, base = new URL(url.origin)): { token: string; location: string } | null {
  const pathname = sitePathname(url.pathname, base)
  if (pathname === null) return null
  if (pathname.startsWith(PREVIEW_LINK_PREFIX)) {
    const rest = pathname.slice(PREVIEW_LINK_PREFIX.length)
    const slash = rest.indexOf('/')
    let token = slash < 0 ? rest : rest.slice(0, slash)
    try {
      token = decodeURIComponent(token)
    } catch {
      // Not a token, so it sets no cookie; the visitor still lands on the page.
    }
    return { token, location: previewPath(slash < 0 ? '/' : rest.slice(slash), base) + url.search }
  }
  const offered = url.searchParams.get('monpress_preview')
  if (offered === null) return null
  const slash = offered.indexOf('/')
  const token = slash < 0 ? offered : offered.slice(0, slash)
  const rest = new URL(url.href)
  rest.searchParams.delete('monpress_preview')
  const page = slash < 0 ? pathname : offered.slice(slash)
  return { token, location: previewPath(page, base) + rest.search }
}

/** Normalize the appended page as a pathname; a preview must always land inside this installation. */
function previewPath(page: string, base: URL): string {
  const target = new URL(base.href)
  target.pathname = base.pathname + page.replace(/^[/\\]+/, '')
  return sitePathname(target.pathname, base) === null ? base.pathname : target.pathname
}
