<?php
/**
 * Restore the database from a single-site MonPress migration package.
 * Called only by the authenticated operator on a fresh private destination. The caller
 * publishes the verified DB and files together; nothing here writes to the live DB.
 * License: GPL-2.0-or-later
 */

function monpress_migration_id($name) {
    if (!is_string($name) || !preg_match('/^[A-Za-z0-9_]{1,64}$/D', $name)) {
        throw new RuntimeException('Unsupported database identifier. Use letters, numbers and underscores.');
    }
    return "`$name`";
}

function monpress_migration_url($url) {
    if (!is_string($url) || strlen($url) > 2048 || preg_match('/[\x00-\x20\\\\?#]/', $url)) {
        throw new RuntimeException('Invalid WordPress site URL.');
    }
    $parts = parse_url($url);
    if (!$parts || !in_array($parts['scheme'] ?? '', ['http', 'https'], true) || empty($parts['host'])
        || isset($parts['user']) || isset($parts['pass'])) {
        throw new RuntimeException('Invalid WordPress site URL.');
    }
    return rtrim($url, '/');
}

/** Rewrite complete URL roots in prose/HTML and JSON while leaving other origins and sibling mounts alone. */
function monpress_migration_url_map($source, $destination) {
    $roots = [];
    foreach (['siteurl', 'home'] as $key) {
        $url = monpress_migration_url($source[$key] ?? null);
        $roots[$url] = $destination;
        $roots[str_replace('/', '\\/', $url)] = str_replace('/', '\\/', $destination);
    }
    uksort($roots, static fn($a, $b) => strlen($b) <=> strlen($a));
    $pattern = '~(?:' . implode('|', array_map(static fn($s) => preg_quote($s, '~'), array_keys($roots)))
        . ')(?=$|/|\\\\/|[?#\s"\'<>\)\],}])~';
    return [$roots, $pattern];
}

function monpress_migration_replace($value, $map) {
    return preg_replace_callback($map[1], static fn($m) => $map[0][$m[0]], $value);
}

/**
 * PHP serialization stores byte lengths. Walk the serialization grammar without constructing
 * PHP objects or resolving references. WordPress widgets sometimes serialize an option twice.
 */
function monpress_migration_serialized_token($input, &$offset, $depth, $map, $plainArrays) {
    if ($depth > 48) {
        throw new RuntimeException('Serialized data exceeds the migration nesting limit.');
    }
    if (preg_match('~\G(?:N;|[ibdrR]:[0-9EINFAe.+-]+;)~', $input, $m, 0, $offset)) {
        if ($plainArrays && str_contains('rR', $m[0][0])) {
            throw new RuntimeException('Unexpected reference in a WordPress configuration option.');
        }
        $offset += strlen($m[0]);
        return $m[0];
    }
    if (preg_match('~\Gs:([0-9]{1,9}):"~', $input, $m, 0, $offset)) {
        $length = (int) $m[1];
        $offset += strlen($m[0]);
        $value = substr($input, $offset, $length);
        $offset += $length;
        if (substr($input, $offset, 2) !== '";') {
            throw new RuntimeException('Invalid string length in serialized WordPress data.');
        }
        $offset += 2;
        if ($map !== null) {
            $value = monpress_migration_rewrite($value, $map, $depth + 1);
        }
        return 's:' . strlen($value) . ':"' . $value . '";';
    }
    if (preg_match('~\Ga:([0-9]{1,9}):\{~', $input, $m, 0, $offset)
        || (!$plainArrays && preg_match('~\GO:([0-9]{1,4}):"([A-Za-z0-9_\\\\]+)":([0-9]{1,9}):\{~', $input, $m, 0, $offset)
            && (int) $m[1] === strlen($m[2]))) {
        $count = (int) ($m[3] ?? $m[1]);
        $result = $m[0];
        $offset += strlen($result);
        // Each key/value pair occupies at least four bytes even before its contents.
        if ($count > intdiv(strlen($input) - $offset, 4)) {
            throw new RuntimeException('Invalid serialized collection size.');
        }
        for ($i = 0; $i < $count * 2; ++$i) {
            $result .= monpress_migration_serialized_token($input, $offset, $depth + 1, $map, $plainArrays);
        }
        if (($input[$offset] ?? null) !== '}') {
            throw new RuntimeException('Invalid serialized collection.');
        }
        ++$offset;
        return $result . '}';
    }
    throw new RuntimeException('Unsupported serialized data. Convert the affected option or metadata before migrating.');
}

function monpress_migration_rewrite($value, $map, $depth = 0) {
    // Keep uninterpreted data byte-for-byte when there is no URL to rewrite.
    if (!preg_match($map[1], $value)) {
        return $value;
    }
    if (!preg_match('/^(?:[aOCsCE]:[0-9]+:)/', $value)) {
        return monpress_migration_replace($value, $map);
    }
    $offset = 0;
    $result = monpress_migration_serialized_token($value, $offset, $depth, $map, false);
    if ($offset !== strlen($value)) {
        throw new RuntimeException('Trailing data in serialized WordPress value.');
    }
    return $result;
}

/** Permit only arrays of plain scalar values when reading roles and plugin settings. */
function monpress_migration_array($value) {
    if (!is_string($value) || !str_starts_with($value, 'a:')) {
        throw new RuntimeException('Expected a serialized array in WordPress configuration.');
    }
    $offset = 0;
    monpress_migration_serialized_token($value, $offset, 0, null, true);
    if ($offset !== strlen($value)) {
        throw new RuntimeException('Malformed WordPress configuration array.');
    }
    $array = @unserialize($value, ['allowed_classes' => false, 'max_depth' => 64]);
    if (!is_array($array)) {
        throw new RuntimeException('Malformed WordPress configuration array.');
    }
    return $array;
}

function monpress_migration_type($type) {
    $number = '(?:tinyint|smallint|mediumint|int|integer|bigint|float|double|real|decimal|numeric)(?:\([0-9]{1,3}(?:,[0-9]{1,2})?\))?(?: unsigned)?';
    $string = '(?:(?:var)?char|(?:var)?binary)\([0-9]{1,5}\)';
    $other = '(?:(?:tiny|medium|long)?(?:text|blob)|date|datetime|time|timestamp|year(?:\(4\))?|json)';
    if (!is_string($type) || !preg_match("/^(?:$number|$string|$other)$/iD", $type)) {
        throw new RuntimeException('Unsupported MySQL column type.');
    }
    if (preg_match('/^(?:decimal|numeric)\(([0-9]+)(?:,[0-9]+)?\)/i', $type, $m) && (int) $m[1] > 15) {
        throw new RuntimeException('Exact decimals above 15 digits cannot be represented by the SQLite driver.');
    }
    return strtolower($type);
}

/** Build DDL from typed, validated metadata. The package contains no executable SQL. */
function monpress_migration_create_table($driver, $tableName, $table) {
    if (!is_array($table['columns'] ?? null) || !array_is_list($table['columns'])
        || !$table['columns'] || count($table['columns']) > 256 || !is_array($table['indexes'] ?? null)
        || !array_is_list($table['indexes']) || count($table['indexes']) > 64) {
        throw new RuntimeException('Unsupported number of columns or indexes.');
    }
    $definitions = [];
    $columns = [];
    $auto = null;
    foreach ($table['columns'] as $column) {
        $name = $column['name'] ?? null;
        $quoted = monpress_migration_id($name);
        $type = monpress_migration_type($column['type'] ?? null);
        if (isset($columns[strtolower($name)]) || !is_bool($column['nullable'] ?? null)
            || !is_bool($column['autoIncrement'] ?? null) || !array_key_exists('default', $column)) {
            throw new RuntimeException('Invalid column definition.');
        }
        $columns[strtolower($name)] = true;
        $definition = "$quoted $type" . ($column['nullable'] ? ' NULL' : ' NOT NULL');
        if ($column['default'] !== null) {
            if (!is_string($column['default']) || strlen($column['default']) > 8192 || str_contains($column['default'], "\0")) {
                throw new RuntimeException('Unsupported column default.');
            }
            $definition .= ' DEFAULT ' . $driver->quote($column['default']);
        }
        if ($column['autoIncrement']) {
            if ($auto !== null) {
                throw new RuntimeException('Multiple auto-increment columns.');
            }
            $auto = $name;
            $definition .= ' AUTO_INCREMENT';
        }
        $definitions[] = $definition;
    }
    $seen = [];
    foreach ($table['indexes'] as $index) {
        $name = $index['name'] ?? null;
        $quoted = monpress_migration_id($name);
        if (isset($seen[strtolower($name)]) || !is_bool($index['primary'] ?? null) || !is_bool($index['unique'] ?? null)
            || !is_array($index['columns'] ?? null) || !array_is_list($index['columns']) || !$index['columns']
            || count($index['columns']) > 16 || (strtoupper($name) === 'PRIMARY') !== $index['primary']
            || ($index['primary'] && !$index['unique'])) {
            throw new RuntimeException('Invalid index definition.');
        }
        $seen[strtolower($name)] = true;
        $parts = [];
        $lengths = $index['lengths'] ?? array_fill(0, count($index['columns']), null);
        if (!is_array($lengths) || !array_is_list($lengths) || count($lengths) !== count($index['columns'])) {
            throw new RuntimeException('Invalid index prefix lengths.');
        }
        foreach ($index['columns'] as $i => $column) {
            $part = monpress_migration_id($column);
            if (!isset($columns[strtolower($column)])) {
                throw new RuntimeException('Index references a missing column.');
            }
            $length = $lengths[$i];
            if ($length !== null) {
                if (!is_int($length) || $length < 1 || $length > 65535 || $index['unique']) {
                    throw new RuntimeException('Unsupported unique or invalid index prefix.');
                }
                $part .= "($length)";
            }
            $parts[] = $part;
        }
        $kind = $index['primary'] ? 'PRIMARY KEY' : (($index['unique'] ? 'UNIQUE ' : '') . "KEY $quoted");
        $definitions[] = $kind . ' (' . implode(', ', $parts) . ')';
    }
    $driver->exec('CREATE TABLE ' . monpress_migration_id($tableName) . ' (' . implode(', ', $definitions) . ')');
    return $auto;
}

/** Adjust only installation-bound data. External CDN URLs, post GUIDs and password hashes are preserved. */
function monpress_migration_row($row, $suffix, $sourcePrefix, $targetPrefix, $destination, $map) {
    if ($suffix === 'options') {
        $key = $row['option_name'];
        if (str_starts_with($key, '_transient_') || str_starts_with($key, '_site_transient_') || $key === 'rewrite_rules') {
            return null;
        }
        if ($key === $sourcePrefix . 'user_roles') {
            $row['option_name'] = $targetPrefix . 'user_roles';
        }
        if ($key === 'home' || $key === 'siteurl') {
            $row['option_value'] = $destination;
            return $row;
        }
        if ($key === 'upload_path') {
            // The exporter archives local media relative to WordPress's configured uploads directory.
            $row['option_value'] = '';
            return $row;
        }
    } elseif ($suffix === 'usermeta') {
        $key = $row['meta_key'];
        if (is_string($key) && in_array(strtolower($key), ['session_tokens', '_application_passwords'], true)) {
            return null;
        }
        if (is_string($key) && str_starts_with($key, $sourcePrefix)) {
            $row['meta_key'] = $targetPrefix . substr($key, strlen($sourcePrefix));
        }
    } elseif ($suffix === 'users') {
        $row['user_activation_key'] = '';
    }
    foreach ($row as $name => $value) {
        if (!is_string($value)
            || ($suffix === 'posts' && $name === 'guid')
            || ($suffix === 'users' && in_array($name, ['user_pass', 'user_login', 'user_email'], true))) {
            continue;
        }
        $row[$name] = monpress_migration_rewrite($value, $map);
    }
    return $row;
}

function monpress_migration_import_rows($sqlite, $directory, $table, $suffix, $sourcePrefix, $targetPrefix, $destination, $map) {
    $name = $table['name'];
    if ($table['rowsFile'] !== 'data/' . $name . '.ndjson'
        || !is_int($table['rowCount']) || $table['rowCount'] < 0) {
        throw new RuntimeException('Invalid table row file or count.');
    }
    $file = $directory . '/' . $table['rowsFile'];
    if (!is_file($file) || filesize($file) > 8 * 1024 * 1024) {
        throw new RuntimeException('Missing or oversized table row file.');
    }
    $handle = fopen($file, 'rb');
    if (!$handle) {
        throw new RuntimeException('Could not read table data.');
    }
    $names = array_column($table['columns'], 'name');
    $binary = [];
    foreach ($table['columns'] as $column) {
        if (preg_match('/(?:blob|binary)/i', $column['type'])) {
            $binary[$column['name']] = true;
        }
    }
    $insert = $sqlite->prepare('INSERT INTO ' . monpress_migration_id($targetPrefix . $suffix)
        . ' (' . implode(', ', array_map('monpress_migration_id', $names)) . ') VALUES ('
        . implode(',', array_fill(0, count($names), '?')) . ')');
    $seen = 0;
    $inserted = 0;
    try {
        while (($line = fgets($handle)) !== false) {
            ++$seen;
            $values = json_decode($line, true, 10, JSON_THROW_ON_ERROR);
            if (!is_array($values) || !array_is_list($values) || count($values) !== count($names) || $seen > $table['rowCount']) {
                throw new RuntimeException('Row shape or count does not match its table.');
            }
            $row = array_combine($names, $values);
            foreach ($row as $column => $value) {
                if (isset($binary[$column]) && $value !== null) {
                    if (!is_array($value) || array_keys($value) !== ['base64'] || !is_string($value['base64'])
                        || base64_decode($value['base64'], true) === false) {
                        throw new RuntimeException('Invalid binary database value.');
                    }
                } elseif ($value !== null && !is_string($value)) {
                    throw new RuntimeException('Invalid database value.');
                }
            }
            $row = monpress_migration_row($row, $suffix, $sourcePrefix, $targetPrefix, $destination, $map);
            if ($row === null) {
                continue;
            }
            foreach ($names as $i => $column) {
                $value = $row[$column];
                if (is_array($value)) {
                    $insert->bindValue($i + 1, base64_decode($value['base64'], true), PDO::PARAM_LOB);
                } else {
                    $insert->bindValue($i + 1, $value, $value === null ? PDO::PARAM_NULL : PDO::PARAM_STR);
                }
            }
            $insert->execute();
            ++$inserted;
        }
        if (!feof($handle) || $seen !== $table['rowCount']) {
            throw new RuntimeException('Table rows are incomplete.');
        }
    } finally {
        fclose($handle);
    }
    return $inserted;
}

/** Preserve the next ID even when the highest inserted record was deleted on the source. */
function monpress_migration_restore_sequence($sqlite, $name, $auto, $next) {
    if ($next === null) {
        return;
    }
    if ($auto === null || !is_string($next) || !preg_match('/^[1-9][0-9]{0,18}$/D', $next)
        || (string) (int) $next !== $next) {
        throw new RuntimeException('Auto-increment counter exceeds SQLite integer precision.');
    }
    $counter = (int) $next - 1;
    $existing = $sqlite->prepare('SELECT seq FROM sqlite_sequence WHERE name = ?');
    $existing->execute([$name]);
    $sequence = $existing->fetchColumn();
    if ($sequence === false) {
        $sqlite->prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, CAST(? AS INTEGER))')->execute([$name, $counter]);
    } elseif ($sequence < $counter) {
        $sqlite->prepare('UPDATE sqlite_sequence SET seq = CAST(? AS INTEGER) WHERE name = ?')->execute([$counter, $name]);
    }
}

function monpress_migration_validate_site($sqlite, $prefix, $dbVersion, $requiredAdminLogin, $destination) {
    $options = monpress_migration_id($prefix . 'options');
    $option = $sqlite->prepare("SELECT option_value FROM $options WHERE option_name = ?");
    $get = static function ($key) use ($option) {
        $option->execute([$key]);
        return $option->fetchColumn();
    };
    $sourceVersion = $get('db_version');
    if ((string) $sourceVersion !== (string) $dbVersion) {
        throw new RuntimeException('The WordPress database versions differ. Choose a destination with the same schema, or update an older source copy and export again.');
    }
    if ($get('siteurl') !== $destination || $get('home') !== $destination) {
        throw new RuntimeException('Missing WordPress site URL options.');
    }
    $layout = [];
    foreach (['template', 'stylesheet'] as $key) {
        $slug = $get($key);
        if (!is_string($slug) || !preg_match('/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/D', $slug)) {
            throw new RuntimeException("Missing or unsupported WordPress $key.");
        }
        $layout[$key] = $slug;
    }
    $plugins = monpress_migration_array($get('active_plugins'));
    if (!array_is_list($plugins)) {
        throw new RuntimeException('Invalid active plugin list.');
    }
    foreach ($plugins as $plugin) {
        if (!is_string($plugin) || !preg_match('~^[A-Za-z0-9][A-Za-z0-9_.-]*(?:/[A-Za-z0-9][A-Za-z0-9_.-]*)*\.php$~iD', $plugin)
            || str_starts_with(strtolower($plugin), 'migrate-to-monpress/')) {
            throw new RuntimeException('Unsupported entry in the active plugin list.');
        }
    }
    $roles = monpress_migration_array($get($prefix . 'user_roles'));
    if (empty($roles['administrator']['capabilities']['manage_options'])) {
        throw new RuntimeException('The source has no usable WordPress administrator role.');
    }
    $users = monpress_migration_id($prefix . 'users');
    $usermeta = monpress_migration_id($prefix . 'usermeta');
    $members = $sqlite->prepare("SELECT u.ID, u.user_login, m.meta_value FROM $users AS u JOIN $usermeta AS m ON u.ID=m.user_id WHERE m.meta_key=?");
    $members->execute([$prefix . 'capabilities']);
    $administrators = [];
    $ownerPresent = ($requiredAdminLogin === null);
    while (($member = $members->fetch(PDO::FETCH_ASSOC)) !== false) {
        $caps = monpress_migration_array($member['meta_value']);
        if (empty($caps['administrator']) || (array_key_exists('manage_options', $caps) && !$caps['manage_options'])) {
            continue;
        }
        $administrators[$member['ID']] = true;
        if ($requiredAdminLogin !== null && strcasecmp($member['user_login'], $requiredAdminLogin) === 0) {
            $ownerPresent = true;
        }
    }
    if (!$administrators || !$ownerPresent) {
        throw new RuntimeException('A WordPress administrator matching the destination sign-in policy is required.');
    }
    $posts = monpress_migration_id($prefix . 'posts');
    $content = ['post' => 0, 'page' => 0, 'attachment' => 0];
    foreach ($sqlite->query("SELECT post_type, COUNT(*) AS total FROM $posts WHERE post_type IN ('post','page','attachment') GROUP BY post_type") as $row) {
        $content[$row['post_type']] = (int) $row['total'];
    }
    return $layout + [
        'administrators' => count($administrators), 'activePlugins' => $plugins,
        'content' => ['posts' => $content['post'], 'pages' => $content['page'], 'attachments' => $content['attachment'],
            'users' => (int) $sqlite->query("SELECT COUNT(*) FROM $users")->fetchColumn()],
    ];
}

/** WordPress, its identity lookup and its metadata APIs depend on these columns and unique keys. */
function monpress_migration_core_schema($wpdb, $table, $targetName) {
    $quoted = monpress_migration_id($targetName);
    $required = $wpdb->get_col("SHOW COLUMNS FROM $quoted");
    $provided = array_column($table['columns'] ?? [], 'name');
    if (!$required || array_diff($required, $provided)) {
        throw new RuntimeException("Core table $targetName is missing required WordPress columns.");
    }
    $expected = [];
    foreach ($wpdb->get_results("SHOW INDEX FROM $quoted", ARRAY_A) as $index) {
        if (!(int) $index['Non_unique']) {
            $expected[$index['Key_name']][(int) $index['Seq_in_index']] = $index['Column_name'];
        }
    }
    $actual = [];
    foreach ($table['indexes'] ?? [] as $index) {
        if (($index['unique'] ?? false) === true) {
            $actual[$index['name']] = $index['columns'];
        }
    }
    foreach ($expected as $key => $columns) {
        ksort($columns);
        $match = $key === 'PRIMARY'
            ? ($actual['PRIMARY'] ?? null) === array_values($columns)
            : in_array(array_values($columns), $actual, true);
        if (!$match) {
            throw new RuntimeException("Core table $targetName is missing a required unique key.");
        }
    }
}

/**
 * Run after loading the destination's trusted WordPress SQLite drop-in with SHORTINIT.
 * The output path and package directory are chosen by the engine and must be outside the document root.
 * Set $releaseRows only for the engine's disposable scratch directory so MEMFS releases each input after use.
 */
function monpress_import_database($directory, $output, $destinationHome, $requiredAdminLogin = null, $releaseRows = false) {
    global $wpdb, $wp_db_version;
    $destination = monpress_migration_url($destinationHome);
    $manifestPath = $directory . '/migration.json';
    if (!is_file($manifestPath) || filesize($manifestPath) > 1048576) {
        throw new RuntimeException('Migration manifest is missing or too large.');
    }
    $manifest = json_decode(file_get_contents($manifestPath), true, 32, JSON_THROW_ON_ERROR);
    if (($manifest['format'] ?? '') !== 'monpress-migration' || ($manifest['version'] ?? null) !== 1
        || !is_array($manifest['tables'] ?? null) || !array_is_list($manifest['tables'])
        || !$manifest['tables'] || count($manifest['tables']) > 256) {
        throw new RuntimeException('Unsupported migration package or number of tables.');
    }
    $source = $manifest['source'];
    $sourcePrefix = $source['tablePrefix'];
    $targetPrefix = $wpdb->prefix;
    monpress_migration_id($sourcePrefix);
    monpress_migration_id($targetPrefix);
    $map = monpress_migration_url_map($source, $destination);
    if (!$wpdb instanceof WP_SQLite_DB || !$wp_db_version) {
        throw new RuntimeException('The destination must use the MonPress WordPress SQLite driver.');
    }
    $core = $wpdb->tables('all', false);
    // Reserve the output path exclusively. A failed or retried import cannot alter its predecessor.
    $reserved = @fopen($output, 'xb');
    if (!$reserved) {
        throw new RuntimeException('A new empty destination database path is required.');
    }
    fclose($reserved);
    try {
        $driver = new WP_MySQL_On_SQLite('mysql-on-sqlite:path=' . str_replace(';', ';;', $output)
            . ';dbname=' . str_replace(';', ';;', DB_NAME), null, null, ['sqlite_journal_mode' => 'DELETE']);
        $sqlite = $driver->get_sqlite_pdo();
        // Repeated large indexed values must not make an unbounded temporary database in workerd.
        $pageSize = (int) $sqlite->query('PRAGMA page_size')->fetchColumn();
        $sqlite->exec('PRAGMA max_page_count = ' . intdiv(64 * 1024 * 1024, $pageSize));
        $seen = [];
        $counts = [];
        $rows = 0;
        foreach ($manifest['tables'] as $table) {
            $name = $table['name'] ?? null;
            monpress_migration_id($name);
            $suffix = substr($name, strlen($sourcePrefix));
            if (!str_starts_with($name, $sourcePrefix) || !$suffix || isset($seen[strtolower($suffix)])) {
                throw new RuntimeException('Table names must be unique and belong to the source WordPress prefix.');
            }
            $seen[strtolower($suffix)] = true;
            $targetName = $targetPrefix . $suffix;
            if (in_array(strtolower($suffix), $core, true)) {
                if ($suffix !== strtolower($suffix)) {
                    throw new RuntimeException("Core table $name must use WordPress's canonical spelling.");
                }
                monpress_migration_core_schema($wpdb, $table, $targetName);
            }
            try {
                $auto = monpress_migration_create_table($driver, $targetName, $table);
                // Reuse one bound SQLite statement per table. The official driver's DDL above also
                // created the information_schema records used by SHOW queries and later exports.
                $sqlite->beginTransaction();
                $restored = monpress_migration_import_rows($sqlite, $directory, $table, $suffix, $sourcePrefix, $targetPrefix, $destination, $map);
                $rows += $restored;
                $counts[] = ['sourceTable' => $name, 'destinationTable' => $targetName,
                    'sourceRows' => $table['rowCount'], 'restoredRows' => $restored];
                monpress_migration_restore_sequence($sqlite, $targetName, $auto, $table['nextAutoIncrement'] ?? null);
                $sqlite->commit();
                if ($releaseRows && !unlink($directory . '/data/' . $name . '.ndjson')) {
                    throw new RuntimeException('Could not release the temporary table input.');
                }
            } catch (Throwable $error) {
                // SQLite/driver exceptions can include row values or SQL. Never return them to a client.
                $detail = get_class($error) === RuntimeException::class ? ' ' . $error->getMessage() : '';
                throw new RuntimeException("Could not restore table $name.$detail Check its schema, unique indexes and row data.");
            }
        }
        if (array_diff($core, array_keys($seen))) {
            throw new RuntimeException('The package is missing required WordPress tables.');
        }
        if ($sqlite->query('PRAGMA quick_check(1)')->fetchColumn() !== 'ok') {
            throw new RuntimeException('The restored SQLite database failed its integrity check.');
        }
        $site = monpress_migration_validate_site($sqlite, $targetPrefix, $wp_db_version, $requiredAdminLogin, $destination);
        return ['tables' => count($seen), 'rows' => $rows, 'tableCounts' => $counts] + $site;
    } catch (Throwable $error) {
        unset($sqlite, $driver);
        @unlink($output);
        @unlink($output . '-journal');
        throw $error;
    }
}
