<?php
/**
 * Plugin Name: MonPress Plugin Installs
 * Description: Keep packages installed by WordPress administrators in this site's private code store.
 * License: GPL-2.0-or-later
 */
if (!function_exists('post_message_to_js')) {
    return;
}

// Core shares the "capability_update_core" context between all nine update/install/delete
// capabilities. Allow core's ordinary permission mapping, then keep operator-managed capabilities disabled.
add_filter('file_mod_allowed', static function ($allowed, $context) {
    return $context === 'capability_update_core' ? true : $allowed;
}, PHP_INT_MIN, 2);
add_filter('map_meta_cap', static function ($caps, $cap) {
    return in_array($cap, ['update_core', 'install_themes', 'update_themes', 'upload_themes', 'delete_themes'], true)
        ? ['do_not_allow'] : $caps;
}, PHP_INT_MAX, 2);

function monpress_plugin_change($action, $slug, $source = '', $previous = '') {
    $answer = json_decode((string) post_message_to_js(wp_json_encode([
        'type' => 'monpress.plugin-change', 'action' => $action, 'slug' => $slug,
        'source' => $source, 'previous' => $previous,
    ])), true);
    if (empty($answer['ok'])) {
        return new WP_Error('monpress_plugin_install', $answer['error'] ?? __('MonPress could not save the plugin.'));
    }
    return true;
}

// The host schedules core separately. Plugin updates are administrator-initiated on the Plugins screen.
add_filter('plugins_auto_update_enabled', '__return_false');

function monpress_user_plugins() {
    static $slugs = null;
    if ($slugs === null) {
        $slugs = (array) json_decode((string) post_message_to_js('{"type":"monpress.installed-plugins"}'), true);
    }
    return $slugs;
}

add_filter('plugin_action_links', static function ($links, $file) {
    if (!in_array(explode('/', $file)[0], monpress_user_plugins(), true)) {
        unset($links['delete']);
    }
    return $links;
}, 10, 2);

// Reject operator-owned updates before WordPress changes their activation state or moves a backup.
add_filter('upgrader_pre_install', static function ($ok, $extra) {
    if (($extra['type'] ?? null) === 'plugin' && isset($extra['plugin'])
        && !in_array(explode('/', $extra['plugin'])[0], monpress_user_plugins(), true)) {
        return new WP_Error('monpress_plugin_managed', __('This plugin is supplied by the hosting operator.'));
    }
    return $ok;
}, 0, 2);

// Bound bytes downloaded to PHP's in-memory filesystem without changing the network destination policy.
add_filter('upgrader_pre_download', static function ($pre, $package, $upgrader, $extra) {
    if (($extra['type'] ?? null) === 'plugin' && is_string($package)) {
        add_filter('http_request_args', static function ($args, $url) use ($package) {
            if ($url === $package && !empty($args['stream'])) {
                $limit = 16 * MB_IN_BYTES + 1;
                $args['limit_response_size'] = isset($args['limit_response_size']) ? min($limit, $args['limit_response_size']) : $limit;
            }
            return $args;
        }, 10, 2);
    }
    return $pre;
}, 10, 4);

add_filter('pre_unzip_file', static function ($pre, $file, $to, $dirs, $required_space) {
    if ($pre !== null || !str_starts_with($to, WP_CONTENT_DIR . '/upgrade/')) {
        return $pre;
    }
    // WordPress computes required space as 2.1 times the total declared uncompressed size.
    if (filesize($file) > 16 * MB_IN_BYTES || $required_space > 2.1 * 32 * MB_IN_BYTES) {
        return new WP_Error('monpress_plugin_size', __('MonPress accepts plugin packages up to 16 MiB compressed and 32 MiB unpacked.'));
    }
    return null;
}, 10, 5);

add_filter('upgrader_source_selection', static function ($source, $remote_source, $upgrader, $extra) {
    if (is_wp_error($source) || ($extra['type'] ?? null) !== 'plugin') {
        return $source;
    }
    $capability = ($extra['action'] ?? null) === 'update' ? 'update_plugins' : 'install_plugins';
    if (!current_user_can($capability)) {
        return new WP_Error('monpress_plugin_forbidden', __('You cannot manage plugins on this site.'));
    }
    $origin = untrailingslashit($source);
    $previous = isset($extra['plugin']) ? explode('/', $extra['plugin'])[0] : '';
    $result = monpress_plugin_change('prepare', basename($origin), $origin, $previous);
    return is_wp_error($result) ? $result : $source;
}, PHP_INT_MAX, 4);

add_filter('upgrader_post_install', static function ($ok, $extra, $result) {
    if (is_wp_error($ok) || ($extra['type'] ?? null) !== 'plugin') {
        return $ok;
    }
    return monpress_plugin_change('save', basename(untrailingslashit($result['destination'])));
}, PHP_INT_MAX, 3);

function monpress_check_plugin_delete($file) {
    $ok = current_user_can('delete_plugins') ? monpress_plugin_change('check-delete', explode('/', $file)[0]) : false;
    if ($ok !== true) {
        wp_die(esc_html(is_wp_error($ok) ? $ok->get_error_message() : __('You cannot delete plugins on this site.')), '', ['response' => 403]);
    }
}
add_action('pre_uninstall_plugin', 'monpress_check_plugin_delete', 0);
add_action('delete_plugin', 'monpress_check_plugin_delete', 0);
add_action('deleted_plugin', static function ($file, $deleted) {
    if ($deleted) {
        $ok = monpress_plugin_change('delete', explode('/', $file)[0]);
        if (is_wp_error($ok)) {
            wp_die(esc_html($ok->get_error_message()), '', ['response' => 500]);
        }
    }
}, 10, 2);
