import assert from 'node:assert/strict'
import { strToU8, zipSync } from 'fflate'

type Login = (user?: string) => Promise<{ response: Response; headers: { cookie: string } }>

function linked(html: string, fragment: string): string {
  const value = [...html.matchAll(/href="([^"]+)"/g)].map(match => match[1]!.replace(/&amp;|&#038;/g, '&')).find(href => href.includes(fragment))
  assert.ok(value, 'Missing wp-admin action ' + fragment)
  return value
}

/** Drive core's own Upload Plugin, activate, replace and delete flows with actual cookies, forms and nonces. */
export async function testPluginInstaller(base: string, login: Login, restart: () => Promise<void>) {
  const slug = 'monpress-install-fixture'
  const plugin = slug + '/fixture.php'
  const owner = await login()
  await owner.response.text()
  const admin = (path: string, options: RequestInit = {}) => fetch(new URL(path, base + '/wp-admin/'), {
    redirect: 'manual', ...options, headers: { ...owner.headers, ...options.headers },
  })
  async function upload(version: string) {
    const page = await admin('plugin-install.php?tab=upload')
    const html = await page.text()
    const nonce = html.match(/<form[^>]+action="[^"]*action=upload-plugin[^>]*>([\s\S]+?)<\/form>/)?.[1]?.match(/name="_wpnonce" value="([^"]+)"/)?.[1]
    assert.ok(nonce, 'Administrator can open the plugin upload form')
    const zip = zipSync({
      [plugin]: strToU8(`<?php\n/*\nPlugin Name: MonPress install fixture\nVersion: ${version}\n*/\nadd_action('rest_api_init', static function () { register_rest_route('mp-test/v1', '/package', ['methods'=>'GET','callback'=>static fn()=>'${version}','permission_callback'=>'__return_true']); });`),
      [slug + '/asset.txt']: strToU8('asset ' + version),
    })
    const data = new FormData()
    data.set('_wpnonce', nonce)
    data.set('pluginzip', new File([zip.slice().buffer], slug + '.zip', { type: 'application/zip' }))
    const res = await admin('update.php?action=upload-plugin', { method: 'POST', body: data })
    assert.equal(res.status, 200)
    return res.text()
  }
  async function verify(version: string) {
    const active = await admin('/wp-json/mp-test/v1/package')
    assert.equal(active.status, 200)
    assert.equal(await active.json(), version, 'Activated version can execute after restart')
    const asset = await admin('/wp-content/plugins/' + slug + '/asset.txt')
    assert.equal(await asset.text(), 'asset ' + version)
  }
  const installed = await upload('1.0')
  assert.match(installed, /Plugin installed successfully/)
  assert.equal((await admin(linked(installed, 'action=activate&plugin='))).status, 302)
  await verify('1.0')
  const substitute = await upload('2.0')
  const changed = await admin(linked(substitute, 'overwrite=update-plugin'))
  assert.equal(changed.status, 200)
  assert.match(await changed.text(), /successfully/)
  await restart()
  await verify('2.0')
  const plugins = await (await admin('plugins.php')).text()
  const deactivate = linked(plugins, 'action=deactivate&plugin=' + encodeURIComponent(plugin))
  assert.equal((await admin(deactivate)).status, 302)
  const list = await (await admin('plugins.php')).text()
  const nonce = list.match(/_wpUpdatesSettings\s*=\s*\{\s*"ajax_nonce":"([^"]+)"/)?.[1]
  assert.ok(nonce)
  const deletion = await admin('admin-ajax.php', { method: 'POST', body: new URLSearchParams({ action: 'delete-plugin', slug, plugin, _ajax_nonce: nonce }) })
  assert.equal((await deletion.json() as { success: boolean }).success, true)
  await restart()
  const removedAsset = await fetch(new URL('/wp-content/plugins/' + slug + '/asset.txt', base), { headers: owner.headers })
  assert.equal(removedAsset.status, 404)
  assert.ok(!(await (await admin('plugins.php')).text()).includes('MonPress install fixture'))
  const subscriber = await login('site-member')
  await subscriber.response.text()
  const denied = await fetch(new URL('wp-admin/plugin-install.php?tab=upload', base), { headers: subscriber.headers })
  assert.equal(denied.status, 403)
  assert.ok(!(await denied.text()).includes('name="pluginzip"'))
  console.log('PASS  wp-admin plugin upload, activation, replacement, persistence, deletion and role checks')
}
