/** Run in maintainer CI. Self-hosted sites only request the reviewed stable feed. */
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'

const stable = JSON.parse(readFileSync(new URL('../updates/stable.json', import.meta.url), 'utf8'))
const phpSeries = stable.php.split('.').slice(0, 2).join('.')

async function getJson(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`Upstream check failed for ${url} (HTTP ${response.status})`)
  const data: unknown = await response.json()
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`Expected a JSON object from ${url}`)
  return data as Record<string, unknown>
}

const [wordpress, php] = await Promise.all([
  getJson('https://api.wordpress.org/core/stable-check/1.0/'),
  getJson(`https://www.php.net/releases/?json&version=${phpSeries}`),
])
const wpEntries = Object.entries(wordpress).filter(([, status]) => status === 'latest')
const phpVersion = String(php.version)
if (wpEntries.length !== 1 || !/^\d+\.\d+(?:\.\d+)?$/.test(wpEntries[0]![0])) {
  throw new Error('WordPress.org returned an unrecognized release list')
}
if (!/^\d+\.\d+\.\d+$/.test(phpVersion) || !phpVersion.startsWith(phpSeries + '.')) {
  throw new Error('PHP.net returned an unrecognized release for the supported PHP series')
}

console.log(`WordPress: tested ${stable.wordpress}, upstream ${wpEntries[0]![0]} (installed baseline: ${wordpress[stable.wordpress] ?? 'unknown'}).`)
console.log(`PHP ${phpSeries}: tested ${stable.php}, upstream ${phpVersion}.`)
if (wpEntries[0]![0] !== stable.wordpress || phpVersion !== stable.php) {
  console.error('A release requires maintainer review. Follow the update procedure in CONTRIBUTING.md.')
  process.exitCode = 1
}
