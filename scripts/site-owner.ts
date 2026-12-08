import { randomUUID } from 'node:crypto'
import { signToken } from '../src/tokens.ts'

export async function ownerRequest(purpose: 'login' | 'ops') {
  const secret = process.env.SITE_SECRET
  if (!secret) throw new Error('Load the SITE_SECRET for this site first.')
  const site = process.env.SITE_ID || 'monpress'
  const origin = new URL(process.env.SITE_URL || 'http://127.0.0.1:8787')
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
  if (origin.protocol !== 'https:' && !(loopback && origin.protocol === 'http:')) {
    throw new Error('Use HTTPS or a local loopback address.')
  }
  const token = await signToken(secret, {
    p: purpose, s: site, exp: Math.floor(Date.now() / 1000) + 120, n: randomUUID(),
    ...(purpose === 'login' ? { r: '/wp-admin/' } : {}),
  })
  return { url: new URL('/_monpress/' + purpose, origin.origin), token }
}
