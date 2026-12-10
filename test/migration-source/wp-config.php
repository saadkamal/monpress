<?php
// Test-only config copied into a fresh WordPress core in a temporary directory.
define( 'DB_NAME', getenv( 'MONPRESS_SOURCE_DB' ) );
define( 'DB_HOST', getenv( 'MYSQL_UNIX_SOCKET' ) ? 'localhost:' . getenv( 'MYSQL_UNIX_SOCKET' ) : getenv( 'MYSQL_HOST' ) . ':' . getenv( 'MYSQL_PORT' ) );
define( 'DB_USER', getenv( 'MYSQL_USER' ) );
define( 'DB_PASSWORD', getenv( 'MYSQL_PWD' ) );
define( 'DB_CHARSET', 'utf8mb4' );
define( 'DB_COLLATE', '' );
define( 'DISABLE_WP_CRON', true );
define( 'AUTOMATIC_UPDATER_DISABLED', true );
define( 'WP_HTTP_BLOCK_EXTERNAL', true );
define( 'WP_DEBUG', false );
$table_prefix = 'dx_';
if ( ! defined( 'ABSPATH' ) ) {
	define( 'ABSPATH', __DIR__ . '/' );
}
require_once ABSPATH . 'wp-settings.php';
