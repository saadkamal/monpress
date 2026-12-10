import { afterEach, describe, expect, it, vi } from 'vitest'
import { cachedStatic } from '../src/static-cache.ts'

const request = new Request('https://example.test/dx/wp-content/uploads/pixel.png')
const bytes = Uint8Array.of(0, 10, 128, 255)
const upload = () => new Response(bytes, { headers: { 'x-monpress-static': 'upload', 'content-type': 'image/png' } })

function edge() {
  const match = vi.fn<(request: Request) => Promise<Response | undefined>>().mockResolvedValue(undefined)
  const put = vi.fn<(request: Request, response: Response) => Promise<void>>().mockResolvedValue(undefined)
  const open = vi.fn<(name: string) => Promise<{ match: typeof match; put: typeof put }>>().mockResolvedValue({ match, put })
  vi.stubGlobal('caches', { open, get default() { throw new Error('Default cache unavailable in dispatch') } })
  const pending: Promise<unknown>[] = []
  const ctx = { waitUntil(work: Promise<unknown>) { pending.push(work) } }
  return { open, match, put, ctx, pending }
}

afterEach(() => vi.unstubAllGlobals())

describe('public static asset cache', () => {
  it('uses a separate named cache per site and serves a hit without reaching the origin', async () => {
    const { open, match, put, ctx } = edge()
    const load = vi.fn(async () => upload())
    match.mockImplementation(async () => upload())
    for (const site of ['alpha', 'alpha', 'bravo']) {
      const result = await cachedStatic(request, site, ctx, load)
      expect(new Uint8Array(await result.arrayBuffer())).toEqual(bytes)
    }
    const names = open.mock.calls.map(([name]) => name)
    expect(names).toHaveLength(3)
    expect(names[0]).toBeTruthy()
    expect(names[1]).toBe(names[0])
    expect(names[2]).not.toBe(names[0])
    expect(load).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
  })

  it.each(['open', 'match'] as const)('serves the original bytes when cache %s fails', async stage => {
    const cache = edge()
    cache[stage].mockRejectedValue(new Error('Cache unavailable'))
    const load = vi.fn(async () => upload())
    const response = await cachedStatic(request, 'alpha', cache.ctx, load)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    expect(load).toHaveBeenCalledOnce()
  })

  it('writes a clone on a miss and keeps the response readable even when the write fails', async () => {
    const { put, ctx, pending } = edge()
    const load = vi.fn(async () => upload())
    let cacheBytes: Uint8Array | undefined
    put.mockImplementation(async (_key, response) => {
      cacheBytes = new Uint8Array(await response.arrayBuffer())
      throw new Error('Cache write unavailable')
    })
    const result = await cachedStatic(request, 'alpha', ctx, load)
    await Promise.all(pending)
    expect(cacheBytes).toEqual(bytes)
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(bytes)
    expect(load).toHaveBeenCalledOnce()
    expect(put).toHaveBeenCalledOnce()
  })

  it.each([
    { status: 200, headers: undefined },
    { status: 404, headers: { 'x-monpress-static': 'upload' } },
  ])('leaves unmarked and unsuccessful responses out of the cache ($status)', async ({ status, headers }) => {
    const { put, ctx, pending } = edge()
    const origin = new Response('origin', { status, headers })
    const load = vi.fn(async () => origin)
    const result = await cachedStatic(request, 'alpha', ctx, load)
    expect(result.status).toBe(status)
    expect(await result.text()).toBe('origin')
    await Promise.all(pending)
    expect(put).not.toHaveBeenCalled()
    expect(load).toHaveBeenCalledOnce()
  })

  it('propagates the origin error without retrying the origin', async () => {
    const { ctx } = edge()
    const error = new Error('Site unavailable')
    const load = vi.fn(async () => { throw error })
    await expect(cachedStatic(request, 'alpha', ctx, load)).rejects.toBe(error)
    expect(load).toHaveBeenCalledOnce()
  })
})
