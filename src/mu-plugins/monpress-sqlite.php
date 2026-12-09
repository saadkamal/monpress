<?php
/**
 * Plugin Name: MonPress SQLite compatibility
 * Description: Adapt plugin queries that require MySQL packet metadata or session row numbering to SQLite.
 * License: GPL-2.0-or-later
 */
if (($GLOBALS['wpdb'] ?? null) instanceof WP_SQLite_DB) {
    add_filter('query', static function ($query) {
        // SQLite has no network packet limit. Advertise a conservative 1 MiB write size to MySQL clients
        // that ask for one. The integration already handles other SHOW VARIABLES queries itself.
        if (preg_match('~^\s*SHOW\s+(?:(?:SESSION|GLOBAL)\s+)?VARIABLES\s+LIKE\s+([\x27"])max_allowed_packet\1\s*;?\s*$~iD', $query)) {
            return "SELECT 'max_allowed_packet' AS Variable_name, '1048576' AS Value";
        }
        // AIOSEO 5.0.6+ numbers ordered posts with MySQL session variables. Keep its materialized
        // inner query verbatim (ordering, visibility, exclusions and limits), and number the same
        // rows with a window function. SQLite divides two integers with truncation.
        if (str_starts_with($query, 'SELECT MAX(lastmod) AS lastmod, COUNT(*) AS total')) {
            $shape = '~^SELECT MAX\(lastmod\) AS lastmod, COUNT\(\*\) AS total\s+FROM \(\s*'
                . 'SELECT @row := @row \+ 1 AS rownum, GREATEST\(x\.post_modified_gmt, x\.post_date_gmt\) AS lastmod\s+'
                . 'FROM \( (?<posts>SELECT .+) \) AS x\s+CROSS JOIN \(SELECT @row := 0\) AS vars\s*\) AS y\s+'
                . 'GROUP BY CEIL\(rownum / (?<size>[1-9][0-9]*)\)\s+ORDER BY CEIL\(rownum / \k<size>\)\s*$~sD';
            if (preg_match($shape, $query, $parts)) {
                $group = 'CEIL(1.0 * rownum / ' . $parts['size'] . ')';
                return 'SELECT MAX(lastmod) AS lastmod, COUNT(*) AS total FROM ('
                    . 'SELECT ROW_NUMBER() OVER () AS rownum, GREATEST(x.post_modified_gmt, x.post_date_gmt) AS lastmod '
                    . 'FROM ( ' . $parts['posts'] . ' ) AS x) AS y GROUP BY ' . $group . ' ORDER BY ' . $group;
            }
        }
        return $query;
    });
}
