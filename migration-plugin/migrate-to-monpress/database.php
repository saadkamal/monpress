<?php
namespace MonPress\Migration;

defined( 'ABSPATH' ) || exit;

final class Database {
	private $db;
	private $prefix;

	public function __construct( $wpdb ) {
		if ( ! ( $wpdb->dbh instanceof \mysqli ) || ! preg_match( '/^[a-zA-Z0-9_]+$/D', $wpdb->prefix ) ) {
			throw new \RuntimeException( 'This exporter requires a single-site MySQL or MariaDB database using mysqli and a standard table prefix.' );
		}
		if ( $wpdb->users !== $wpdb->prefix . 'users' || $wpdb->usermeta !== $wpdb->prefix . 'usermeta' ) {
			throw new \RuntimeException( 'Shared or custom WordPress user tables need a separate migration.' );
		}
		$this->db = $wpdb->dbh;
		$this->prefix = $wpdb->prefix;
	}

	private function query( $sql, $stream = false ) {
		try {
			$result = $this->db->query( $sql, $stream ? MYSQLI_USE_RESULT : MYSQLI_STORE_RESULT );
		} catch ( \mysqli_sql_exception $error ) {
			$result = false;
		}
		if ( false === $result ) {
			throw new \RuntimeException( 'Could not read the database snapshot. Check database access and retry while schema changes are paused.' );
		}
		return $result;
	}

	private function rows( $sql ) {
		$result = $this->query( $sql );
		try {
			return $result->fetch_all( MYSQLI_ASSOC );
		} finally {
			$result->free();
		}
	}

	private static function identifier( $name ) {
		if ( ! is_string( $name ) || ! preg_match( '/^[a-zA-Z0-9_]{1,64}$/D', $name ) ) {
			throw new \RuntimeException( 'A database identifier uses characters outside the migration format.' );
		}
		return '`' . $name . '`';
	}

	private function literal( $value ) {
		// Use a hex string literal, independent of the server's SQL string-escape mode.
		return "X'" . bin2hex( $value ) . "'";
	}

	private function fields( $table ) {
		$columns = array();
		// MariaDB reports expression defaults as ordinary text in SHOW FULL COLUMNS.
		// Its information schema quotes literal strings, while preserving bare expressions.
		if ( false !== stripos( $this->db->server_info, 'mariadb' ) ) {
			$name = $this->literal( $table );
			$defaults = $this->rows( "SELECT COLUMN_NAME, COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME={$name}" );
			foreach ( $defaults as $entry ) {
				$value = $entry['COLUMN_DEFAULT'];
				if ( null !== $value && 'NULL' !== $value && ! is_numeric( $value ) && ! preg_match( "/^'(?:[^']|'')*'$/sD", $value ) ) {
					throw new \RuntimeException( "Expression default on {$table}.{$entry['COLUMN_NAME']} is not portable." );
				}
			}
		}
		$fields = $this->rows( 'SHOW FULL COLUMNS FROM ' . self::identifier( $table ) );
		if ( count( $fields ) > 256 ) {
			throw new \RuntimeException( "Table {$table} exceeds the limit of 256 columns." );
		}
		foreach ( $fields as $field ) {
			self::identifier( $field['Field'] );
			$type = strtolower( $field['Type'] );
			if ( ! preg_match( '/^(?:(?:tinyint|smallint|mediumint|int|integer|bigint|real|float|double|decimal|numeric)(?:\(\d+(?:,\d+)?\))?(?: unsigned)?|(?:tiny|medium|long)?(?:text|blob)|(?:var)?(?:char|binary)\(\d+\)|date|datetime|time|timestamp|year(?:\(4\))?|json)$/D', $type )
				|| ( preg_match( '/^(?:decimal|numeric)\((\d+),/', $type, $precision ) && (int) $precision[1] > 15 )
				|| ( null !== $field['Default'] && ( strlen( $field['Default'] ) > 8192 || false !== strpos( $field['Default'], "\0" ) ) )
				|| ! in_array( strtolower( $field['Extra'] ), array( '', 'auto_increment' ), true ) ) {
				throw new \RuntimeException( "Unsupported type, generated column or default at {$table}.{$field['Field']}. Review the plugin schema before moving." );
			}
			$columns[] = array(
				'name' => $field['Field'], 'type' => $type, 'nullable' => 'YES' === $field['Null'],
				'default' => $field['Default'], 'autoIncrement' => 'auto_increment' === strtolower( $field['Extra'] ),
			);
		}
		return $columns;
	}

	private function indexes( $table ) {
		$indexes = array();
		foreach ( $this->rows( 'SHOW INDEX FROM ' . self::identifier( $table ) ) as $row ) {
			$name = $row['Key_name'];
			$unique = '0' === (string) $row['Non_unique'];
			if ( 'BTREE' !== $row['Index_type'] || empty( $row['Column_name'] ) || 'D' === $row['Collation']
				|| ( $unique && null !== $row['Sub_part'] ) || 'NO' === ( $row['Visible'] ?? '' ) || 'YES' === ( $row['Ignored'] ?? '' ) ) {
				throw new \RuntimeException( "The {$table}.{$name} index requires a MySQL-specific feature. Review it before migrating." );
			}
			self::identifier( $name );
			if ( ! isset( $indexes[ $name ] ) ) {
				$indexes[ $name ] = array( 'name' => $name, 'columns' => array(), 'lengths' => array(), 'unique' => $unique, 'primary' => 'PRIMARY' === $name );
			}
			$i = (int) $row['Seq_in_index'] - 1;
			$indexes[ $name ]['columns'][ $i ] = $row['Column_name'];
			$indexes[ $name ]['lengths'][ $i ] = null === $row['Sub_part'] ? null : (int) $row['Sub_part'];
		}
		if ( count( $indexes ) > 64 ) {
			throw new \RuntimeException( "Table {$table} exceeds the limit of 64 indexes." );
		}
		foreach ( $indexes as &$index ) {
			if ( count( $index['columns'] ) > 16 ) {
				throw new \RuntimeException( "Index {$table}.{$index['name']} exceeds the limit of 16 columns." );
			}
			ksort( $index['columns'] );
			ksort( $index['lengths'] );
		}
		return array_values( $indexes );
	}

	private function filter_row( $table, $row ) {
		if ( $table === $this->prefix . 'usermeta' && in_array( strtolower( $row['meta_key'] ), array( 'session_tokens', '_application_passwords' ), true ) ) {
			return null;
		}
		if ( $table === $this->prefix . 'users' ) {
			$row['user_activation_key'] = '';
		}
		if ( $table === $this->prefix . 'options' ) {
			$key = $row['option_name'];
			if ( 0 === strpos( $key, '_transient_' ) || 0 === strpos( $key, '_site_transient_' ) ) {
				return null;
			}
			if ( 'active_plugins' === $key ) {
				// Only this core array is interpreted; never instantiate plugin objects.
				$plugins = unserialize( $row['option_value'], array( 'allowed_classes' => false ) );
				if ( ! is_array( $plugins ) || count( array_filter( $plugins, 'is_string' ) ) !== count( $plugins ) ) {
					throw new \RuntimeException( 'The active plugin list is invalid.' );
				}
				$row['option_value'] = serialize( array_values( array_diff( $plugins, array( plugin_basename( __DIR__ . '/migrate-to-monpress.php' ) ) ) ) );
			}
		}
		return $row;
	}

	private function table( $status, $package ) {
		$table = $status['Name'];
		$quoted = self::identifier( $table );
		if ( 'InnoDB' !== $status['Engine'] || ! empty( $status['Create_options'] ) && false !== stripos( $status['Create_options'], 'partitioned' ) ) {
			throw new \RuntimeException( "Table {$table} is a view, partitioned or uses a nontransactional engine. A consistent portable snapshot needs ordinary InnoDB tables." );
		}
		$name = $this->literal( $table );
		$constraints = $this->rows( "SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME={$name} AND CONSTRAINT_TYPE IN ('FOREIGN KEY','CHECK') LIMIT 1" );
		if ( $constraints || $this->rows( "SHOW TRIGGERS WHERE `Table`={$name}" ) ) {
			throw new \RuntimeException( "Table {$table} has constraints or triggers that require a plugin-specific migration." );
		}
		$columns = $this->fields( $table );
		$indexes = $this->indexes( $table );
		$path = 'data/' . $table . '.ndjson';
		$count = 0;
		$expected = $this->rows( 'SELECT COUNT(*) AS total FROM ' . $quoted )[0]['total'];
		$entry = $package->entry( $path, function ( $append ) use ( $quoted, $table, $columns, $expected, &$count ) {
			$read = 0;
			$result = $this->query( 'SELECT * FROM ' . $quoted, true );
			try {
				while ( $record = $result->fetch_assoc() ) {
					++$read;
					$row = $this->filter_row( $table, $record );
					if ( null === $row ) {
						continue;
					}
					$values = array();
					foreach ( $columns as $column ) {
						$value = $row[ $column['name'] ];
						if ( null !== $value ) {
							$value = preg_match( '/blob|binary/', $column['type'] ) ? array( 'base64' => base64_encode( $value ) ) : (string) $value;
						}
						$values[] = $value;
					}
					$append( json_encode( $values, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE ) . "\n" );
					++$count;
				}
			} finally {
				$result->free();
			}
			if ( (string) $expected !== (string) $read ) {
				throw new \RuntimeException( "Database rows changed or could not be read completely for {$table}. Pause edits and try again." );
			}
		} );
		return array( 'name' => $table, 'columns' => $columns, 'indexes' => $indexes, 'rowsFile' => $path,
			'rowCount' => $count, 'sha256' => $entry['sha256'], 'nextAutoIncrement' => null === $status['Auto_increment'] ? null : (string) $status['Auto_increment'] );
	}

	public function snapshot( $package ) {
		$this->query( 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ' );
		$this->query( 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY' );
		try {
			$tables = array();
			// Compare a literal prefix, without interpreting WordPress underscores as LIKE wildcards.
			$length = strlen( $this->prefix );
			$prefix = $this->literal( $this->prefix );
			$status = $this->rows( "SHOW TABLE STATUS WHERE LEFT(Name, {$length})={$prefix}" );
			if ( ! $status || count( $status ) > 256 ) {
				throw new \RuntimeException( 'A migration package supports between 1 and 256 WordPress tables.' );
			}
			$names = array_column( $status, 'Name' );
			foreach ( $names as $name ) {
				if ( $name !== $this->prefix . 'options' && substr( $name, -7 ) === 'options' && in_array( substr( $name, 0, -7 ) . 'posts', $names, true ) ) {
					throw new \RuntimeException( 'A second WordPress installation shares this table prefix. Isolate the source database before exporting.' );
				}
			}
			foreach ( $status as $info ) {
				$tables[] = $this->table( $info, $package );
			}
			return $tables;
		} finally {
			$this->query( 'ROLLBACK' );
		}
	}
}
