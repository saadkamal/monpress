import { describe, expect, it } from 'vitest'
import { outboundBody } from '../src/outbound-body.ts'

describe('outbound WordPress HTTP response size', () => {
  it('cancels the upstream stream as soon as the requested byte count is read', async () => {
    let pulls = 0
    let cancelled = false
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        controller.enqueue(new Uint8Array([1, 2, 3]))
      },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 })
    expect(await outboundBody(new Response(upstream), 5)).toEqual(new Uint8Array([1, 2, 3, 1, 2]))
    expect(pulls).toBe(2)
    expect(cancelled).toBe(true)
  })

  it('returns the complete shorter response, handles empty bodies, and preserves unlimited reads', async () => {
    const data = new Uint8Array([8, 3, 37])
    expect(await outboundBody(new Response(data), 10)).toEqual(data)
    expect(await outboundBody(new Response(null), 10)).toEqual(new Uint8Array())
    expect(await outboundBody(new Response(data))).toEqual(data)
  })
})
