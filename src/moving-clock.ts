/**
 * PHP's clocks on Cloudflare (used by php-runtime.ts when it instantiates PHP). Kept apart from the runtime so it can
 * be tested without the WebAssembly module.
 */
/** At least this many milliseconds between two clock readings PHP takes (2 µs: one µs survives float rounding). */
const CLOCK_STEP_MS = 0.002

/** A clock that never gives the same reading twice: the real time, or a step past the last reading if it has not moved. */
export function strictlyIncreasing(read: () => number, step = CLOCK_STEP_MS): () => number {
  let last = -Infinity
  return () => {
    const now = read()
    last = now > last ? now : last + step
    return last
  }
}

/**
 * PHP's clocks, made to move on Cloudflare. A Worker's clock stands still while code runs (it moves only when the isolate
 * waits on I/O), and PHP has code that waits for the time to change: uniqid() polls gettimeofday() until the
 * microsecond differs from its last ID's. On Cloudflare the second uniqid() of a request spun until the Durable
 * Object's 30 s CPU limit (20 November 2026, first site on UAT); WordPress calls it while it loads. Local workerd's
 * clock moves, so nothing showed there. So every reading PHP takes is a little later than the one before, and the real
 * time again as soon as the real clock moves past it.
 *
 * Emscripten's clock_time_get calls its own date and monotonic functions directly, so it is replaced as a whole.
 */
export function withMovingClock(imports: WebAssembly.Imports, memory: () => ArrayBuffer | null): WebAssembly.Imports {
  const dateNow = strictlyIncreasing(() => Date.now())
  const monotonicNow = strictlyIncreasing(() => performance.now())
  const clockTimeGet = (clockId: number, _precision: bigint, timePtr: number): number => {
    if (clockId < 0 || clockId > 3) return 28 // EINVAL
    const buffer = memory()
    if (!buffer) return 52 // ENOSYS: not before the module exists
    const now = clockId === 0 ? dateNow() : monotonicNow()
    new BigInt64Array(buffer, timePtr, 1)[0] = BigInt(Math.round(now * 1e6))
    return 0
  }
  const patched: WebAssembly.Imports = {}
  for (const [name, module] of Object.entries(imports)) {
    const copy: Record<string, WebAssembly.ImportValue> = { ...(module as Record<string, WebAssembly.ImportValue>) }
    if ('emscripten_date_now' in copy) copy.emscripten_date_now = dateNow
    if ('emscripten_get_now' in copy) copy.emscripten_get_now = monotonicNow
    if ('clock_time_get' in copy) copy.clock_time_get = clockTimeGet as unknown as WebAssembly.ImportValue
    patched[name] = copy
  }
  return patched
}

