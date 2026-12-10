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
			throw new \RuntimeException( 'Enable the PHP ZIP extension on the source host before exporting.' );
		}
		$temp = realpath( sys_get_temp_dir() );
		foreach ( array( ABSPATH, WP_CONTENT_DIR, $_SERVER['DOCUMENT_ROOT'] ?? '' ) as $web_root ) {
			if ( '' === $web_root ) {
				continue;
			}
			$root = realpath( $web_root );
			if ( ! $temp || ( $root && ( $root === $temp || 0 === strpos( $temp . DIRECTORY_SEPARATOR, rtrim( $root, DIRECTORY_SEPARATOR ) . DIRECTORY_SEPARATOR ) ) ) ) {
				throw new \RuntimeException( 'Configure a private system temporary directory outside the web root, then retry.' );
			}
		}
		$this->folder = $temp . DIRECTORY_SEPARATOR . 'monpress-' . bin2hex( random_bytes( 16 ) );
		if ( ! mkdir( $this->folder, 0700 ) ) {
			throw new \RuntimeException( 'Could not create a private temporary directory.' );
		}
		register_shutdown_function( array( $this, 'clean' ) );
		$this->archive = new \ZipArchive();
		if ( true !== $this->archive->open( $this->folder . '/package.zip', \ZipArchive::CREATE | \ZipArchive::EXCL ) ) {
			throw new \RuntimeException( 'Could not open a private temporary ZIP.' );
		}
	}

	public function clean() {
		if ( ! $this->folder ) {
			return;
		}
		// Release the libzip handle before unlinking its temporary files.
		$this->archive = null;
		foreach ( glob( $this->folder . '/*' ) ?: array() as $file ) {
			unlink( $file );
		}
		rmdir( $this->folder );
		$this->folder = null;
	}

	public function entry( $path, $write ) {
		$key = class_exists( '\Normalizer' ) ? \Normalizer::normalize( $path ) : $path;
		$key = function_exists( 'mb_strtolower' ) ? mb_strtolower( $key, 'UTF-8' ) : strtolower( $key );
		if ( isset( $this->paths[ $key ] ) || strlen( $path ) > 512 ) {
			throw new \RuntimeException( "Duplicate or excessively long migration path: {$path}." );
		}
		$this->paths[ $key ] = true;
		if ( ++$this->entries > 8192 ) {
			throw new \RuntimeException( 'The site exceeds the migration limit of 8192 archive entries.' );
		}
		$target = $this->folder . '/' . $this->entries;
		$stream = fopen( $target, 'xb' );
		if ( ! $stream ) {
			throw new \RuntimeException( 'Could not create a temporary snapshot file.' );
		}
		$hash = hash_init( 'sha256' );
		$size = 0;
		try {
			$write( function ( $block ) use ( $stream, $hash, $path, &$size ) {
				$length = strlen( $block );
				$size += $length;
				$this->bytes += $length;
				if ( $size > self::ENTRY_LIMIT || $this->bytes > self::EXPANDED_LIMIT || ( 'migration.json' === $path && $size > 1048576 ) ) {
					throw new \RuntimeException( "Migration limit exceeded at {$path}. Individual entries must fit in 8 MiB, the manifest in 1 MiB and the entire snapshot in 64 MiB." );
				}
				if ( $length !== fwrite( $stream, $block ) ) {
					throw new \RuntimeException( 'The temporary snapshot could not be written. Check available disk space.' );
				}
				hash_update( $hash, $block );
			} );
		} finally {
			fclose( $stream );
		}
		if ( ! $this->archive->addFile( $target, $path ) ) {
			throw new \RuntimeException( "Could not add {$path} to the ZIP." );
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
			throw new \RuntimeException( "The {$kind}/{$relative} directory is missing, unreadable or a symbolic link." );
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
			if ( in_array( $name, array( 'web.config', '.htaccess', '.DS_Store', '.git', '.github', '.svn', '.gitignore', '.gitattributes', '.editorconfig', '.distignore', '.nvmrc' ), true ) ) {
				$this->warn( 'Hidden files, repository metadata and server configuration are excluded. Recreate any required server rules on the destination.' );
				continue;
			}
			if ( '.' === $name[0] || preg_match( '~[\x00-\x1f\x7f:\\\\]~', $name ) || $file->isLink() || preg_match( '/^(?:wp-config\.php|php\.ini)$|\.(?:sql|sqlite3?|pem|key)$/iD', $name ) ) {
				throw new \RuntimeException( "Review {$path}: linked files, unsafe names, private keys, configuration and database backups cannot be included." );
			}
			if ( 'uploads' === $kind && preg_match( '/\.(?:php\d*|phtml|phar|phps|pht|pgif|shtml|cgi|pl|py|html?|js|svg)(?:\.|$)/i', $name ) && ( 'index.php' !== $name || $file->isDir() ) ) {
				throw new \RuntimeException( "Review {$path}: executable or active content is not supported in uploads." );
			}
			if ( $file->isDir() ) {
				if ( '' === $relative && 'uploads' !== $kind && ! preg_match( '/^[a-z0-9][a-z0-9._-]*$/iD', $name ) ) {
					throw new \RuntimeException( "Extension folder {$path} needs a portable folder name." );
				}
				$inventory = array_merge( $inventory, $this->files( $file->getPathname(), $kind, $child . '/' ) );
				continue;
			}
			if ( ! $file->isFile() || ! $file->isReadable() ) {
				throw new \RuntimeException( "Could not read {$path}." );
			}
			if ( 'uploads' === $kind ) {
				if ( $this->blank_index( $file ) ) {
					$this->warn( 'Blank upload-directory index placeholders are excluded.' );
					continue;
				}
				$extension = strtolower( pathinfo( $name, PATHINFO_EXTENSION ) );
				if ( ! in_array( $extension, explode( ' ', self::UPLOAD_TYPES ), true ) ) {
					throw new \RuntimeException( "Review {$path}: this upload type is outside the portable media allowlist. Move or handle it separately before retrying." );
				}
			} elseif ( '' === $relative ) {
				if ( $this->blank_index( $file ) ) {
					continue;
				}
				if ( 'plugins' !== $kind || 'index.php' === strtolower( $name ) || ! preg_match( '/^[a-z0-9][a-z0-9._-]*\.php$/iD', $name ) ) {
					throw new \RuntimeException( "Review {$path}: only standalone PHP plugins are supported outside an extension directory." );
				}
			}
			$actual = $file->getPathname();
			$inventory[] = $this->entry( $path, static function ( $append ) use ( $actual, $path ) {
				$handle = fopen( $actual, 'rb' );
				if ( ! $handle ) {
					throw new \RuntimeException( "Could not open {$path}." );
				}
				try {
					$before = fstat( $handle );
					$read = 0;
					while ( ! feof( $handle ) ) {
						$block = fread( $handle, 65536 );
						if ( false === $block || ( '' === $block && ! feof( $handle ) ) ) {
							throw new \RuntimeException( "Could not finish reading {$path}." );
						}
						$append( $block );
						$read += strlen( $block );
					}
					$after = fstat( $handle );
					if ( $before['mtime'] !== $after['mtime'] || $read !== $before['size'] || $read !== $after['size'] ) {
						throw new \RuntimeException( "File {$path} changed during the snapshot. Pause edits and retry." );
					}
				} finally {
					fclose( $handle );
				}
			} );
		}
		return $inventory;
	}

	public function build( $wpdb ) {
		if ( is_multisite() ) {
			throw new \RuntimeException( 'Only single-site WordPress installations can be exported.' );
		}
		global $wp_version, $wp_theme_directories;
		$uploads = wp_get_upload_dir();
		foreach ( (array) $wp_theme_directories as $directory ) {
			if ( realpath( $directory ) !== realpath( WP_CONTENT_DIR . '/themes' ) ) {
				throw new \RuntimeException( 'A theme directory outside wp-content/themes requires a separate migration.' );
			}
		}
		if ( realpath( WP_PLUGIN_DIR ) !== realpath( WP_CONTENT_DIR . '/plugins' ) ) {
			$this->warn( 'Custom plugin directories are restored to wp-content/plugins. Review hard-coded paths in your plugins.' );
		}
		if ( ! wp_is_stream( $uploads['basedir'] ) && wp_normalize_path( $uploads['basedir'] ) !== wp_normalize_path( WP_CONTENT_DIR . '/uploads' ) ) {
			throw new \RuntimeException( 'Custom local upload roots need a separate URL mapping. Move media to the standard wp-content/uploads location or external storage before exporting.' );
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
				throw new \RuntimeException( 'The uploads directory must be inside wp-content. Move external storage separately.' );
			}
			$files = array_merge( $files, $this->files( $uploads['basedir'], 'uploads' ) );
		} elseif ( $uploads['error'] || ! empty( get_option( 'upload_path' ) ) ) {
			throw new \RuntimeException( 'The configured uploads directory cannot be read. Mount the original files or verify the storage configuration before exporting.' );
		}
		if ( defined( 'WPMU_PLUGIN_DIR' ) && is_dir( WPMU_PLUGIN_DIR ) && glob( WPMU_PLUGIN_DIR . '/*.php' ) ) {
			throw new \RuntimeException( 'The source has must-use plugins. Review and move their behavior explicitly before exporting.' );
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
			throw new \RuntimeException( 'Could not finish the ZIP. Check temporary disk space.' );
		}
		$this->archive = null;
		$path = $this->folder . '/package.zip';
		if ( filesize( $path ) > self::ZIP_LIMIT ) {
			throw new \RuntimeException( 'The compressed snapshot exceeds the 24 MiB migration limit. Move large media separately before retrying.' );
		}
		return $path;
	}
}
