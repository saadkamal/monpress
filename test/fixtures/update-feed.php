<?php
/**
 * Plugin Name: MonPress live test update feed
 * Loaded only in the live test's temporary WordPress installation.
 */
add_filter('pre_http_request', function ($pre, $args, $url) {
    if ($url !== 'https://raw.githubusercontent.com/saadkamal/monpress/main/updates/stable.json') {
        return $pre;
    }
    $calls = (int) get_option('monpress_test_feed_calls', 0);
    update_option('monpress_test_feed_calls', $calls + 1);
    update_option('monpress_test_feed_request', [
        'method' => $args['method'],
        'agent' => $args['user-agent'],
        'redirects' => $args['redirection'],
        'cookies' => $args['cookies'],
        'limit' => $args['limit_response_size'],
    ]);
    $fixture = get_option('monpress_test_feed_response');
    if (!$fixture) {
        return new WP_Error('http_request_failed', 'Feed offline for this test');
    }
    return [
        'response' => ['code' => $fixture['status'], 'message' => 'Fixture'],
        'body' => $fixture['body'],
        'headers' => [],
        'cookies' => [],
    ];
}, 1, 3);
