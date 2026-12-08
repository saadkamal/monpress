<?php
/**
 * Plugin Name: MonPress Updates
 * Description: Shows administrators the tested MonPress versions and applicable security advisories.
 * License: GPL-2.0-or-later
 */

if (!defined('ABSPATH')) {
    return;
}

function monpress_updates_enabled() {
    return !defined('MONPRESS_UPDATE_CHECKS') || MONPRESS_UPDATE_CHECKS !== 'off';
}

/** Return a comparable patch version for stable releases, including WordPress x.y releases. */
function monpress_updates_version($value) {
    if (!is_string($value) || !preg_match('/\A(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})(?:\.(0|[1-9][0-9]{0,3}))?\z/', $value, $parts)) {
        return null;
    }
    return $parts[1] . '.' . $parts[2] . '.' . ($parts[3] ?? '0');
}

function monpress_updates_series($version) {
    return substr($version, 0, strrpos($version, '.'));
}

function monpress_updates_valid_id($id) {
    return is_string($id) && preg_match('/\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z/', $id);
}

/** A malformed feed is unavailable. Keep only the fields the UI understands. */
function monpress_updates_parse($body) {
    if (!is_string($body) || strlen($body) > 65536) {
        return null;
    }
    $data = json_decode($body);
    if (!is_object($data) || ($data->schema ?? null) !== 1 ||
        monpress_updates_version($data->wordpress ?? null) === null ||
        monpress_updates_version($data->php ?? null) === null ||
        !is_array($data->advisories ?? null) || count($data->advisories) > 100) {
        return null;
    }
    $advisories = [];
    foreach ($data->advisories as $item) {
        if (!is_object($item) || !monpress_updates_valid_id($item->id ?? null) || isset($advisories[$item->id]) ||
            !in_array($item->component ?? null, ['wordpress', 'php'], true)) {
            return null;
        }
        $from = monpress_updates_version($item->from ?? null);
        $fixed = monpress_updates_version($item->fixed ?? null);
        if ($from === null || $fixed === null || version_compare($from, $fixed, '>=') ||
            ($item->component === 'php' && monpress_updates_series($from) !== monpress_updates_series($fixed))) {
            return null;
        }
        $advisories[$item->id] = ['id' => $item->id, 'component' => $item->component, 'from' => $item->from, 'fixed' => $item->fixed];
    }
    return ['wordpress' => $data->wordpress, 'php' => $data->php, 'advisories' => array_values($advisories)];
}

/** Called from the dashboard or the updates page after checking the administrator's capability. */
function monpress_updates_feed() {
    if (!monpress_updates_enabled()) {
        return null;
    }
    $key = 'monpress_update_feed_v1';
    $cached = get_transient($key);
    if ($cached !== false) {
        return $cached['feed'];
    }
    $response = wp_remote_get('https://raw.githubusercontent.com/saadkamal/monpress/main/updates/stable.json', [
        'timeout' => 3,
        'redirection' => 0,
        'user-agent' => 'MonPress-Update-Check/1',
        'cookies' => [],
        'headers' => ['Accept' => 'application/json'],
        // One byte beyond the parser limit distinguishes a truncated body from a complete JSON document.
        'limit_response_size' => 65537,
    ]);
    $feed = null;
    if (!is_wp_error($response) && wp_remote_retrieve_response_code($response) === 200) {
        $feed = monpress_updates_parse(wp_remote_retrieve_body($response));
    }
    set_transient($key, ['feed' => $feed], $feed === null ? HOUR_IN_SECONDS : 12 * HOUR_IN_SECONDS);
    return $feed;
}

function monpress_updates_applies($advisory, $installed) {
    $running = monpress_updates_version($installed);
    $from = monpress_updates_version($advisory['from']);
    $fixed = monpress_updates_version($advisory['fixed']);
    return $running !== null && $from !== null && $fixed !== null &&
        ($advisory['component'] !== 'php' || monpress_updates_series($running) === monpress_updates_series($from)) &&
        version_compare($running, $from, '>=') && version_compare($running, $fixed, '<');
}

function monpress_updates_running() {
    return ['wordpress' => get_bloginfo('version'), 'php' => PHP_VERSION];
}

function monpress_updates_status($component, $installed, $tested) {
    $running = monpress_updates_version($installed);
    $stable = monpress_updates_version($tested);
    if ($running === null || $stable === null) {
        return __('Comparison unavailable', 'monpress');
    }
    if ($component === 'php' && monpress_updates_series($running) !== monpress_updates_series($stable)) {
        return __('Different PHP release series. Review compatibility with your operator.', 'monpress');
    }
    if (version_compare($running, $stable, '>')) {
        return __('Running a newer version than the MonPress tested release', 'monpress');
    }
    return version_compare($running, $stable, '<') ? __('Update available', 'monpress') : __('Up to date', 'monpress');
}

function monpress_updates_affected($feed, $running) {
    return array_filter($feed['advisories'] ?? [], function ($advisory) use ($running) {
        return monpress_updates_applies($advisory, $running[$advisory['component']]);
    });
}

function monpress_updates_advisory_message($advisory, $running) {
    /* translators: 1: WordPress or PHP, 2: running version, 3: fixed version. */
    return sprintf(__('This site runs %1$s %2$s. An important security issue affecting this version is fixed in %1$s %3$s. Contact your hosting operator to apply the update.', 'monpress'),
        $advisory['component'] === 'php' ? 'PHP' : 'WordPress', $running[$advisory['component']], $advisory['fixed']);
}

function monpress_updates_guide_link() {
    echo '<a href="https://github.com/saadkamal/monpress/blob/main/docs/self-hosting.md#get-notified-and-apply-a-monpress-php-security-update">' .
        esc_html__('Read the MonPress operator update guide', 'monpress') . '</a>';
}

add_action('admin_menu', function () {
    add_dashboard_page(__('MonPress Updates', 'monpress'), __('MonPress Updates', 'monpress'), 'manage_options', 'monpress-updates', 'monpress_updates_page');
});

function monpress_updates_page() {
    if (!current_user_can('manage_options')) {
        wp_die(esc_html__('You cannot view MonPress updates.', 'monpress'), '', ['response' => 403]);
    }
    $feed = monpress_updates_feed();
    echo '<div class="wrap"><h1>' . esc_html__('MonPress Updates', 'monpress') . '</h1>';
    echo '<p>' . esc_html__('Compare this site with the stable versions tested by MonPress. Your hosting operator applies updates to the Worker and code catalog.', 'monpress') . '</p>';
    if (!monpress_updates_enabled()) {
        echo '<p>' . esc_html__('MonPress update checks are disabled for this Worker.', 'monpress') . '</p>';
    } elseif ($feed === null) {
        echo '<p>' . esc_html__('MonPress update information is temporarily unavailable. Check the operator guide for release information.', 'monpress') . '</p>';
    }
    $running = monpress_updates_running();
    echo '<table class="widefat striped"><thead><tr><th scope="col">' . esc_html__('Component', 'monpress') .
        '</th><th scope="col">' . esc_html__('Running version', 'monpress') . '</th><th scope="col">' .
        esc_html__('Tested stable version', 'monpress') . '</th><th scope="col">' . esc_html__('Status', 'monpress') . '</th></tr></thead><tbody>';
    foreach (['wordpress' => 'WordPress', 'php' => 'PHP'] as $key => $name) {
        echo '<tr><th scope="row">' . esc_html($name) . '</th><td>' . esc_html($running[$key]) . '</td><td>' .
            esc_html($feed[$key] ?? __('Unavailable', 'monpress')) . '</td><td>' .
            esc_html(monpress_updates_status($key, $running[$key], $feed[$key] ?? null)) . '</td></tr>';
    }
    echo '</tbody></table>';
    $affected = monpress_updates_affected($feed, $running);
    if ($affected) {
        echo '<h2>' . esc_html__('Applicable security updates', 'monpress') . '</h2><ul class="ul-disc">';
        foreach ($affected as $advisory) {
            echo '<li>' . esc_html(monpress_updates_advisory_message($advisory, $running)) . '</li>';
        }
        echo '</ul>';
    }
    echo '<p>';
    monpress_updates_guide_link();
    echo '</p></div>';
}

add_action('admin_notices', function () {
    $screen = get_current_screen();
    if (!$screen || $screen->id !== 'dashboard' || !current_user_can('manage_options')) {
        return;
    }
    $running = monpress_updates_running();
    foreach (monpress_updates_affected(monpress_updates_feed(), $running) as $advisory) {
        $id = $advisory['id'];
        if (get_user_meta(get_current_user_id(), 'monpress_dismissed_' . $id, true)) {
            continue;
        }
        echo '<div class="notice notice-warning"><p><strong>' . esc_html__('MonPress security update', 'monpress') . '</strong></p><p>';
        echo esc_html(monpress_updates_advisory_message($advisory, $running));
        echo '</p><p>';
        monpress_updates_guide_link();
        echo '</p><form method="post" action="' . esc_url(admin_url('admin-post.php')) . '">';
        echo '<input type="hidden" name="action" value="monpress_dismiss_update_advisory"><input type="hidden" name="advisory" value="' . esc_attr($id) . '">';
        wp_nonce_field('monpress_dismiss_update_advisory_' . $id, '_wpnonce', false);
        echo '<p><button type="submit" class="button button-secondary">' . esc_html__('Dismiss this notice for me', 'monpress') . '</button></p></form></div>';
    }
});

add_action('admin_post_monpress_dismiss_update_advisory', function () {
    $id = isset($_POST['advisory']) && is_string($_POST['advisory']) ? wp_unslash($_POST['advisory']) : '';
    if (!current_user_can('manage_options') || !monpress_updates_valid_id($id)) {
        wp_die(esc_html__('You cannot dismiss this notice.', 'monpress'), '', ['response' => 403]);
    }
    check_admin_referer('monpress_dismiss_update_advisory_' . $id);
    update_user_meta(get_current_user_id(), 'monpress_dismissed_' . $id, '1');
    wp_safe_redirect(admin_url('index.php'));
    exit;
});
