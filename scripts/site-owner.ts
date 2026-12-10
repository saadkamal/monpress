import { randomUUID } from 'node:crypto'
import { signToken } from '../src/tokens.ts'
import { siteBaseUrl } from '../src/site-url.ts'

export async function ownerRequest(purpose: 'login' | 'ops') {
  const secret = process.env.SITE_SECRET
  if (!secret) throw new Error('Load the SITE_SECRET for this site first.')
  const site = process.env.SITE_ID || 'monpress'
  const base = siteBaseUrl(process.env.SITE_URL || 'http://127.0.0.1:8787')
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)
  if (base.protocol !== 'https:' && !(loopback && base.protocol === 'http:')) {
    throw new Error('Use HTTPS or a local loopback address.')
  }
  const token = await signToken(secret, {
    p: purpose, s: site, exp: Math.floor(Date.now() / 1000) + 120, n: randomUUID(),
    ...(purpose === 'login' ? { r: new URL('wp-admin/', base).pathname } : {}),
  })
  return { url: new URL('_monpress/' + purpose, base), token, base }
}
