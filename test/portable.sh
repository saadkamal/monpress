#!/usr/bin/env bash
# Proves a MonPress export is ordinary WordPress: imports its database.sql into real MySQL, puts its wp-content into a
# fresh WordPress from wordpress.org, serves it with native PHP at the address it was exported from, and checks that the
# content made on MonPress is there. Run after `MONPRESS_EXPORT_OUT=<zip> npm run test:live`.
#
#   test/portable.sh <export.zip> <site address, e.g. http://localhost:8791>
# Needs: php with mysqli, the mysql client, and a MySQL server (MYSQL_HOST/PORT/USER/PASSWORD/DATABASE).
set -euo pipefail
zip="$1"
address="$2"
feed="$(dirname "$0")/../updates/stable.json"
version="${WORDPRESS_VERSION:-$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).wordpress' "$feed")}"
host="${MYSQL_HOST:-127.0.0.1}" port="${MYSQL_PORT:-3306}" user="${MYSQL_USER:-root}" pass="${MYSQL_PASSWORD:-root}" db="${MYSQL_DATABASE:-wordpress}"
php -m | grep -qi '^mysqli$' || { echo "php has no mysqli extension"; exit 1; }
work="$(mktemp -d)"
cd "$work"
unzip -q "$zip" -d export
curl -fsSLo wordpress.zip "https://downloads.wordpress.org/release/wordpress-${version}.zip"
test "$(sha1sum wordpress.zip | cut -d' ' -f1)" = "$(curl -fsSL "https://downloads.wordpress.org/release/wordpress-${version}.zip.sha1")"
unzip -q wordpress.zip
mysql -h "$host" -P "$port" -u "$user" -p"$pass" "$db" < export/database.sql
rm -rf wordpress/wp-content
cp -R export/wp-content wordpress/wp-content
cat > wordpress/wp-config.php <<PHP
<?php
define('DB_NAME', '$db'); define('DB_USER', '$user'); define('DB_PASSWORD', '$pass'); define('DB_HOST', '$host:$port');
define('DB_CHARSET', 'utf8mb4'); define('DB_COLLATE', '');
\$table_prefix = 'wp_';
define('WP_DEBUG', false);
if (!defined('ABSPATH')) define('ABSPATH', __DIR__ . '/');
require_once ABSPATH . 'wp-settings.php';
PHP
cat > router.php <<'PHP'
<?php
// PHP's built-in server as a WordPress host: existing files as they are, everything else through index.php.
$path = __DIR__ . '/wordpress' . parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if ($path !== __DIR__ . '/wordpress/' && is_file($path)) return false;
chdir(__DIR__ . '/wordpress');
require __DIR__ . '/wordpress/index.php';
PHP
listen="${address#http://}"
php -S "$listen" -t wordpress router.php > php-server.log 2>&1 &
server=$!
trap 'kill $server 2>/dev/null || true' EXIT
for _ in $(seq 1 40); do curl -fs -o /dev/null "$address/" && break; sleep 0.5; done
curl -fsSL "$address/" -o restored-home.html
grep -Fq "Saved across restarts" restored-home.html || { echo "FAIL: the post made on MonPress is not on the stock WordPress site"; tail -20 php-server.log; exit 1; }
upload="$(curl -fsS "$address/wp-content/uploads/$(date -u +%Y/%m)/hello.txt" || true)"
test "$upload" = "uploaded bytes" || { echo "FAIL: the upload made on MonPress is not on the stock WordPress site"; exit 1; }
echo "PASS  the export runs on stock WordPress $version with MySQL: the post and the upload made on MonPress are there"
