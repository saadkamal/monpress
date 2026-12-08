<?php
/**
 * Plugin Name: MonPress Platform
 * Description: What a server gives WordPress, given by the Worker instead: scheduled events, email, and signing in from
 * the site's control panel. Only WordPress's own hooks are used; core is not modified.
 * License: GPL-2.0-or-later
 */
if (!function_exists('post_message_to_js')) {
    return;
}

/** Ask the host something and get its JSON answer, or null. */
function monpress_host(array $message) {
    $reply = post_message_to_js(json_encode($message));
    $data = json_decode((string) $reply, true);
    return is_array($data) ? $data : null;
}

/**
 * Scheduled events. There is no visitor-driven WP-Cron here (DISABLE_WP_CRON): at the end of every request the host is
 * told when the next event is due, and wakes the site then. An idle site is never woken for nothing.
 */
add_action('shutdown', function () {
    if (!function_exists('_get_cron_array')) {
        return;
    }
    $crons = _get_cron_array();
    $next = is_array($crons) && $crons ? (int) min(array_keys($crons)) : 0;
    monpress_host(['type' => 'monpress.cron', 'next' => $next]);
}, PHP_INT_MAX);

/**
 * Email. wp_mail() still builds the message (so its filters and mail-logging plugins keep working); pre_wp_mail hands
 * the finished message to the host to send.
 */
add_filter('pre_wp_mail', function ($return, $atts) {
    if (null !== $return) {
        return $return;
    }
    $headers = $atts['headers'] ?? [];
    if (is_string($headers)) {
        $headers = $headers === '' ? [] : preg_split('/\r?\n/', $headers);
    }
    $to = is_array($atts['to']) ? $atts['to'] : explode(',', (string) $atts['to']);
    $attachments = [];
    foreach ((array) ($atts['attachments'] ?? []) as $name => $file) {
        if (is_string($file) && is_readable($file)) {
            $attachments[] = ['filename' => is_string($name) ? $name : basename($file), 'content' => base64_encode(file_get_contents($file))];
        }
    }
    $answer = monpress_host([
        'type' => 'monpress.mail',
        'to' => array_values(array_filter(array_map('trim', $to))),
        'subject' => (string) $atts['subject'],
        'message' => (string) $atts['message'],
        'headers' => array_values(array_filter((array) $headers)),
        'attachments' => $attachments,
        'from' => apply_filters('wp_mail_from', get_option('admin_email')),
        'fromName' => apply_filters('wp_mail_from_name', get_bloginfo('name')),
    ]);
    if (!empty($answer['sent'])) {
        do_action('wp_mail_succeeded', $atts);
        return true;
    }
    do_action('wp_mail_failed', new WP_Error('wp_mail_failed', $answer['error'] ?? 'Email is not set up for this site.', $atts));
    return false;
}, 10, 2);

/**
 * Signing in from the control panel. WordPress resolves the signed link's account before sending either cookie.
 */
add_action('init', function () {
    if (empty($_GET['monpress_login'])) {
        return;
    }
    $answer = monpress_host(['type' => 'monpress.login', 'code' => (string) $_GET['monpress_login']]);
    if (empty($answer['ok'])) {
        wp_die(esc_html__('This sign-in link has expired or was already used. Open the site again from its control panel.'), 403);
    }
    if (array_key_exists('user', $answer)) {
        $login = $answer['user'];
        $user = is_string($login) && trim($login) !== '' ? get_user_by('login', $login) : false;
        if (!$user || strcasecmp($user->user_login, $login) !== 0) {
            wp_die(esc_html__('This sign-in link could not be used. Open the site again from its control panel.'), 403);
        }
    } else {
        $admins = get_users(['role' => 'administrator', 'number' => 1, 'orderby' => 'ID', 'order' => 'ASC']);
        $user = $admins ? $admins[0] : null;
        if (!$user) {
            wp_die(esc_html__('This site has no administrator to sign in as.'), 500);
        }
    }
    wp_set_current_user($user->ID);
    wp_set_auth_cookie($user->ID, true, is_ssl());
    header('Set-Cookie: ' . $answer['preview_cookie'], false);
    do_action('wp_login', $user->user_login, $user);
    $to = !empty($answer['redirect']) ? wp_validate_redirect($answer['redirect'], admin_url()) : admin_url();
    wp_safe_redirect($to);
    exit;
}, 0);
