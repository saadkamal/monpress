<?php
/**
 * MonPress export: the whole site as a standard WordPress package any host can run.
 *
 *   database.sql   every table, as MySQL: WordPress's SQLite integration answers SHOW CREATE TABLE with the original
 *                  MySQL definitions, and the rows are written as INSERT statements
 *   wp-content/    themes, plugins, uploads and translations, as on any WordPress site
 *   README.txt     how to bring it up on another host
 *
 * Loaded only by the control plane's export (not on page requests). Uses WordPress's own database layer.
 * License: GPL-2.0-or-later
 */

function monpress_sql_value($value)
{
    if ($value === null) {
        return 'NULL';
    }
    $value = (string) $value;
    if ($value !== '' && !mb_check_encoding($value, 'UTF-8')) {
        return '0x' . bin2hex($value);
    }
    return "'" . strtr($value, ["\\" => "\\\\", "\0" => "\\0", "\n" => "\\n", "\r" => "\\r", "'" => "\\'", "\x1a" => "\\Z"]) . "'";
}

function monpress_export_sql($handle)
{
    global $wpdb;
    fwrite($handle, "-- WordPress database exported by MonPress " . gmdate('Y-m-d H:i:s') . " UTC\n");
    fwrite($handle, "-- Site: " . home_url() . "\n");
    fwrite($handle, "SET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS = 0;\nSET SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO';\n\n");
    $tables = 0;
    $rows = 0;
    foreach ($wpdb->get_col('SHOW TABLES') as $table) {
        $create = $wpdb->get_row("SHOW CREATE TABLE `$table`", ARRAY_N);
        if (empty($create[1])) {
            throw new RuntimeException("No definition for table $table");
        }
        fwrite($handle, "DROP TABLE IF EXISTS `$table`;\n" . $create[1] . ";\n\n");
        $tables++;
        for ($offset = 0; ; $offset += 500) {
            $batch = $wpdb->get_results("SELECT * FROM `$table` LIMIT 500 OFFSET $offset", ARRAY_A);
            if (!$batch) {
                break;
            }
            $columns = '`' . implode('`, `', array_keys($batch[0])) . '`';
            $values = [];
            foreach ($batch as $row) {
                $values[] = '(' . implode(', ', array_map('monpress_sql_value', $row)) . ')';
            }
            fwrite($handle, "INSERT INTO `$table` ($columns) VALUES\n" . implode(",\n", $values) . ";\n");
            $rows += count($batch);
            if (count($batch) < 500) {
                break;
            }
        }
        fwrite($handle, "\n");
    }
    fwrite($handle, "SET FOREIGN_KEY_CHECKS = 1;\n");
    return ['tables' => $tables, 'rows' => $rows];
}

/** Paths under wp-content that belong to the platform, not the site. */
function monpress_export_skip($relative)
{
    return preg_match('#^(database|upgrade|cache)(/|$)#', $relative)
        || preg_match('#^mu-plugins/monpress-[^/]+\.php$#', $relative)
        || $relative === 'db.php';
}

function monpress_export_readme($stats)
{
    $home = home_url();
    return <<<TXT
WordPress site exported from MonPress
=====================================

Site:     {$home}
Exported: {$stats['date']} UTC
WordPress {$stats['wordpress']}, {$stats['tables']} tables, {$stats['rows']} rows, {$stats['files']} files in wp-content.

This is an ordinary WordPress site. To run it on any WordPress host:

1. Install a fresh WordPress {$stats['wordpress']} (or newer) and create an empty MySQL or MariaDB database.
2. Import database.sql into that database (phpMyAdmin's Import tab, or: mysql -u USER -p DATABASE < database.sql).
   The tables use the prefix "wp_": set  \$table_prefix = 'wp_';  in wp-config.php.
3. Replace the new site's wp-content folder with the wp-content folder from this package.
4. If the new site has a different address, change it everywhere in the database, for example with WP-CLI:
       wp search-replace '{$home}' 'https://your-new-address' --all-tables
   (or the Better Search Replace plugin). Then sign in with the same username and password as before.

Your themes, plugins, uploads and translations are all in wp-content. Nothing in this package depends on MonPress.
TXT;
}

/** Writes the package to $zip_path and returns what it contains. */
function monpress_export($zip_path)
{
    if (!class_exists('ZipArchive')) {
        throw new RuntimeException('PHP has no zip support');
    }
    @unlink($zip_path);
    $zip = new ZipArchive();
    if ($zip->open($zip_path, ZipArchive::CREATE) !== true) {
        throw new RuntimeException('Could not create the export file');
    }
    $sql_path = sys_get_temp_dir() . '/monpress-database.sql';
    $handle = fopen($sql_path, 'w');
    $stats = monpress_export_sql($handle);
    fclose($handle);
    $zip->addFile($sql_path, 'database.sql');

    $root = WP_CONTENT_DIR;
    $files = 0;
    $bytes = 0;
    $iterator = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($root, FilesystemIterator::SKIP_DOTS));
    foreach ($iterator as $file) {
        if (!$file->isFile()) {
            continue;
        }
        $relative = substr($file->getPathname(), strlen($root) + 1);
        if (monpress_export_skip($relative)) {
            continue;
        }
        $zip->addFile($file->getPathname(), 'wp-content/' . $relative);
        $files++;
        $bytes += $file->getSize();
    }
    $stats['files'] = $files;
    $stats['bytes'] = $bytes;
    $stats['date'] = gmdate('Y-m-d H:i');
    $stats['wordpress'] = get_bloginfo('version');
    $zip->addFromString('README.txt', monpress_export_readme($stats));
    if (!$zip->close()) {
        throw new RuntimeException('Could not finish the export file');
    }
    @unlink($sql_path);
    return $stats;
}
