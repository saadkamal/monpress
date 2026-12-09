import assert from 'node:assert/strict'

type Ops = (body: Record<string, unknown>) => Promise<{ status: number; body: Record<string, any> }>

/** Uses WordPress's public routing and its real SQLite driver on the local test site. */
export async function testSitemapAndSqlite(base: string, ops: Ops) {
  async function php(code: string) {
    const { status, body } = await ops({ op: 'php', code: "<?php require '/wordpress/wp-load.php'; require_once ABSPATH . 'wp-admin/includes/plugin.php'; " + code })
    assert.equal(status, 200)
    assert.equal(body.exitCode, 0, body.errors)
    return body.text as string
  }

  const variables = JSON.parse(await php(`global $wpdb; echo wp_json_encode([
    $wpdb->get_row("SHOW VARIABLES LIKE 'max_allowed_packet'", ARRAY_A),
    $wpdb->get_var("SHOW VARIABLES LIKE 'version'", 1),
  ]);`))
  assert.deepEqual(variables[0], { Variable_name: 'max_allowed_packet', Value: '1048576' })
  assert.match(variables[1], /sqlite/i)

  // The plugin's original MySQL query numbers its pre-sorted rows, then counts one group per sitemap.
  const pages = JSON.parse(await php(`global $wpdb;
    $posts = "SELECT '2026-01-02' AS post_modified_gmt, '2026-01-01' AS post_date_gmt
      UNION ALL SELECT '2026-03-02', '2026-03-03'
      UNION ALL SELECT '2026-02-02', '2026-02-01' ORDER BY post_modified_gmt DESC LIMIT 3";
    $rows = $wpdb->get_results("SELECT MAX(lastmod) AS lastmod, COUNT(*) AS total
      FROM (
        SELECT @row := @row + 1 AS rownum, GREATEST(x.post_modified_gmt, x.post_date_gmt) AS lastmod
        FROM ( {$posts} ) AS x
        CROSS JOIN (SELECT @row := 0) AS vars
      ) AS y
      GROUP BY CEIL(rownum / 2)
      ORDER BY CEIL(rownum / 2)", ARRAY_A);
    echo wp_json_encode($rows);`))
  assert.deepEqual(pages, [{ lastmod: '2026-03-03', total: '2' }, { lastmod: '2026-01-02', total: '1' }])

  const coreSitemap = await fetch(new URL('/sitemap.xml', base))
  assert.equal(coreSitemap.status, 200)
  assert.match(await coreSitemap.text(), /<sitemapindex\b/)

  const plugin = 'sitemap-fixture/sitemap.php'
  const file = `<?php
/* Plugin Name: Sitemap routing fixture */
add_action('parse_request', static function ($wp) {
    if ($wp->request === 'sitemap.xml') {
        header('Content-Type: application/xml');
        echo '<sitemapindex><sitemap><loc>' . esc_url(home_url('/fixture-posts.xml')) . '</loc></sitemap></sitemapindex>';
        exit;
    }
});`
  const { status, body } = await ops({ op: 'code.put', files: [{ path: 'plugins/' + plugin, data: Buffer.from(file).toString('base64') }] })
  assert.equal(status, 200)
  assert.equal(body.written, 1)
  try {
    assert.equal(await php(`wp_set_current_user(1); $r = activate_plugin('${plugin}'); echo is_wp_error($r) ? $r->get_error_message() : 'ok';`), 'ok')
    const index = await fetch(new URL('/sitemap.xml', base), { redirect: 'manual' })
    assert.equal(index.status, 200)
    assert.match(await index.text(), /\/fixture-posts\.xml<\/loc>/)
  } finally {
    await php(`deactivate_plugins('${plugin}');`)
    await ops({ op: 'code.delete', paths: ['plugins/' + plugin] })
  }
}
