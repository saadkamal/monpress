<?php
/**
 * Plugin Name: Migrate to MonPress
 * Description: Download a portable snapshot of this WordPress site for a private MonPress installation.
 * Version: 1.0.0
 * Requires at least: 6.0
 * Requires PHP: 7.4
 * Author: Saad Kamal
 * Plugin URI: https://github.com/saadkamal/monpress
 * License: GPL-2.0-or-later
 */
namespace MonPress\Migration;

defined( 'ABSPATH' ) || exit;

function allowed() {
	return ! is_multisite() && current_user_can( 'manage_options' ) && current_user_can( 'export' );
}

add_action( 'admin_menu', function () {
	if ( allowed() ) {
		add_management_page( 'Migrate to MonPress', 'Migrate to MonPress', 'manage_options', 'migrate-to-monpress', __NAMESPACE__ . '\\screen' );
	}
} );

function screen() {
	if ( ! allowed() ) {
		wp_die( 'A single-site administrator with export access is required.', '', array( 'response' => 403 ) );
	}
	?>
	<div class="wrap">
		<h1>Migrate to MonPress</h1>
		<p>Download a copy of the database, installed themes, plugins, and local uploads. Import the ZIP into a fresh private MonPress site to preview the move.</p>
		<p>Only tables with this site’s WordPress prefix are included. Check whether your plugins store data in another database or external service. The download contains private posts, password hashes and potentially plugin credentials. Store it privately and delete it after migration. Existing sessions, application passwords and password-reset links are excluded.</p>
		<p>Pause edits, uploads and plugin updates during the final copy. Media on an external service keeps its current references; those files are not downloaded. Single-site InnoDB installations are supported. A package can contain up to 64 MiB of files and table data, 8 MiB per entry and 24 MiB compressed.</p>
		<form action="<?php echo esc_url( admin_url( 'admin-post.php' ) ); ?>" method="post">
			<input type="hidden" name="action" value="monpress_migration_download">
			<?php wp_nonce_field( 'monpress_migration_download' ); ?>
			<?php submit_button( 'Create migration package' ); ?>
		</form>
	</div>
	<?php
}

add_action( 'admin_post_monpress_migration_download', function () {
	if ( ! allowed() || 'POST' !== $_SERVER['REQUEST_METHOD'] ) {
		wp_die( 'An administrator must start the download from Tools → Migrate to MonPress.', '', array( 'response' => 403 ) );
	}
	check_admin_referer( 'monpress_migration_download' );
	require_once __DIR__ . '/snapshot.php';
	global $wpdb;
	try {
		$package = new Package();
		$path = $package->build( $wpdb );
		if ( headers_sent() ) {
			throw new \RuntimeException( 'The download could not start because output was already sent. Check the site error log.' );
		}
		nocache_headers();
		header( 'Content-Type: application/zip' );
		header( 'Content-Disposition: attachment; filename="monpress-migration.zip"' );
		header( 'Content-Length: ' . filesize( $path ) );
		header( 'X-Content-Type-Options: nosniff' );
		readfile( $path );
	} catch ( \Throwable $error ) {
		if ( isset( $package ) ) {
			$package->clean();
		}
		wp_die( esc_html( $error->getMessage() ), 'Migration package could not be created', array( 'response' => 422, 'back_link' => true ) );
	} finally {
		if ( isset( $package ) ) {
			$package->clean();
		}
	}
	exit;
} );
