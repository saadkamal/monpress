import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { URL as FileURL } from 'node:url'

type Ops = (body: Record<string, unknown>) => Promise<{ status: number; body: Record<string, any> }>
type Login = (user?: string) => Promise<{ response: Pick<Response, 'status' | 'text'>; headers: { cookie: string } }>
type UpdateMode = 'on' | 'off'

const screen = '/wp-admin/index.php?page=monpress-updates'
const dismissAction = 'monpress_dismiss_update_advisory'
const plugin = 'monpress-test-feed/update-feed.php'

function nextPatch(version: string) {
  const [major, minor, patch = 0] = version.split('.').map(Number)
  return [major, minor, patch + 1].join('.')
}

function componentRow(html: string, component: 'WordPress' | 'PHP') {
  const rows = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) ?? []
  const row = rows.find((row) => row.includes(`>${component}</th>`))
  assert.ok(row, `update screen has a ${component} row`)
  return [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((match) => match[1].replace(/<[^>]+>/g, '').trim())
}

export async function testUpdateScreen(base: string, ops: Ops, login: Login, restart: (mode: UpdateMode) => Promise<void>) {
  async function php(code: string) {
    const { status, body } = await ops({ op: 'php', code: "<?php require_once '/wordpress/wp-load.php'; " + code })
    assert.equal(status, 200)
    assert.equal(body.exitCode, 0, body.errors)
    return String(body.text)
  }

  async function page(path: string, headers?: { cookie: string }, status = 200) {
    const res = await fetch(new URL(path, base), { headers })
    assert.equal(res.status, status, path)
    return res.text()
  }

  async function feed(data: unknown, status = 200) {
    const json = Buffer.from(JSON.stringify({ status, body: typeof data === 'string' ? data : JSON.stringify(data) })).toString('base64')
    await php(`delete_transient('monpress_update_feed_v1'); update_option('monpress_test_feed_response', json_decode(base64_decode('${json}'), true));`)
  }

  async function calls() {
    return Number(await php("echo (int) get_option('monpress_test_feed_calls', 0);"))
  }

  const source = readFileSync(new FileURL('./fixtures/update-feed.php', import.meta.url)).toString('base64')
  await restart('on')
  const put = await ops({ op: 'code.put', files: [{ path: 'plugins/' + plugin, data: source }] })
  assert.equal(put.body.written, 1)
  await php(`require_once ABSPATH . 'wp-admin/includes/plugin.php';
    $result = activate_plugin('${plugin}'); if (is_wp_error($result)) { throw new Exception($result->get_error_message()); }
    foreach (['subscriber', 'administrator'] as $role) {
      $id = wp_insert_user(['user_login' => 'update-test-' . $role, 'user_pass' => wp_generate_password(), 'role' => $role]);
      if (is_wp_error($id)) { throw new Exception($id->get_error_message()); }
    }`)
  const [wordpress, runtime] = JSON.parse(await php("echo wp_json_encode([get_bloginfo('version'), PHP_VERSION]);")) as [string, string]
  const current = { schema: 1, wordpress, php: runtime, advisories: [] }
  const nextWordPress = nextPatch(wordpress)
  const advisory = { id: 'wordpress-test-update', component: 'wordpress', from: wordpress, fixed: nextWordPress }
  const secure = { ...current, wordpress: nextWordPress, advisories: [advisory] }
  await feed(current)

  await page('/')
  const subscriber = await login('update-test-subscriber')
  assert.equal(subscriber.response.status, 200)
  assert.doesNotMatch(await subscriber.response.text(), /page=monpress-updates/)
  await page(screen, subscriber.headers, 403)
  assert.equal(await calls(), 0, 'visitors and non-admins never check the feed')

  const admin = await login()
  assert.equal(admin.response.status, 200)
  const dashboard = await admin.response.text()
  assert.match(dashboard, /href=["'][^"']*index\.php\?page=monpress-updates["']/)
  assert.ok(!dashboard.includes(dismissAction))
  const installed = await page(screen, admin.headers)
  assert.deepEqual(componentRow(installed, 'WordPress'), [wordpress, wordpress, 'Up to date'])
  assert.deepEqual(componentRow(installed, 'PHP'), [runtime, runtime, 'Up to date'])
  assert.equal(await calls(), 1, 'dashboard and update screen share cached release metadata')
  const request = JSON.parse(await php("echo wp_json_encode(get_option('monpress_test_feed_request'));"))
  assert.deepEqual(request, { method: 'GET', agent: 'MonPress-Update-Check/1', redirects: 0, cookies: [], limit: 65537 })
  const cacheTtl = Number(await php("echo (int) get_option('_transient_timeout_monpress_update_feed_v1') - time();"))
  assert.ok(cacheTtl > 11 * 3600 && cacheTtl <= 12 * 3600)
  console.log('PASS  signed Dashboard links to MonPress Updates; visitors and lower roles do not check for updates')

  const shipped = JSON.parse(readFileSync(new FileURL('../updates/stable.json', import.meta.url), 'utf8'))
  assert.equal(shipped.php, runtime, 'published PHP release matches the running binary')
  await feed(shipped)
  const stablePage = await page(screen, admin.headers)
  assert.equal(componentRow(stablePage, 'WordPress')[1], shipped.wordpress)
  assert.deepEqual(componentRow(stablePage, 'PHP'), [runtime, shipped.php, 'Up to date'])

  await feed({ ...current, wordpress: nextWordPress })
  const routine = await page('/wp-admin/', admin.headers)
  assert.ok(!routine.includes(dismissAction))
  const routinePage = await page(screen, admin.headers)
  assert.deepEqual(componentRow(routinePage, 'WordPress'), [wordpress, nextWordPress, 'Update available'])
  const separatePhpSeries = `${Number(runtime.split('.')[0]) + 1}.0`
  await feed({ ...current, wordpress: '1.0', php: separatePhpSeries })
  const custom = await page(screen, admin.headers)
  assert.match(componentRow(custom, 'WordPress')[2], /newer/i)
  assert.match(componentRow(custom, 'PHP')[2], /different.*series/i)
  assert.equal(await php("echo monpress_updates_status('wordpress', 'development-build', get_bloginfo('version'));"), 'Comparison unavailable')

  await feed(secure)
  async function dismiss(headers: { cookie: string }, nonce: string) {
    const res = await fetch(new URL('/wp-admin/admin-post.php', base), {
      method: 'POST', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' }, redirect: 'manual',
      body: new URLSearchParams({ action: dismissAction, advisory: advisory.id, _wpnonce: nonce }).toString(),
    })
    await res.arrayBuffer()
    return res.status
  }
  const notice = await page('/wp-admin/', admin.headers)
  const form = notice.match(/<form\b[^>]*>[\s\S]*?<\/form>/gi)?.find((html) => html.includes(dismissAction) && html.includes(advisory.id))
  assert.ok(form, 'an applicable security advisory includes its dismissal form')
  const nonce = form.match(/name=["']_wpnonce["']\s+value=["']([^"']+)/)?.[1]
  assert.ok(nonce)
  assert.equal(await dismiss(subscriber.headers, nonce), 403)
  assert.equal(await dismiss(admin.headers, 'invalid'), 403)
  assert.ok((await page('/wp-admin/', admin.headers)).includes(dismissAction))
  assert.equal(await dismiss(admin.headers, nonce), 302)
  assert.ok(!(await page('/wp-admin/', admin.headers)).includes(dismissAction))
  const retained = await page(screen, admin.headers)
  assert.match(retained, /Applicable security updates/)
  assert.ok(retained.includes(`fixed in WordPress ${nextWordPress}`))
  const other = await login('update-test-administrator')
  assert.ok((await other.response.text()).includes(dismissAction), 'a second administrator still sees the advisory')
  assert.ok(!(await page('/wp-admin/plugins.php', other.headers)).includes(dismissAction), 'advisories only appear on Dashboard')
  const applicable = { id: 'php-current-series', component: 'php', from: runtime, fixed: nextPatch(runtime) }
  const fixed = { id: 'wordpress-already-fixed', component: 'wordpress', from: '1.0', fixed: wordpress }
  const future = { id: 'wordpress-future', component: 'wordpress', from: nextWordPress, fixed: nextPatch(nextWordPress) }
  const otherSeries = { id: 'php-other-series', component: 'php', from: separatePhpSeries, fixed: nextPatch(separatePhpSeries) }
  await feed({ ...current, php: applicable.fixed, advisories: [applicable, fixed, future, otherSeries] })
  const phpNotice = await page('/wp-admin/', admin.headers)
  assert.ok(phpNotice.includes(applicable.id))
  for (const excluded of [fixed, future, otherSeries]) assert.ok(!phpNotice.includes(excluded.id), excluded.id)
  console.log('PASS  routine and security releases, dashboard notices, administrator and nonce checks, and per-user dismissal')

  await feed('<unavailable>', 503)
  const failed = await page(screen, admin.headers)
  assert.match(failed, /temporarily unavailable/i)
  assert.deepEqual(componentRow(failed, 'WordPress'), [wordpress, 'Unavailable', 'Comparison unavailable'])
  assert.deepEqual(componentRow(failed, 'PHP'), [runtime, 'Unavailable', 'Comparison unavailable'])
  const failedCalls = await calls()
  await page(screen, admin.headers)
  assert.equal(await calls(), failedCalls, 'temporary failure is cached')
  const failureTtl = Number(await php("echo (int) get_option('_transient_timeout_monpress_update_feed_v1') - time();"))
  assert.ok(failureTtl > 3000 && failureTtl <= 3600)
  for (const malformed of [{ ...current, schema: 99 }, { ...current, wordpress: 'preview' }, '{', JSON.stringify(current).padEnd(65537)]) {
    await feed(malformed)
    assert.match(await page(screen, admin.headers), /temporarily unavailable/i)
  }
  await feed(JSON.stringify(current).padEnd(65536))
  assert.deepEqual(componentRow(await page(screen, admin.headers), 'WordPress'), [wordpress, wordpress, 'Up to date'])

  // Leave a valid cached advisory for the second administrator, then switch off checks.
  await feed(secure)
  assert.ok((await page('/wp-admin/', other.headers)).includes(dismissAction))
  const beforeOff = await calls()
  await restart('off')
  const disabled = await page(screen, other.headers)
  assert.ok(disabled.includes(wordpress) && disabled.includes(runtime))
  assert.match(disabled, /disabled/i)
  assert.ok(!(await page('/wp-admin/', other.headers)).includes(dismissAction))
  await feed(current)
  await page(screen, other.headers)
  assert.equal(await calls(), beforeOff, 'opt-out prevents both cached notices and new network calls')
  console.log('PASS  failed and malformed feeds, cache lifetimes, and operator opt-out across a Worker restart')
}
