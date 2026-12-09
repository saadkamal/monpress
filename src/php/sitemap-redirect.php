<?php
/**
 * Playground's sitemap redirect normally runs before ordinary plugins have loaded. Let WordPress and plugins
 * handle the request first. For subdirectory installs WordPress omits its sitemap.xml rewrite, so keep an
 * alias for the core sitemap when the request would otherwise be a 404.
 * License: GPL-2.0-or-later
 */
add_action('template_redirect', static function () {
    if (!is_404() || !in_array($_SERVER['REQUEST_METHOD'] ?? '', ['GET', 'HEAD'], true)) {
        return;
    }

    $path = wp_parse_url(wp_unslash($_SERVER['REQUEST_URI'] ?? ''), PHP_URL_PATH);
    if (untrailingslashit((string) $path) !== wp_parse_url(home_url('/sitemap.xml'), PHP_URL_PATH)) {
        return;
    }

    $sitemaps = wp_sitemaps_get_server();
    if ($sitemaps->sitemaps_enabled()) {
        wp_safe_redirect($sitemaps->index->get_index_url(), 301);
        exit;
    }
}, PHP_INT_MAX);
