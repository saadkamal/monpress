import { describe, expect, it, vi } from 'vitest'
import { httpTarget, resolveHttpHost } from '../src/http-target.ts'

describe('WordPress HTTP targets', () => {
  it('uses the fetch URL parser for absolute and relative locations and canonical origins', () => {
    const base = 'https://SITE.example:443/path/page'
    expect(httpTarget('../feed', base)).toEqual({ url: 'https://site.example/feed', origin: 'https://site.example' })
    expect(httpTarget('//other.example/feed', base)?.origin).toBe('https://other.example')
    expect(httpTarget('https://site.example:8080/')?.origin).toBe('https://site.example:8080')
    for (const input of ['ftp://test.example/', 'https://user@test.example/', '/relative', 'https:/test.example/', 'https://test.example/\\fixture']) {
      expect(httpTarget(input)).toBeNull()
    }
  })

  it('asks the fixed resolver for both address families without forwarding request headers or redirects', async () => {
    const request = vi.fn<typeof fetch>(async (url, options) => {
      expect(options?.redirect).toBe('manual')
      expect(options?.headers).toEqual({ accept: 'application/dns-json' })
      const target = new URL(String(url))
      expect(target.origin + target.pathname).toBe('https://cloudflare-dns.com/dns-query')
      expect(target.searchParams.get('name')).toBe('fixture.test')
      const type = Number(target.searchParams.get('type'))
      return Response.json({ Status: 0, Answer: [{ type: 5, data: 'canonical.test' }, { type, data: type === 1 ? '1.1.1.1' : '2606:4700:4700::1111' }] })
    })
    expect(await resolveHttpHost('fixture.test', request)).toEqual(['1.1.1.1', '2606:4700:4700::1111'])
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('fails closed when a family cannot be checked and permits empty answers for an unused family', async () => {
    const dns = (answer: () => Response): typeof fetch => async (url) =>
      new URL(String(url)).searchParams.get('type') === '1' ? Response.json({ Status: 0, Answer: [{ type: 1, data: '1.1.1.1' }] }) : answer()
    expect(await resolveHttpHost('fixture.test', dns(() => Response.json({ Status: 0 })))).toEqual(['1.1.1.1'])
    expect(await resolveHttpHost('fixture.test', dns(() => Response.json({ Status: 2 })))).toEqual([])
    expect(await resolveHttpHost('fixture.test', dns(() => new Response(null, { status: 503 })))).toEqual([])
  })
})
