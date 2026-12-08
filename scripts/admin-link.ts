import { randomUUID } from 'node:crypto'
import { signToken } from '../src/tokens.ts'

const secret = process.env.SITE_SECRET
if (!secret) throw new Error('Load the SITE_SECRET for this site first.')
const site = process.env.SITE_ID || 'monpress'
const origin = new URL(process.env.SITE_URL || 'http://127.0.0.1:8787')
const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
if (origin.protocol !== 'https:' && !(loopback && origin.protocol === 'http:')) {
  throw new Error('Use HTTPS or a local loopback address.')
}
const url = new URL('/_monpress/login', origin.origin)
url.searchParams.set('token', await signToken(secret, {
  p: 'login', s: site, exp: Math.floor(Date.now() / 1000) + 120,
  r: '/wp-admin/', n: randomUUID(),
}))
console.log(url.href)
