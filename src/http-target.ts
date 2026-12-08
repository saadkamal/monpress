// The PHP policy and fetch must agree on the destination, including relative redirect locations.
export function httpTarget(input: unknown, base?: string) {
  if (typeof input !== 'string' || !input || /[\\\u0000-\u001f\u007f]/.test(input)) return null
  if (!base && !/^https?:\/\//i.test(input)) return null
  try {
    const url = new URL(input, base)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    return { url: url.href, origin: url.origin }
  } catch {
    return null
  }
}

/** PHP-WASM returns synthetic private IPv4 addresses. Ask the public resolver for both address families. */
export async function resolveHttpHost(host: string, request: typeof fetch = fetch): Promise<string[]> {
  try {
    const families = await Promise.all([1, 28].map(async (type) => {
      const url = new URL('https://cloudflare-dns.com/dns-query')
      url.searchParams.set('name', host)
      url.searchParams.set('type', String(type))
      const response = await request(url, {
        headers: { accept: 'application/dns-json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) throw new Error('DNS lookup failed')
      const result = await response.json() as { Status: number; Answer?: { type: number; data: string }[] }
      if (result.Status !== 0) throw new Error('DNS lookup failed')
      return (result.Answer ?? []).filter((record) => record.type === type).map((record) => record.data)
    }))
    return families.flat()
  } catch {
    return []
  }
}
