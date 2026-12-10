import { openAsBlob } from 'node:fs'
import { ownerRequest } from './site-owner.ts'

const path = process.argv[2]
if (!path) throw new Error('Usage: npm run import-site -- /path/to/migration.zip')
const zip = await openAsBlob(path, { type: 'application/zip' })
if (zip.size > 24 * 1024 * 1024) throw new Error('Migration ZIP exceeds 24 MiB.')
const { url, token, base } = await ownerRequest('ops')
const response = await fetch(url, {
  method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + token, 'x-monpress-target-url': base.href }, body: zip,
})
const result = await response.json() as { error?: string }
if (!response.ok) throw new Error(result.error || 'Import failed (HTTP ' + response.status + ').')
console.log(JSON.stringify(result, null, 2))
