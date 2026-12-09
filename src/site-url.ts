/** Public WordPress URL. A trailing slash makes relative links resolve inside the installation. */
export function siteBaseUrl(value: string): URL {
  const url = new URL(value)
  // Playground decodes incoming paths before matching its mount. An encoded directory would not match.
  if (!/^https?:\/\/[^/]/i.test(value) || url.username || url.password || /[?#\\\s%]/.test(value) ||
      /\/\.{1,2}(?:\/|$)/.test(value) || /[;%]|\/\//.test(url.pathname)) {
    throw new Error('SITE_URL requires an absolute HTTP(S) URL with plain directory names and no credentials, query or fragment.')
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url
}

/** Map a public pathname to its WordPress path. Sibling paths belong to the upstream site. */
export function sitePathname(pathname: string, base: URL): string | null {
  const prefix = base.pathname.slice(0, -1)
  if (pathname === prefix) return '/'
  if (!pathname.startsWith(base.pathname)) return null
  const path = pathname.slice(prefix.length)
  return path.startsWith('//') ? null : path
}
