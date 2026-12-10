<?php
// CLI only. The shell harness creates a unique database name before loading this file.
if ( PHP_SAPI !== 'cli' || ! preg_match( '/^monpress_migration_[a-f0-9]{12}$/D', getenv( 'MONPRESS_SOURCE_DB' ) ) ) {
	exit( 1 );
}
define( 'WP_INSTALLING', true );
$_SERVER['HTTP_HOST'] = substr( getenv( 'MONPRESS_SOURCE_ADDRESS' ), strlen( 'http://' ) );
$_SERVER['REQUEST_URI'] = '/';
require $argv[1] . '/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/upgrade.php';
require_once ABSPATH . 'wp-admin/includes/plugin.php';
if ( is_blog_installed() ) {
	throw new RuntimeException( 'Refusing to seed an existing site.' );
}
wp_install( 'Migration QA Journal', 'migrationowner', 'qa@example.invalid', false, '', getenv( 'MONPRESS_SOURCE_PASS' ) );
wp_installing( false );
update_option( 'siteurl', getenv( 'MONPRESS_SOURCE_ADDRESS' ) );
update_option( 'home', getenv( 'MONPRESS_SOURCE_ADDRESS' ) );
$theme = WP_CONTENT_DIR . '/themes/migration-journal';
mkdir( $theme );
file_put_contents( $theme . '/style.css', "/*\nTheme Name: Migration Journal\nVersion: 1.0\n*/" );
file_put_contents( $theme . '/index.php', <<<'THEME'
<!doctype html><html><head><?php wp_head(); ?></head><body>
<header>Migration Journal theme</header><?php while ( have_posts() ) : the_post(); ?>
<article><h1><?php the_title(); ?></h1><p>By <?php the_author(); ?></p><?php the_content(); ?></article>
<?php endwhile; wp_footer(); ?></body></html>
THEME
);
$plugin = WP_PLUGIN_DIR . '/migration-ledger';
mkdir( $plugin );
file_put_contents( $plugin . '/migration-ledger.php', <<<'PLUGIN'
<?php
/* Plugin Name: Migration Ledger */
defined( 'ABSPATH' ) || exit;
add_shortcode( 'migration_ledger', function () {
	global $wpdb;
	return esc_html( $wpdb->get_var( $wpdb->prepare( "SELECT label FROM {$wpdb->prefix}migration_ledger WHERE post_id = %d", get_the_ID() ) ) );
} );
PLUGIN
);
switch_theme( 'migration-journal' );
foreach ( array( 'migrate-to-monpress/migrate-to-monpress.php', 'migration-ledger/migration-ledger.php' ) as $path ) {
	$result = activate_plugin( $path );
	if ( is_wp_error( $result ) ) {
		throw new RuntimeException( $result->get_error_message() );
	}
}
$editor = wp_insert_user( array( 'user_login' => 'migrationeditor', 'user_email' => 'editor@example.invalid', 'display_name' => 'Migration Editor', 'role' => 'editor', 'user_pass' => hash( 'sha256', getenv( 'MONPRESS_SOURCE_PASS' ) . 'editor' ) ) );
$pixel = base64_decode( 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/6f0AAAAASUVORK5CYII=' );
$file = wp_upload_bits( 'migration-pixel.png', null, $pixel, '2025/01' );
$image = wp_insert_attachment( array( 'post_mime_type' => 'image/png', 'post_title' => 'Migration pixel', 'post_status' => 'inherit', 'guid' => $file['url'] ), $file['file'] );
update_attached_file( $image, $file['file'] );
$post = wp_insert_post( array(
	'post_title' => 'Migration field report', 'post_name' => 'migration-field-report', 'post_status' => 'publish', 'post_author' => $editor,
	'post_content' => 'Stock WordPress snapshot. [migration_ledger] <img src="' . $file['url'] . '">',
) );
add_post_meta( $post, '_thumbnail_id', $image );
add_post_meta( $post, 'migration_related', array( 'url' => home_url( '/?p=' . $post ), 'id' => $post ) );
global $wpdb;
if ( false === $wpdb->query( "CREATE TABLE {$wpdb->prefix}migration_ledger (id bigint unsigned NOT NULL AUTO_INCREMENT, post_id bigint unsigned NOT NULL, label varchar(80) NOT NULL DEFAULT 'Site''s front page', payload blob NULL, PRIMARY KEY (id), UNIQUE KEY post_id (post_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4" ) ) {
	throw new RuntimeException( 'Could not create fixture table.' );
}
$wpdb->insert( $wpdb->prefix . 'migration_ledger', array( 'post_id' => $post, 'label' => 'Custom table survived', 'payload' => hex2bin( '00feff73616665' ) ) );
update_option( 'permalink_structure', '/%postname%/' );
