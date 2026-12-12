#!/usr/bin/env bash
# Produce a real v1 package through wp-admin on a disposable native WordPress/MySQL.
# Requires php with mysqli and zip, curl, unzip, mysql, python3 and a MySQL user
# that can create and drop a temporary database. Writes only the requested ZIP.
set -euo pipefail
umask 077
output="$(python3 -c 'import os,sys;print(os.path.abspath(sys.argv[1]))' "${1:?provide the output ZIP path}")"
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
export MYSQL_PWD="${MYSQL_PASSWORD-root}"
export MONPRESS_SOURCE_DB="monpress_migration_$(openssl rand -hex 6)"
export MONPRESS_SOURCE_ADDRESS="http://127.0.0.1:${MONPRESS_MIGRATION_SOURCE_PORT:-18795}"
export MONPRESS_SOURCE_PASS="$(openssl rand -hex 20)"
export MYSQL_HOST="${MYSQL_HOST:-127.0.0.1}" MYSQL_PORT="${MYSQL_PORT:-3306}" MYSQL_USER="${MYSQL_USER:-root}"
mysql_options=(--no-defaults -h "$MYSQL_HOST" -P "$MYSQL_PORT" -u "$MYSQL_USER")
if [[ -n "${MYSQL_UNIX_SOCKET:-}" ]]; then mysql_options+=(-h localhost --protocol=SOCKET --socket="$MYSQL_UNIX_SOCKET"); fi
cleanup() {
  if [[ -n "${server:-}" ]]; then kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; fi
  if [[ -n "${created:-}" ]]; then mysql "${mysql_options[@]}" -e "DROP DATABASE \`$MONPRESS_SOURCE_DB\`"; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
mysql "${mysql_options[@]}" -e "CREATE DATABASE \`$MONPRESS_SOURCE_DB\` CHARACTER SET utf8mb4"
created=1
cd "$work"
version="${WORDPRESS_VERSION:-$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).wordpress' "$repo/updates/stable.json")}"
url="https://downloads.wordpress.org/release/wordpress-$version.zip"
curl -fsSLo wordpress.zip "$url"
digest="$(curl -fsSL "$url.sha1")"
python3 -c 'import hashlib,sys; assert hashlib.sha1(open("wordpress.zip","rb").read()).hexdigest()==sys.argv[1]' "$digest"
unzip -q wordpress.zip
node "$repo/scripts/build-migration-plugin.mjs" "$work/plugin.zip" >/dev/null
unzip -q plugin.zip -d wordpress/wp-content/plugins
cp "$repo/test/migration-source/wp-config.php" wordpress/
php "$repo/test/migration-source/seed.php" "$work/wordpress"
mkdir -p "$work/wordpress/public-temp"
php -d "sys_temp_dir=$work/wordpress/public-temp" -r '
  require $argv[1] . "/wp-load.php";
  require_once WP_PLUGIN_DIR . "/migrate-to-monpress/snapshot.php";
  try { new MonPress\Migration\Package(); }
  catch (RuntimeException $e) { if (strpos($e->getMessage(), "outside the web root") !== false) exit(0); }
  exit(1);
' "$work/wordpress"
php -d sendmail_path=/usr/bin/false -S "${MONPRESS_SOURCE_ADDRESS#http://}" -t wordpress > server.log 2>&1 &
server=$!
for attempt in $(seq 1 50); do
  if curl -fs -o /dev/null "$MONPRESS_SOURCE_ADDRESS/wp-login.php"; then break; fi
  sleep .2
done
# An overlapping WordPress installation must never enter the download.
mysql "${mysql_options[@]}" "$MONPRESS_SOURCE_DB" -e 'CREATE TABLE dx_sibling_options (secret int); CREATE TABLE dx_sibling_posts (id int)'
python3 "$repo/test/migration-source/download.py" --expect-failure 'second WordPress installation'
mysql "${mysql_options[@]}" "$MONPRESS_SOURCE_DB" -e 'DROP TABLE dx_sibling_options, dx_sibling_posts'
# Reject a plugin schema whose trigger behavior cannot be preserved in SQLite.
mysql "${mysql_options[@]}" "$MONPRESS_SOURCE_DB" -e "CREATE TRIGGER check_label BEFORE INSERT ON dx_migration_ledger FOR EACH ROW SET NEW.label=UPPER(NEW.label)"
python3 "$repo/test/migration-source/download.py" --expect-failure 'constraints or triggers'
mysql "${mysql_options[@]}" "$MONPRESS_SOURCE_DB" -e 'DROP TRIGGER check_label'
mysql "${mysql_options[@]}" "$MONPRESS_SOURCE_DB" -e 'CREATE TABLE dx_computed (moment datetime DEFAULT CURRENT_TIMESTAMP)'
python3 "$repo/test/migration-source/download.py" --expect-failure 'default'
mysql "${mysql_options[@]}" "$MONPRESS_SOURCE_DB" -e 'DROP TABLE dx_computed'
# Older bundled themes include Stylelint files. Other dotfiles still require review.
theme_fixture="$work/wordpress/wp-content/themes/migration-journal"
touch "$theme_fixture/.stylelintrc.json" "$theme_fixture/.stylelintrc-css.json" "$theme_fixture/.stylelintignore" "$theme_fixture/.private-data"
python3 "$repo/test/migration-source/download.py" --expect-failure 'migration-journal/.private-data'
rm "$theme_fixture/.private-data"
python3 "$repo/test/migration-source/download.py" "$output"
