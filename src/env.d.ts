declare module '*.wasm' {
  const module: WebAssembly.Module
  export default module
}

declare module '*.php' {
  const source: string
  export default source
}

