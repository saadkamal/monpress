/**
 * Cloudflare's clock, for local runs. In production a Worker's clock stands still while its code runs and moves only
 * when the isolate waits on I/O (a timer, a fetch, an incoming request); local workerd's clock moves all the time.
 * Code that waits for the time to change works locally and spins forever on Cloudflare: PHP's uniqid() did exactly that
 * on the first UAT site (see withMovingClock in php-runtime.ts). The live test runs with MONPRESS_CLOUDFLARE_CLOCK=1, so
 * the site is checked under the clock it really gets. Never set in production, where the clock already behaves so.
 */
let installed = false
let tick: () => void = () => undefined

export function cloudflareClock(enabled: string | undefined): void {
  if (installed || enabled !== '1') {
    tick()
    return
  }
  installed = true
  const realDateNow = Date.now.bind(Date)
  const realPerformanceNow = performance.now.bind(performance)
  let date = realDateNow()
  let monotonic = realPerformanceNow()
  tick = () => {
    date = realDateNow()
    monotonic = realPerformanceNow()
  }
  Date.now = () => date
  performance.now = () => monotonic
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    realSetTimeout(() => {
      tick()
      callback(...args)
    }, ms)) as typeof setTimeout
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    const response = await realFetch(...args)
    tick()
    return response
  }) as typeof fetch
}
