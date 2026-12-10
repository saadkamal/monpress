// SPDX-License-Identifier: GPL-2.0-or-later

async function cacheResponse(cache: Cache, request: Request, response: Response): Promise<void> {
  try {
    await cache.put(request, response.clone())
  } catch {
    // The visitor can still use the origin response when the edge cannot store a copy.
  }
}

/** Untrusted Workers for Platforms namespaces support named caches and disable the default cache. */
export async function cachedStatic(
  request: Request,
  siteId: string,
  ctx: Pick<ExecutionContext, 'waitUntil'>,
  load: () => Promise<Response>,
): Promise<Response> {
  let cache: Cache
  try {
    cache = await caches.open(`monpress-static-${siteId}`)
    const hit = await cache.match(request)
    if (hit) return hit
  } catch {
    return load()
  }

  const response = await load()
  if (response.ok && response.headers.has('x-monpress-static')) {
    ctx.waitUntil(cacheResponse(cache, request, response))
  }
  return response
}
