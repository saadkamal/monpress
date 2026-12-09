<?php
/** Exercises the real WordPress policy in PHP-WASM. All upstream responses and DNS answers are fixtures. */
require_once '/wordpress/wp-load.php';

define('WP_HTTP_BLOCK_EXTERNAL', true);
define('WP_ACCESSIBLE_HOSTS', '*.allowed.test,192.0.2.1');

function fixture_http($start, $responses, $args = [], $addresses = ['1.1.1.1', '2606:4700:4700::1111']) {
    $requests = [];
    $bridge = function ($message) use (&$requests, $responses, $addresses) {
        switch ($message['type']) {
            case 'monpress.http.target':
                return monpress_host($message); // The actual Worker's URL parser, with no network I/O.
            case 'monpress.http.dns':
                return $addresses[$message['host']] ?? $addresses;
            case 'monpress.http':
                $requests[] = $message;
                return $responses[count($requests) - 1] ?? ['status' => 200, 'body' => base64_encode('fixture')];
        }
        throw new RuntimeException('Unexpected fixture message');
    };
    $result = monpress_http_request($args + ['reject_unsafe_urls' => true], $start, $bridge);
    return [is_wp_error($result) ? $result->get_error_code() : $result['response']['code'], $requests];
}

function verify_http($condition, $scenario) {
    if (!$condition) {
        throw new RuntimeException('Failed HTTP policy check: ' . $scenario);
    }
}

$a = 'https://a.allowed.test';
$b = 'https://b.allowed.test';
$denied = 'https://denied.test/';
$redirect = static fn($location, $status = 302) => ['status' => $status, 'headers' => ['location' => $location]];

foreach ([true, false] as $blocking) {
    foreach ([true, false] as $safe) {
        $args = ['blocking' => $blocking, 'reject_unsafe_urls' => $safe];
        [$status, $calls] = fixture_http($denied, [], $args);
        verify_http('http_request_not_executed' === $status && !$calls, 'blocked initial host');
        [$status, $calls] = fixture_http($a, [$redirect($denied)], $args);
        verify_http('http_request_not_executed' === $status && count($calls) === 1, 'blocked redirect host');
    }
}
foreach ([[], ['1.1.1.1', 'fd00::1'], ['224.0.0.1'], ['ff05::1']] as $answers) {
    [$status, $calls] = fixture_http($a, [], [], $answers);
    verify_http('http_request_failed' === $status && !$calls, 'invalid DNS or non-public address');
}

[$status, $calls] = fixture_http($a, [$redirect($b)], [], ['a.allowed.test' => ['1.1.1.1'], 'b.allowed.test' => ['fd00::1']]);
verify_http('http_request_failed' === $status && count($calls) === 1, 'redirect DNS checked before dispatch');
[$status, $calls] = fixture_http('https://192.0.2.1/', []);
verify_http('http_request_failed' === $status && !$calls, 'nonpublic literal IP');
$exception = static fn($external, $host) => $external || $host === 'b.allowed.test';
add_filter('http_request_host_is_external', $exception, 10, 2);
[$status, $calls] = fixture_http($b, [], [], ['fd00::1']);
verify_http(200 === $status && count($calls) === 1, 'explicit site exception for nonpublic host');
remove_filter('http_request_host_is_external', $exception, 10);

$blocked = wp_safe_remote_get($denied);
verify_http(is_wp_error($blocked) && 'http_request_not_executed' === $blocked->get_error_code(), 'safe API applies site policy');
[$status, $calls] = fixture_http($a, [$redirect($b . ':6789')]);
verify_http('http_request_failed' === $status && count($calls) === 1, 'unsafe redirect port');
add_filter('http_allowed_safe_ports', static fn($ports) => array_merge($ports, [6789]));
[$status, $calls] = fixture_http($a . ':6789', []);
verify_http(200 === $status && count($calls) === 1, 'site safe-port override');

[$status, $calls] = fixture_http($a . '/start', [$redirect('/next', 307), $redirect($b, 303)], [
    'method' => 'POST', 'body' => 'msg', 'headers' => ['Authorization' => 'fixture', 'X-Client-Key' => 'fixture', 'Accept' => 'text/plain', 'Host' => 'override.test'],
    'cookies' => ['test' => 'fixture'],
]);
verify_http(200 === $status && count($calls) === 3, 'public request and relative redirects');
$same = array_change_key_case((array) $calls[1]['headers']);
$other = array_change_key_case((array) $calls[2]['headers']);
verify_http($calls[1]['url'] === $a . '/next' && isset($same['authorization'], $same['cookie'], $same['x-client-key']) && !isset($same['host']), 'same-origin headers');
verify_http('POST' === $calls[1]['method'] && base64_encode('msg') === $calls[1]['body'], '307 preserves method and body');
verify_http(['accept' => 'text/plain'] === $other && 'GET' === $calls[2]['method'] && null === $calls[2]['body'], 'cross-origin credentials and 303');

[$status, $calls] = fixture_http($a, [], ['method' => 'POST', 'body' => ['name' => 'DX Blog']]);
$form_headers = array_change_key_case((array) $calls[0]['headers']);
verify_http($form_headers['content-type'] === 'application/x-www-form-urlencoded; charset=UTF-8' && base64_decode($calls[0]['body']) === 'name=DX+Blog', 'form data declares its encoding');
[$status, $calls] = fixture_http($a, [], ['method' => 'POST', 'body' => ['name' => 'DX'], 'headers' => ['cOnTeNt-TyPe' => 'text/plain']]);
verify_http(array_change_key_case((array) $calls[0]['headers'])['content-type'] === 'text/plain', 'form data respects explicit content type');

foreach ([0, 1] as $limit) {
    [$status, $calls] = fixture_http($a, [$redirect('/two'), $redirect('/three')], ['redirection' => $limit]);
    verify_http(count($calls) === $limit + 1 && ($limit ? 'http_request_failed' : 302) === $status, 'redirect limit');
}
add_filter('block_local_requests', '__return_true');
$blocked = wp_remote_post(home_url('/wp-cron.php'), ['blocking' => false]);
verify_http(is_wp_error($blocked) && 'http_request_not_executed' === $blocked->get_error_code(), 'blocked local nonblocking API');
remove_filter('block_local_requests', '__return_true');
[$status, $calls] = fixture_http(home_url('/wp-cron.php'), [], ['blocking' => false]);
verify_http(200 === $status && count($calls) === 1 && $calls[0]['blocking'] === false, 'WordPress allows scheduled local requests');

echo 'ok';
