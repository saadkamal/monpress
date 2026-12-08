/** wp_mail()'s finished message as a transactional mail API request. No runtime imports, so it can be unit-tested. */

export interface MailPayload {
  to: string[]
  subject: string
  text?: string
  html?: string
  replyTo?: string
  fromName?: string
}

function header(headers: string[], name: string): string | undefined {
  const line = headers.find((entry) => entry.toLowerCase().startsWith(`${name.toLowerCase()}:`))
  return line ? line.slice(line.indexOf(':') + 1).trim() : undefined
}

/** An address from "Name <address>" or a bare address. */
function address(value: string): string {
  return (value.match(/<([^>]+)>/)?.[1] ?? value).trim()
}

export function mailPayload(message: Record<string, unknown>): MailPayload {
  const headers = Array.isArray(message.headers) ? (message.headers as unknown[]).map(String) : []
  const to = (Array.isArray(message.to) ? (message.to as unknown[]) : [message.to]).filter(Boolean).map((entry) => address(String(entry)))
  const body = String(message.message ?? '')
  const html = /text\/html/i.test(header(headers, 'Content-Type') ?? '')
  const replyTo = header(headers, 'Reply-To')
  const fromHeader = header(headers, 'From')
  const fromName = (fromHeader?.match(/^\s*"?([^"<]+?)"?\s*</)?.[1] ?? (typeof message.fromName === 'string' ? message.fromName : '')).trim()
  return {
    to,
    subject: String(message.subject ?? ''),
    ...(html ? { html: body } : { text: body }),
    ...(replyTo ? { replyTo: address(replyTo) } : {}),
    ...(fromName ? { fromName } : {}),
  }
}
