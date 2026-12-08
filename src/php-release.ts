/**
 * The exact PHP release MonPress runs: the one inside the WebAssembly module php-runtime.ts imports
 * (`@php-wasm/web-8-3/jspi/<release>/php_8_3.wasm`). No runtime imports, so a control panel can read it without loading
 * PHP. test/unit.test.ts checks it against that import and the installed package, so the two never drift apart.
 */
export const PHP_RELEASE = '8.3.37'
/** Wrangler names the bundled wasm by its content hash. Checked against the installed binary in the unit tests. */
export const PHP_WASM_MODULE = 'f5ca1c230e9f2b5831f7320b50a13b5d674bcd74-php_8_3.wasm'

export function hasPinnedPhpModule(modules: { name: string }[]): boolean {
  const wasm = modules.filter(module => module.name.endsWith('.wasm'))
  return wasm.length === 1 && wasm[0]?.name === PHP_WASM_MODULE
}

/** Whether release `a` is at least release `b` (both `major.minor.patch`). */
export function phpReleaseAtLeast(a: string, b: string): boolean {
  const version = /^\d+\.\d+\.\d+$/
  if (!version.test(a) || !version.test(b)) return false
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const x = left[i] ?? 0
    const y = right[i] ?? 0
    if (Number.isNaN(x) || Number.isNaN(y)) return false
    if (x !== y) return x > y
  }
  return true
}
