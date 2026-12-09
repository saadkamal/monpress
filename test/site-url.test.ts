import { describe, expect, it } from 'vitest'
import { previewLink } from '../src/cookies.ts'
import { siteBaseUrl, sitePathname } from '../src/site-url.ts'

describe('mounted site addresses', () => {
  const base = siteBaseUrl('https://blog.example/team/dx')
  it('routes only the exact mount and its descendants', () => {
    expect(base.pathname).toBe('/team/dx/')
    expect(sitePathname('/team/dx', base)).toBe('/')
    expect(sitePathname('/team/dx/', base)).toBe('/')
    expect(sitePathname('/team/dx/wp-admin/', base)).toBe('/wp-admin/')
    expect(sitePathname('/team/dxtra/', base)).toBeNull()
    expect(sitePathname('/team/dx//blog', base)).toBeNull()
    expect(sitePathname('/wp-admin/', base)).toBeNull()
  })
  it.each(['ftp://example.test/dx', 'https://user:pass@example.test/dx', 'https://example.test/dx?x=1',
    'https://example.test/dx#part', 'https://example.test/dx;extra', 'https://example.test/team%2Fdx',
    'https:example.test/dx', 'https://example.test/team/../', 'https://example.test/編集', 'https://example.test/team%20blog'])(
    'rejects unsuitable installation URL %s', value => expect(() => siteBaseUrl(value)).toThrow(),
  )
  it('keeps path and legacy query preview links inside the configured mount', () => {
    const redirect = (path: string) => previewLink(new URL(path, base), base)?.location
    expect(redirect('_monpress/preview/token/news/?page=2')).toBe('/team/dx/news/?page=2')
    expect(redirect('article/?monpress_preview=token&lang=ja')).toBe('/team/dx/article/?lang=ja')
    expect(redirect('?monpress_preview=token/../sibling')).toBe('/team/dx/')
    expect(redirect('/team/elsewhere/?monpress_preview=token')).toBeUndefined()
  })
})
