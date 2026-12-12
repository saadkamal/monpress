<?php
/**
 * Plugin Name: Migrate to MonPress
 * Description: Download a portable snapshot of this WordPress site for a private MonPress installation.
 * Version: 1.0.1
 * Requires at least: 6.0
 * Requires PHP: 7.4
 * Author: Saad Kamal
 * Plugin URI: https://github.com/saadkamal/monpress
 * License: GPL-2.0-or-later
 * License URI: https://www.gnu.org/licenses/old-licenses/gpl-2.0.html
 * Text Domain: migrate-to-monpress
 */
namespace MonPress\Migration;

defined( 'ABSPATH' ) || exit;

/**
 * Keep export diagnostics as plain text until the wp-admin error page renders them.
 *
 * @throws \RuntimeException When the source cannot be packaged safely.
 */
function fail_export( $message ) {
	// phpcs:ignore WordPress.Security.EscapeOutput.ExceptionNotEscaped -- The download handler escapes every exception at output.
	throw new \RuntimeException( $message );
}

function allowed() {
	return ! is_multisite() && current_user_can( 'manage_options' ) && current_user_can( 'export' );
}

add_action( 'admin_menu', function () {
	if ( allowed() ) {
		$title = esc_html__( 'Migrate to MonPress', 'migrate-to-monpress' );
		add_management_page( $title, $title, 'manage_options', 'migrate-to-monpress', __NAMESPACE__ . '\\screen' );
	}
} );

function screen() {
	if ( ! allowed() ) {
		wp_die( esc_html__( 'A single-site administrator with export access is required.', 'migrate-to-monpress' ), '', array( 'response' => 403 ) );
	}
	?>
	<div class="wrap">
		<h1><?php esc_html_e( 'Migrate to MonPress', 'migrate-to-monpress' ); ?></h1>
		<p><?php esc_html_e( 'Download a copy of the database, installed themes, plugins, and local uploads. Import the ZIP into a fresh private MonPress site to preview the move.', 'migrate-to-monpress' ); ?></p>
		<p><?php esc_html_e( 'The package includes tables with this site’s WordPress prefix. Check whether your plugins store data in another database or external service. The download contains private posts, password hashes and potentially plugin credentials. Store it privately and delete it after migration. Existing sessions, application passwords and password-reset links are excluded.', 'migrate-to-monpress' ); ?></p>
		<p><?php esc_html_e( 'Pause edits, uploads and plugin updates during the final copy. Media hosted elsewhere keeps its existing URLs. Single-site InnoDB installations are supported. A package can contain up to 64 MiB of files and table data, 8 MiB per entry and 24 MiB compressed.', 'migrate-to-monpress' ); ?></p>
		<form action="<?php echo esc_url( admin_url( 'admin-post.php' ) ); ?>" method="post">
			<input type="hidden" name="action" value="monpress_migration_download">
			<?php wp_nonce_field( 'monpress_migration_download' ); ?>
			<?php submit_button( __( 'Create migration package', 'migrate-to-monpress' ) ); ?>
		</form>
	</div>
	<?php
}

add_action( 'admin_post_monpress_migration_download', function () {
	if ( ! allowed() || ! isset( $_SERVER['REQUEST_METHOD'] ) || 'POST' !== $_SERVER['REQUEST_METHOD'] ) {
		wp_die( esc_html__( 'An administrator must start the download from Tools → Migrate to MonPress.', 'migrate-to-monpress' ), '', array( 'response' => 403 ) );
	}
	check_admin_referer( 'monpress_migration_download' );
	require_once __DIR__ . '/snapshot.php';
	global $wpdb;
	try {
		$package = new Package();
		$path = $package->build( $wpdb );
		if ( headers_sent() ) {
			fail_export( __( 'The download could not start because output was already sent. Check the site error log.', 'migrate-to-monpress' ) );
		}
		$download = new \SplFileObject( $path, 'rb' );
		nocache_headers();
		// Older supported WordPress versions omit no-store from nocache_headers().
		header( 'Cache-Control: private, no-store, no-cache, must-revalidate, max-age=0' );
		header( 'Content-Type: application/zip' );
		header( 'Content-Disposition: attachment; filename="monpress-migration.zip"' );
		header( 'Content-Length: ' . $download->getSize() );
		header( 'X-Content-Type-Options: nosniff' );
		$download->fpassthru();
	} catch ( \Throwable $error ) {
		unset( $download );
		if ( isset( $package ) ) {
			$package->clean();
		}
		wp_die( esc_html( $error->getMessage() ), esc_html__( 'Migration package could not be created', 'migrate-to-monpress' ), array( 'response' => 422, 'back_link' => true ) );
	} finally {
		unset( $download );
		if ( isset( $package ) ) {
			$package->clean();
		}
	}
	exit;
} );
