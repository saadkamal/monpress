<?php
namespace MonPress\Migration;

defined( 'ABSPATH' ) || exit;
require_once __DIR__ . '/database.php';

final class Package {
	private const ENTRY_LIMIT = 8388608;
	private const EXPANDED_LIMIT = 67108864;
	private const ZIP_LIMIT = 25165824;
	private const UPLOAD_TYPES = 'jpg jpeg jpe png gif webp avif heic heif ico mp3 m4a ogg oga wav flac mp4 m4v mov webm ogv pdf doc docx xls xlsx ppt pptx odt ods odp txt csv vtt woff woff2 ttf otf';
	private $folder;
	private $archive;
	private $entries = 0;
	private $bytes = 0;
	private $warnings = array();
	private $paths = array();

	public function __construct() {
		if ( ! class_exists( '\ZipArchive' ) ) {
			fail_export( __( 'Enable the PHP ZIP extension on the source host before exporting.', 'migrate-to-monpress' ) );
		}
		$temp = realpath( sys_get_temp_dir() );
		// Preserve legal filesystem characters. Each configured root is validated by realpath below.
		// phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized -- A text sanitizer could rewrite a real web root and invalidate the privacy check.
		$document_root = isset( $_SERVER['DOCUMENT_ROOT'] ) ? wp_unslash( $_SERVER['DOCUMENT_ROOT'] ) : '';
		foreach ( array( ABSPATH, WP_CONTENT_DIR, $document_root ) as $web_root ) {
			if ( '' === $web_root ) {
				continue;
			}
			$root = realpath( $web_root );
			if ( false === $temp || false === $root || $root === $temp || 0 === strpos( $temp . DIRECTORY_SEPARATOR, rtrim( $root, DIRECTORY_SEPARATOR ) . DIRECTORY_SEPARATOR ) ) {
				fail_export( __( 'Configure a private system temporary directory outside the web root, then retry.', 'migrate-to-monpress' ) );
			}
		}
		$this->folder = $temp . DIRECTORY_SEPARATOR . 'monpress-' . bin2hex( random_bytes( 16 ) );
		// phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_mkdir -- The local directory must be private at creation. WP_Filesystem_Direct applies chmod afterward.
		if ( ! mkdir( $this->folder, 0700 ) ) {
			fail_export( __( 'Could not create a private temporary directory.', 'migrate-to-monpress' ) );
		}
		register_shutdown_function( array( $this, 'clean' ) );
		$this->archive = new \ZipArchive();
		if ( true !== $this->archive->open( $this->folder . '/package.zip', \ZipArchive::CREATE | \ZipArchive::EXCL ) ) {
			fail_export( __( 'Could not open a private temporary ZIP.', 'migrate-to-monpress' ) );
		}
	}

	public function clean() {
		if ( ! $this->folder || ! is_dir( $this->folder ) ) {
			return;
		}
		// Release the libzip handle before unlinking its temporary files.
		$this->archive = null;
		foreach ( new \FilesystemIterator( $this->folder ) as $file ) {
			// phpcs:ignore WordPress.WP.AlternativeFunctions.unlink_unlink -- Private scratch files must be removed at their exact local paths, without a wp_delete_file filter.
			unlink( $file->getPathname() );
		}
		// phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_rmdir -- WP_Filesystem_Direct rewrites literal backslashes in Unix paths.
		if ( rmdir( $this->folder ) ) {
			$this->folder = null;
		}
	}

	public function entry( $path, $write ) {
		$key = class_exists( '\Normalizer' ) ? \Normalizer::normalize( $path ) : $path;
		$key = function_exists( 'mb_strtolower' ) ? mb_strtolower( $key, 'UTF-8' ) : strtolower( $key );
		if ( isset( $this->paths[ $key ] ) || strlen( $path ) > 512 ) {
			fail_export( sprintf(
				/* translators: %s: Path in the migration package. */
				__( 'Duplicate or excessively long migration path: %s.', 'migrate-to-monpress' ),
				$path
			) );
		}
		$this->paths[ $key ] = true;
		if ( ++$this->entries > 8192 ) {
			fail_export( __( 'The site exceeds the migration limit of 8192 archive entries.', 'migrate-to-monpress' ) );
		}
		$target = $this->folder . '/' . $this->entries;
		try {
			$stream = new \SplFileObject( $target, 'xb' );
		} catch ( \RuntimeException $error ) {
			fail_export( __( 'Could not create a temporary snapshot file.', 'migrate-to-monpress' ) );
		}
		$hash = hash_init( 'sha256' );
		$size = 0;
		try {
			$write( function ( $block ) use ( $stream, $hash, $path, &$size ) {
				$length = strlen( $block );
				$size += $length;
				$this->bytes += $length;
				if ( $size > self::ENTRY_LIMIT || $this->bytes > self::EXPANDED_LIMIT || ( 'migration.json' === $path && $size > 1048576 ) ) {
					fail_export( sprintf(
						/* translators: %s: Path in the migration package. */
						__( 'Migration limit exceeded at %s. Individual entries must fit in 8 MiB, the manifest in 1 MiB and the entire snapshot in 64 MiB.', 'migrate-to-monpress' ),
						$path
					) );
				}
				if ( $length !== $stream->fwrite( $block ) ) {
					fail_export( __( 'The temporary snapshot could not be written. Check available disk space.', 'migrate-to-monpress' ) );
				}
				hash_update( $hash, $block );
			} );
		} finally {
			unset( $stream );
		}
		if ( ! $this->archive->addFile( $target, $path ) ) {
			fail_export( sprintf(
				/* translators: %s: Path in the migration package. */
				__( 'Could not add %s to the ZIP.', 'migrate-to-monpress' ),
				$path
			) );
		}
		return array( 'path' => $path, 'size' => $size, 'sha256' => hash_final( $hash ) );
	}

	private function warn( $message ) {
		$this->warnings[ $message ] = true;
	}

	private function blank_index( $file ) {
		return 'index.php' === $file->getFilename() && $file->getSize() <= 100
			&& preg_match( '~^\s*<\?php\s*(?:// Silence is golden\.?\s*)?(?:\?>\s*)?$~iD', file_get_contents( $file->getPathname() ) );
	}

	private function files( $directory, $kind, $relative = '' ) {
		if ( is_link( $directory ) || ! is_dir( $directory ) || ! is_readable( $directory ) ) {
			fail_export( sprintf(
				/* translators: 1: Content directory name. 2: Path within the content directory. */
				__( 'The %1$s/%2$s directory is missing, unreadable or a symbolic link.', 'migrate-to-monpress' ),
				$kind, $relative
			) );
		}
		$inventory = array();
		foreach ( new \DirectoryIterator( $directory ) as $file ) {
			if ( $file->isDot() ) {
				continue;
			}
			$name = $file->getFilename();
			$child = $relative . $name;
			$path = 'wp-content/' . $kind . '/' . $child;
			if ( 'plugins' === $kind && '' === $relative && $name === basename( __DIR__ ) ) {
				continue;
			}
			// Some bundled themes ship their CSS lint settings alongside style.css.
			$stylelint_config = 'uploads' !== $kind && 1 === substr_count( $relative, '/' )
				&& in_array( $name, array( '.stylelintrc.json', '.stylelintrc-css.json', '.stylelintignore' ), true )
				&& ! $file->isLink() && $file->isFile();
			if ( $stylelint_config || in_array( $name, array( 'web.config', '.htaccess', '.DS_Store', '.git', '.github', '.svn', '.gitignore', '.gitattributes', '.editorconfig', '.distignore', '.nvmrc' ), true ) ) {
				$this->warn( 'Hidden files, repository metadata and server configuration are excluded. Recreate any required server rules on the destination.' );
				continue;
			}
			if ( '.' === $name[0] || preg_match( '~[\x00-\x1f\x7f:\\\\]~', $name ) || $file->isLink() || preg_match( '/^(?:wp-config\.php|php\.ini)$|\.(?:sql|sqlite3?|pem|key)$/iD', $name ) ) {
				fail_export( sprintf(
					/* translators: %s: Path in the migration package. */
					__( 'Review %s: linked files, unsafe names, private keys, configuration and database backups cannot be included.', 'migrate-to-monpress' ),
					$path
				) );
			}
			if ( 'uploads' === $kind && preg_match( '/\.(?:php\d*|phtml|phar|phps|pht|pgif|shtml|cgi|pl|py|html?|js|svg)(?:\.|$)/i', $name ) && ( 'index.php' !== $name || $file->isDir() ) ) {
				fail_export( sprintf(
					/* translators: %s: Path in the migration package. */
					__( 'Review %s: executable or active content is not supported in uploads.', 'migrate-to-monpress' ),
					$path
				) );
			}
			if ( $file->isDir() ) {
				if ( '' === $relative && 'uploads' !== $kind && ! preg_match( '/^[a-z0-9][a-z0-9._-]*$/iD', $name ) ) {
					fail_export( sprintf(
						/* translators: %s: Path in the migration package. */
						__( 'Extension folder %s needs a portable folder name.', 'migrate-to-monpress' ),
						$path
					) );
				}
				$inventory = array_merge( $inventory, $this->files( $file->getPathname(), $kind, $child . '/' ) );
				continue;
			}
			if ( ! $file->isFile() || ! $file->isReadable() ) {
				fail_export( sprintf(
					/* translators: %s: Path in the migration package. */
					__( 'Could not read %s.', 'migrate-to-monpress' ),
					$path
				) );
			}
			if ( 'uploads' === $kind ) {
				if ( $this->blank_index( $file ) ) {
					$this->warn( 'Blank upload-directory index placeholders are excluded.' );
					continue;
				}
				$extension = strtolower( pathinfo( $name, PATHINFO_EXTENSION ) );
				if ( ! in_array( $extension, explode( ' ', self::UPLOAD_TYPES ), true ) ) {
					fail_export( sprintf(
						/* translators: %s: Path in the migration package. */
						__( 'Review %s: this upload type is outside the portable media allowlist. Move or handle it separately before retrying.', 'migrate-to-monpress' ),
						$path
					) );
				}
			} elseif ( '' === $relative ) {
				if ( $this->blank_index( $file ) ) {
					continue;
				}
				if ( 'plugins' !== $kind || 'index.php' === strtolower( $name ) || ! preg_match( '/^[a-z0-9][a-z0-9._-]*\.php$/iD', $name ) ) {
					fail_export( sprintf(
						/* translators: %s: Path in the migration package. */
						__( 'Review %s: only standalone PHP plugins are supported outside an extension directory.', 'migrate-to-monpress' ),
						$path
					) );
				}
			}
			$actual = $file->getPathname();
			$inventory[] = $this->entry( $path, static function ( $append ) use ( $actual, $path ) {
				try {
					$handle = new \SplFileObject( $actual, 'rb' );
				} catch ( \RuntimeException $error ) {
					fail_export( sprintf(
						/* translators: %s: Path in the migration package. */
						__( 'Could not open %s.', 'migrate-to-monpress' ),
						$path
					) );
				}
				try {
					$before = $handle->fstat();
					$read = 0;
					while ( ! $handle->eof() ) {
						$block = $handle->fread( 65536 );
						if ( false === $block || ( '' === $block && ! $handle->eof() ) ) {
							fail_export( sprintf(
								/* translators: %s: Path in the migration package. */
								__( 'Could not finish reading %s.', 'migrate-to-monpress' ),
								$path
							) );
						}
						$append( $block );
						$read += strlen( $block );
					}
					$after = $handle->fstat();
					if ( $before['mtime'] !== $after['mtime'] || $read !== $before['size'] || $read !== $after['size'] ) {
						fail_export( sprintf(
							/* translators: %s: Path in the migration package. */
							__( 'File %s changed during the snapshot. Pause edits and retry.', 'migrate-to-monpress' ),
							$path
						) );
					}
				} finally {
					unset( $handle );
				}
			} );
		}
		return $inventory;
	}

	public function build( $wpdb ) {
		if ( is_multisite() ) {
			fail_export( __( 'Only single-site WordPress installations can be exported.', 'migrate-to-monpress' ) );
		}
		global $wp_version, $wp_theme_directories;
		$uploads = wp_get_upload_dir();
		foreach ( (array) $wp_theme_directories as $directory ) {
			if ( realpath( $directory ) !== realpath( WP_CONTENT_DIR . '/themes' ) ) {
				fail_export( __( 'A theme directory outside wp-content/themes requires a separate migration.', 'migrate-to-monpress' ) );
			}
		}
		if ( realpath( WP_PLUGIN_DIR ) !== realpath( WP_CONTENT_DIR . '/plugins' ) ) {
			$this->warn( 'Custom plugin directories are restored to wp-content/plugins. Review hard-coded paths in your plugins.' );
		}
		if ( ! wp_is_stream( $uploads['basedir'] ) && wp_normalize_path( $uploads['basedir'] ) !== wp_normalize_path( WP_CONTENT_DIR . '/uploads' ) ) {
			fail_export( __( 'Custom local upload roots need a separate URL mapping. Move media to the standard wp-content/uploads location or external storage before exporting.', 'migrate-to-monpress' ) );
		}
		$tables = ( new Database( $wpdb ) )->snapshot( $this );
		$files = array_merge( $this->files( WP_PLUGIN_DIR, 'plugins' ), $this->files( WP_CONTENT_DIR . '/themes', 'themes' ) );
		if ( wp_is_stream( $uploads['basedir'] ) ) {
			$this->warn( 'Media managed by an external stream provider was not downloaded. Preserve access to that provider and verify attachment URLs in the preview.' );
		} elseif ( is_dir( $uploads['basedir'] ) ) {
			// upload_path is editable in the database. Never let it turn an export into a host filesystem read.
			$content = realpath( WP_CONTENT_DIR );
			$media = realpath( $uploads['basedir'] );
			if ( ! $content || ! $media || 0 !== strpos( $media, $content . DIRECTORY_SEPARATOR ) ) {
				fail_export( __( 'The uploads directory must be inside wp-content. Move external storage separately.', 'migrate-to-monpress' ) );
			}
			$files = array_merge( $files, $this->files( $uploads['basedir'], 'uploads' ) );
		} elseif ( $uploads['error'] || ! empty( get_option( 'upload_path' ) ) ) {
			fail_export( __( 'The configured uploads directory cannot be read. Mount the original files or verify the storage configuration before exporting.', 'migrate-to-monpress' ) );
		}
		if ( defined( 'WPMU_PLUGIN_DIR' ) && is_dir( WPMU_PLUGIN_DIR ) && glob( WPMU_PLUGIN_DIR . '/*.php' ) ) {
			fail_export( __( 'The source has must-use plugins. Review and move their behavior explicitly before exporting.', 'migrate-to-monpress' ) );
		}
		foreach ( array( 'db.php', 'object-cache.php', 'advanced-cache.php', 'sunrise.php' ) as $dropin ) {
			if ( is_file( WP_CONTENT_DIR . '/' . $dropin ) ) {
				$this->warn( "Host-specific wp-content/{$dropin} is excluded. Review its function before cutover." );
			}
		}
		$this->warn( 'Only visible tables with this site’s WordPress prefix are included. Ask the source database administrator to confirm the account can see every required table and trigger. Server plugins, scheduled database events, stored routines, and external databases require a separate migration.' );
		$this->warn( 'WordPress core, server configuration, sessions, password-reset links, application passwords, and transient caches are excluded. Review plugin credentials and external services before going live.' );
		$manifest = array(
			'format' => 'monpress-migration', 'version' => 1,
			'source' => array( 'home' => get_option( 'home' ), 'siteurl' => get_option( 'siteurl' ), 'tablePrefix' => $wpdb->prefix, 'wordpressVersion' => $wp_version ),
			'tables' => $tables, 'files' => $files, 'warnings' => array_keys( $this->warnings ),
		);
		$this->entry( 'migration.json', static function ( $append ) use ( $manifest ) {
			$append( json_encode( $manifest, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE ) );
		} );
		if ( ! $this->archive->close() ) {
			fail_export( __( 'Could not finish the ZIP. Check temporary disk space.', 'migrate-to-monpress' ) );
		}
		$this->archive = null;
		$path = $this->folder . '/package.zip';
		if ( filesize( $path ) > self::ZIP_LIMIT ) {
			fail_export( __( 'The compressed snapshot exceeds the 24 MiB migration limit. Move large media separately before retrying.', 'migrate-to-monpress' ) );
		}
		return $path;
	}
}
