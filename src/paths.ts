/** Path and address rules. No runtime imports, so they can be unit-tested. */

/** A path for project code: themes/<slug>/… or plugins/<slug>/…, relative to wp-content, with no tricks. */
export function projectCodePath(path: string): string | null {
  const clean = path.replace(/^\/+/, '')
  if (!/^(themes|plugins)\/[a-z0-9][a-z0-9._-]*\/[^\0]+$/i.test(clean)) return null
  if (clean.split('/').some((part) => part === '' || part === '.' || part === '..')) return null
  return clean
}

/** WordPress needs a valid address; a host without a dot (localhost) gets the reserved example domain. */
export function defaultAdminEmail(siteUrl: string): string {
  const host = new URL(siteUrl).hostname
  return host.includes('.') ? `wordpress@${host}` : 'wordpress@example.com'
}
