/** WordPress HTTP callers can limit how many bytes they need from an upstream response. */
export async function outboundBody(response: Response, limit?: number | null): Promise<Uint8Array> {
  if (limit == null || !Number.isSafeInteger(limit) || limit < 0) return new Uint8Array(await response.arrayBuffer())
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (length < limit) {
      const { done, value } = await reader.read()
      if (done) break
      const bytes = value.subarray(0, limit - length)
      chunks.push(bytes)
      length += bytes.length
    }
    if (length === limit) await reader.cancel()
  } finally {
    reader.releaseLock()
  }
  const result = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}
