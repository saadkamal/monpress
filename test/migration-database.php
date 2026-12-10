<?php
/**
 * php test/migration-database.php
 * Optional integration: append /path/to/fresh/wordpress/wp-load.php /path/to/unpacked/migration-package .
 * The destination uses the WordPress SQLite Database Integration drop-in. Tests only write temporary DBs.
 */
require_once dirname(__DIR__) . '/src/php/import.php';

function migration_expect($ok, $message) {
    if (!$ok) {
        throw new RuntimeException($message);
    }
}
function migration_rejects($work, $message) {
    try {
        $work();
    } catch (Throwable $e) {
        return;
    }
    throw new RuntimeException($message);
}

$source = ['home' => 'https://old.example/news', 'siteurl' => 'https://old.example/news/wordpress'];
$destination = 'https://new.example/dx';
$map = monpress_migration_url_map($source, $destination);
$widget = ['src' => $source['home'] . '/image.jpg', 'nested' => serialize(['src' => $source['siteurl'] . '/item'])];
$rewritten = monpress_migration_rewrite(serialize($widget), $map);
$widgetAfter = monpress_migration_array($rewritten);
migration_expect($widgetAfter['src'] === $destination . '/image.jpg', 'Widget URL');
migration_expect(monpress_migration_array($widgetAfter['nested'])['src'] === $destination . '/item', 'Nested serialization');
$escaped = json_encode(['link' => $source['home'] . '/a', 'sibling' => $source['home'] . 'room']);
migration_expect(json_decode(monpress_migration_rewrite($escaped, $map), true) === [
    'link' => $destination . '/a', 'sibling' => $source['home'] . 'room',
], 'JSON and mount boundaries');

$opaque = new stdClass();
$opaque->url = $source['home'];
migration_expect(monpress_migration_rewrite(serialize($opaque), $map) === serialize((object) ['url' => $destination]), 'Serialized object bytes');
migration_rejects(fn() => monpress_migration_array(serialize([$opaque])), 'Object-valued role must fail');
migration_rejects(fn() => monpress_migration_rewrite('s:100:"' . $source['home'] . '";', $map), 'Invalid string lengths must fail');
migration_rejects(fn() => monpress_migration_type('decimal(40,20)'), 'Lossy schema precision must fail');
migration_rejects(fn() => monpress_migration_type('int unsigned, other varchar(4)'), 'Malformed column type must fail');

foreach (['session_tokens', '_application_passwords'] as $key) {
    migration_expect(monpress_migration_row(['meta_key' => $key], 'usermeta', 'src_', 'wp_', $destination, $map) === null, 'Source credentials were left in metadata');
}
$identity = monpress_migration_row(['user_activation_key' => 'test', 'user_pass' => 'original-hash'], 'users', 'src_', 'wp_', $destination, $map);
migration_expect($identity['user_activation_key'] === '' && $identity['user_pass'] === 'original-hash', 'Reset links and password hashes');
$post = monpress_migration_row(['guid' => $source['home'] . '/?p=2', 'post_content' => $source['home'] . '/page'], 'posts', 'src_', 'wp_', $destination, $map);
migration_expect($post['guid'] === $source['home'] . '/?p=2' && $post['post_content'] === $destination . '/page', 'GUID and public URL');
$meta = monpress_migration_row(['meta_key' => 'src_capabilities'], 'usermeta', 'src_', 'wp_', $destination, $map);
migration_expect($meta['meta_key'] === 'wp_capabilities', 'Custom source table prefix');
echo "PASS migration database schema, credential and URL handling\n";

if ($argc === 3) {
    define('SHORTINIT', true);
    require $argv[1];
    $folder = sys_get_temp_dir() . '/monpress-test-database-' . bin2hex(random_bytes(12));
    if (!mkdir($folder, 0700)) {
        throw new RuntimeException('Could not create private test folder.');
    }
    $output = $folder . '/site.sqlite';
    $denied = $folder . '/denied.sqlite';
    try {
        $receipt = monpress_import_database($argv[2], $output, $destination);
        migration_expect($receipt['tables'] >= 12 && $receipt['rows'] > 0 && $receipt['administrators'] > 0, 'Source counts and administrator');
        $driver = new WP_MySQL_On_SQLite('mysql-on-sqlite:path=' . $output . ';dbname=' . DB_NAME);
        $prefix = $wpdb->prefix;
        $home = $driver->query("SELECT option_value FROM `{$prefix}options` WHERE option_name='home'")->fetchColumn();
        migration_expect($home === $destination, 'Destination home URL in fresh DB');
        foreach ($driver->query('SHOW TABLES')->fetchAll(PDO::FETCH_COLUMN) as $table) {
            $schema = $driver->query('SHOW CREATE TABLE ' . monpress_migration_id($table))->fetch(PDO::FETCH_NUM);
            migration_expect(str_contains($schema[1], 'CREATE TABLE'), 'Portable MySQL metadata');
        }
        unset($driver);
        $original = hash_file('sha256', $output);
        migration_rejects(fn() => monpress_import_database($argv[2], $output, $destination), 'Existing output must not be overwritten');
        migration_expect(hash_file('sha256', $output) === $original, 'Original DB is unchanged');
        migration_rejects(fn() => monpress_import_database($argv[2], $denied, $destination, 'absent-test-owner'), 'Missing named owner must fail');
        migration_expect(!file_exists($denied), 'Failed import left a partial DB');

        // The ordinary importer preserves its source. workerd opts into freeing disposable input as each table finishes.
        $scratch = $folder . '/input';
        mkdir($scratch . '/data', 0700, true);
        copy($argv[2] . '/migration.json', $scratch . '/migration.json');
        foreach (glob($argv[2] . '/data/*.ndjson') as $input) {
            copy($input, $scratch . '/data/' . basename($input));
        }
        $scratchReceipt = monpress_import_database($scratch, $folder . '/second.sqlite', $destination, null, true);
        migration_expect($scratchReceipt === $receipt && !glob($scratch . '/data/*.ndjson'), 'Scratch table inputs were not released');
        echo "PASS stock package restore, information_schema and atomic failure\n";
    } finally {
        if (is_dir($folder . '/input/data')) {
            foreach (glob($folder . '/input/data/*') as $file) {
                unlink($file);
            }
            rmdir($folder . '/input/data');
            unlink($folder . '/input/migration.json');
            rmdir($folder . '/input');
        }
        foreach (glob($folder . '/*') as $file) {
            unlink($file);
        }
        rmdir($folder);
    }
}
