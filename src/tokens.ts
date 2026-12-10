/**
 * Signed, expiring tokens between a site and whoever controls it (MonstarX, or a self-hoster's own tooling).
 * HMAC-SHA-256 with the site's secret; the same code signs and verifies, so a control plane can import this file.
 *
 *   ops     - calls to /_monpress/ops (status, project code, running PHP in the site)
 *   login   - a link that signs the owner into wp-admin
 *   preview - the cookie that lets the owner see a site that is not public yet
 */
export type TokenPurpose = 'ops' | 'login' | 'preview'

export interface TokenClaims {
  /** purpose */
  p: TokenPurpose
  /** the site's id; a token for one site never opens another */
  s: string
  /** expiry, seconds since the epoch */
  exp: number
  /** login: WordPress user to sign in as. Only omission requests the owner (first administrator). */
  u?: string
  /** login: where to go after signing in (optional; a path or a URL on the site) */
  r?: string
  /** a random nonce, so two tokens issued in the same second differ */
  n?: string
}

const encoder = new TextEncoder()

function base64url(bytes: Uint8Array): string {
  let text = ''
  for (const byte of bytes) text += String.fromCharCode(byte)
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4)
  const raw = atob(padded)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

export async function signToken(secret: string, claims: TokenClaims): Promise<string> {
  if (!secret) throw new Error('A site secret is required to sign tokens')
  const body = base64url(encoder.encode(JSON.stringify(claims)))
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(body)))
  return `${body}.${base64url(signature)}`
}

/** The claims of a valid, unexpired token for this site and purpose, or null. */
export async function verifyToken(secret: string, token: string, purpose: TokenPurpose, site: string, now = Date.now()): Promise<TokenClaims | null> {
  if (!secret || !token) return null
  const [body, signature, extra] = token.split('.')
  if (!body || !signature || extra !== undefined) return null
  let valid = false
  try {
    valid = await crypto.subtle.verify('HMAC', await hmacKey(secret), fromBase64url(signature), encoder.encode(body))
  } catch {
    return null
  }
  if (!valid) return null
  let claims: TokenClaims
  try {
    claims = JSON.parse(new TextDecoder().decode(fromBase64url(body))) as TokenClaims
  } catch {
    return null
  }
  if (!claims || claims.p !== purpose || claims.s !== site || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now) return null
  if (purpose === 'login') {
    if ('u' in claims && (typeof claims.u !== 'string' || claims.u === '' || claims.u !== claims.u.trim())) return null
    if ('r' in claims && typeof claims.r !== 'string') return null
  }
  return claims
}

/** Check an ops request using headers alone, before forwarding or reading a site package. */
export async function rejectUnauthorizedOps(request: Request, secret: string, siteId: string): Promise<Response | null> {
  const headers = { 'cache-control': 'no-store' }
  if (request.method !== 'POST') return Response.json({ error: 'POST only' }, { status: 405, headers })
  const bearer = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
  if (await verifyToken(secret, bearer, 'ops', siteId)) return null
  return Response.json({ error: 'Not allowed' }, { status: 403, headers })
}

/** WordPress's eight keys and salts, derived from the site secret so they are unique per site and never stored. */
export async function wordpressSalts(secret: string): Promise<Record<string, string>> {
  const names = ['AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT']
  const key = await hmacKey(secret)
  const out: Record<string, string> = {}
  for (const name of names) {
    out[name] = base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`wordpress-salt:${name}`))))
  }
  return out
}
