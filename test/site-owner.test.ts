import { afterEach, describe, expect, it, vi } from 'vitest'
import { ownerRequest } from '../scripts/site-owner.ts'
import { verifyToken } from '../src/tokens.ts'

describe('site owner commands', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each([
    ['https://example.test', 'https://example.test/_monpress/login', '/wp-admin/'],
    ['https://example.test/dx', 'https://example.test/dx/_monpress/login', '/dx/wp-admin/'],
    ['https://example.test:8443/team/blog/', 'https://example.test:8443/team/blog/_monpress/login', '/team/blog/wp-admin/'],
  ])('creates a signed login link for %s', async (siteUrl, endpoint, adminPath) => {
    vi.stubEnv('SITE_SECRET', 'owner-command-test')
    vi.stubEnv('SITE_ID', 'test-site')
    vi.stubEnv('SITE_URL', siteUrl)
    const { url, token } = await ownerRequest('login')
    expect(url.href).toBe(endpoint)
    const claims = await verifyToken('owner-command-test', token, 'login', 'test-site')
    expect(claims?.r).toBe(adminPath)
  })

  it('exports through the mounted ops endpoint on local HTTP', async () => {
    vi.stubEnv('SITE_SECRET', 'owner-command-test')
    vi.stubEnv('SITE_ID', 'test-site')
    vi.stubEnv('SITE_URL', 'http://127.0.0.1:8787/dx/')
    const { url, token } = await ownerRequest('ops')
    expect(url.href).toBe('http://127.0.0.1:8787/dx/_monpress/ops')
    const claims = await verifyToken('owner-command-test', token, 'ops', 'test-site')
    expect(claims).not.toBeNull()
    expect(claims).not.toHaveProperty('r')
  })

  it('defaults to the local root installation when SITE_URL is omitted', async () => {
    vi.stubEnv('SITE_SECRET', 'owner-command-test')
    vi.stubEnv('SITE_URL', undefined)
    const { url } = await ownerRequest('ops')
    expect(url.href).toBe('http://127.0.0.1:8787/_monpress/ops')
  })

  it.each([
    'http://example.test/dx',
    'https://guest@example.test/dx',
    'https://example.test/dx?preview=1',
    'https://example.test/dx#page',
  ])('rejects an unsuitable owner endpoint %s', async siteUrl => {
    vi.stubEnv('SITE_SECRET', 'owner-command-test')
    vi.stubEnv('SITE_URL', siteUrl)
    await expect(ownerRequest('ops')).rejects.toThrow()
  })
})
