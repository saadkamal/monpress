import { open, unlink } from 'node:fs/promises'
import { ownerRequest } from './site-owner.ts'

const output = process.argv[2]
if (!output) throw new Error('Specify a new ZIP file, for example: npm run export-site -- backup.zip')
const { url, token } = await ownerRequest('ops')
const response = await fetch(url, {
  method: 'POST',
  redirect: 'error',
  headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  body: JSON.stringify({ op: 'export' }),
})
if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'application/zip' || !response.body) {
  throw new Error('WordPress export failed (HTTP ' + response.status + '). Check the site address and owner credentials.')
}
const file = await open(output, 'wx', 0o600)
try {
  await file.writeFile(response.body)
} catch (error) {
  await unlink(output)
  throw error
} finally {
  await file.close()
}
console.log('Saved WordPress export to ' + output)
