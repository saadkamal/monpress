/**
 * PHP 8.3, as WordPress Playground builds it (official PHP source compiled to WebAssembly, unmodified), started inside
 * a Worker.
 *
 * Two adjustments, both from the outside:
 *   - The loader decides where it runs from globals; workerd has neither `window` nor `WorkerGlobalScope`, so it would
 *     take itself for Node.js. We call its `init` with 'WEB', the environment whose code paths fit a Worker.
 *   - The WebAssembly module is compiled when the Worker is uploaded (Workers do not compile code at runtime), so it is
 *     handed to the loader through Emscripten's standard `instantiateWasm` hook instead of being fetched.
 * Raw sockets do not exist in a Worker; a socket fails at once (WordPress's HTTP API goes through fetch instead).
 */
import { loadPHPRuntime } from '@php-wasm/universal'
// Relative paths: the package's export map does not name the loader of one build, and it ships no types.
// @ts-ignore -- untyped generated Emscripten loader; its one entry point is typed below.
import * as phpLoader from '../node_modules/@php-wasm/web-8-3/jspi/php_8_3.js'
import phpWasm from '../node_modules/@php-wasm/web-8-3/jspi/8_3_37/php_8_3.wasm'

import { withMovingClock } from './moving-clock.ts'

export const PHP_VERSION = '8.3'

/**
 * Environment variables PHP starts with.
 *
 * USE_ZEND_ALLOC=0 is PHP's own switch for using the system allocator instead of Zend's. This build gives Zend 2 MB
 * aligned chunks, which roughly doubles what a request costs, and WebAssembly memory never shrinks. Measured on WordPress
 * 7.1.5 in workerd (home page, then nine wp-admin screens): the allocator's high-water mark fell from 94 / 118 MiB to
 * 54 / 62 MiB, and the memory stayed at the module's initial 64 MiB instead of growing to 133 MiB — inside the 128 MB a
 * Worker isolate has, where the default would not be. The admin screens were about 0.1 s slower each.
 */
export const PHP_ENV_DEFAULTS: Record<string, string> = { USE_ZEND_ALLOC: '0' }

type Loader = typeof phpLoader & { init: (runtime: string, options: unknown) => unknown }
const loader = { ...(phpLoader as Loader), init: (_runtime: string, options: unknown) => (phpLoader as Loader).init('WEB', options) }

class NoSocket {
  constructor() {
    throw new Error('Raw network sockets are not available to PHP on MonPress')
  }
}

/** The running PHP's WebAssembly exports (one PHP runtime per isolate), for memory figures. */
export let phpExports: WebAssembly.Exports | null = null

/** The allocator's heap top in bytes: what PHP and its allocator really use, below the memory's size. */
export function phpHeapTop(): number | null {
  const sbrk = phpExports?.emscripten_get_sbrk_ptr as (() => number) | undefined
  const memory = phpExports?.memory as WebAssembly.Memory | undefined
  if (!sbrk || !memory) return null
  return new Uint32Array(memory.buffer)[sbrk() >> 2] ?? null
}

export function createPhpRuntime(env: Record<string, string> = PHP_ENV_DEFAULTS): Promise<number> {
  return loadPHPRuntime(loader as never, {
    ENV: env,
    websocket: { decorator: () => NoSocket },
    instantiateWasm(imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) {
      let memory: WebAssembly.Memory | null = null
      const instance = new WebAssembly.Instance(phpWasm, withMovingClock(imports, () => memory?.buffer ?? null))
      memory = instance.exports.memory as WebAssembly.Memory
      receive(instance, phpWasm)
      phpExports = instance.exports
      return instance.exports
    },
  })
}
