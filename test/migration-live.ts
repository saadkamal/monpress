// Stock MySQL/wp-admin fixture produced by test/migration-source.sh. Run against fresh private storage only.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { unzipSync } from 'fflate'
import { sha256Hex } from '../src/pack-format.ts'

type Login = (user?: string) => Promise<{ response: Response; headers: { cookie: string } }>
type Ops = (body: Record<string, unknown>) => Promise<{ status: number; body: Record<string, any> }>
export async function testMigration(zipPath: string, base: string, bearer: string, login: Login, ops: Ops, restart: () => Promise<void>) {
  const bytes = new Uint8Array(readFileSync(zipPath))
  const digest = await sha256Hex(bytes)
  const url = base + '/_monpress/ops'
  const post = (body: Uint8Array, token = bearer, target = base + '/') => fetch(url, { method: 'POST', headers: {
    'content-type': 'application/zip', authorization: 'Bearer ' + token, 'x-monpress-target-url': target,
  }, body })
  const plugin = await fetch(base + '/_monpress/migration-plugin.zip')
  assert.equal(plugin.status, 200)
  assert.ok(unzipSync(new Uint8Array(await plugin.arrayBuffer()))['migrate-to-monpress/migrate-to-monpress.php'])
  assert.equal((await fetch(base + '/')).status, 403)
  assert.equal((await ops({ op: 'php', code: '<?php echo 1;' })).status, 409)
  const rejected = await post(bytes, 'invalid')
  assert.equal(rejected.status, 403, 'unsigned full-size upload')
  assert.deepEqual(await rejected.json(), { error: 'Not allowed' })
  assert.equal((await ops({ op: 'status' })).body.migration, null)
  assert.equal((await post(bytes, bearer, base + '/wrong/')).status, 409)
  assert.equal((await post(new Uint8Array([1]))).status, 409)
  const response = await post(bytes)
  const text = await response.text()
  assert.equal(response.status, 200, text)
  const receipt = JSON.parse(text)
  assert.equal(receipt.sha256, digest)
  assert.equal(receipt.targetUrl, base + '/')
  assert.ok(receipt.tables >= 13 && receipt.files > 0 && receipt.rows > 0)
  assert.deepEqual(receipt.activePlugins, ['migration-ledger/migration-ledger.php'])
  assert.equal(receipt.stylesheet, 'migration-journal')
  assert.deepEqual(await (await post(bytes)).json(), receipt)
  await restart()
  assert.deepEqual((await ops({ op: 'status' })).body.migration, receipt)
  const owner = await login()
  assert.equal(owner.response.status, 200)
  assert.match(await owner.response.text(), /Dashboard/)
  const editor = await login('migrationeditor')
  assert.equal(editor.response.status, 200)
  const settings = await fetch(base + '/wp-admin/options-general.php', { headers: editor.headers })
  assert.equal(settings.status, 403)
  const page = await fetch(base + '/?p=5', { headers: editor.headers })
  const html = await page.text()
  assert.equal(page.status, 200)
  for (const marker of ['Migration field report', 'Migration Journal theme', 'Custom table survived']) assert.ok(html.includes(marker), marker)
  const nonce = await (await fetch(base + '/wp-admin/admin-ajax.php?action=rest-nonce', { headers: editor.headers })).text()
  assert.match(nonce, /^[a-z0-9]{10}$/i)
  const updated = await fetch(base + '/wp-json/wp/v2/posts/5', { method: 'POST',
    headers: { ...editor.headers, 'x-wp-nonce': nonce, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Updated after migration' }) })
  assert.equal(updated.status, 200)
  assert.deepEqual(await (await post(bytes)).json(), receipt)
  const changed = await (await fetch(base + '/?p=5', { headers: editor.headers })).text()
  assert.ok(changed.includes('Updated after migration') && changed.includes('Custom table survived'))
  const manifest = JSON.parse(new TextDecoder().decode(unzipSync(bytes, { filter: file => file.name === 'migration.json' })['migration.json']))
  const media = manifest.files.find((file: {path: string}) => file.path.endsWith('/migration-pixel.png'))
  const asset = await fetch(base + '/' + media.path, { headers: owner.headers })
  assert.equal(await sha256Hex(new Uint8Array(await asset.arrayBuffer())), media.sha256)
  assert.equal((await fetch(base + '/' + media.path)).status, 403)
  assert.equal((await fetch(base + '/')).status, 403)
  console.log('PASS  native WordPress package imported, retried, restarted and checked in private wp-admin, theme, plugin-owned data, editor permissions and media')
}
