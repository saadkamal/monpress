<?php
/**
 * Plugin Name: MonPress HTTP
 * Description: WordPress's HTTP API over the host's fetch(). PHP compiled to WebAssembly has no network stack of its own,
 * so WordPress's own pre_http_request filter hands each request to the Worker. WordPress core is not modified.
 * License: GPL-2.0-or-later
 */
if (!function_exists('post_message_to_js')) {
    return;
}

// Playground registers these development exceptions while loading its own MU plugins at priority 0.
add_action('muplugins_loaded', static function () {
    if (function_exists('playground_allowed_redirect_hosts')) {
        remove_filter('http_request_host_is_external', '__return_true');
        remove_filter('allowed_redirect_hosts', 'playground_allowed_redirect_hosts');
    }
}, 1);

/** pre_http_request runs before these checks in WP_Http::request(). Run them for every destination. */
function monpress_http_policy($url, $safe, $bridge) {
    if (_wp_http_get_object()->block_request($url)) {
        return new WP_Error('http_request_not_executed', __('User has blocked requests through HTTP.'));
    }
    if (!$safe) {
        return true;
    }

    $invalid = new WP_Error('http_request_failed', __('A valid URL was not provided.'));
    $host = wp_parse_url($url, PHP_URL_HOST);
    $home = wp_parse_url(get_option('home'), PHP_URL_HOST);
    if (strcasecmp((string) $home, $host) === 0 || str_starts_with($host, '[')) {
        return wp_http_validate_url($url) ? true : $invalid;
    }

    // Emscripten maps hostnames to synthetic 172.29 addresses. Check the real DNS answers, then let
    // WordPress apply its ordinary host exceptions and safe-port filters to the original URL.
    $name = rtrim($host, '.');
    if (filter_var($name, FILTER_VALIDATE_IP)) {
        $addresses = [$name];
    } elseif ($name === 'localhost' || str_ends_with($name, '.localhost')) {
        $addresses = ['127.0.0.1'];
    } else {
        $addresses = $bridge(['type' => 'monpress.http.dns', 'host' => $name]);
    }
    if (!is_array($addresses) || !$addresses) {
        return $invalid;
    }
    $public = true;
    foreach ($addresses as $address) {
        if (!is_string($address) || !filter_var($address, FILTER_VALIDATE_IP)) {
            return $invalid;
        }
        $bytes = inet_pton($address);
        $first = ord($bytes[0]);
        $unicast = strlen($bytes) === 4 ? $first < 224 : ($first & 0xe0) === 0x20;
        if (!$unicast || !filter_var($address, FILTER_VALIDATE_IP, FILTER_FLAG_GLOBAL_RANGE)) {
            $public = false;
        }
    }
    if (!$public && !apply_filters('http_request_host_is_external', false, $name, $url)) {
        return $invalid;
    }
    $resolved = static function ($external, $candidate_host, $candidate_url) use ($name, $url) {
        return $external || ($name === $candidate_host && $url === $candidate_url);
    };
    add_filter('http_request_host_is_external', $resolved, PHP_INT_MIN, 3);
    try {
        return wp_http_validate_url($url) ? true : $invalid;
    } finally {
        remove_filter('http_request_host_is_external', $resolved, PHP_INT_MIN);
    }
}

function monpress_http_request($args, $url, $bridge) {
    $headers = $args['headers'] ?? [];
    if ($headers instanceof Traversable) {
        $headers = iterator_to_array($headers);
    }
    if (is_string($headers)) {
        $parsed = [];
        foreach (preg_split('/\r?\n/', $headers) as $line) {
            if (strpos($line, ':') !== false) {
                [$name, $value] = explode(':', $line, 2);
                $parsed[trim($name)] = trim($value);
            }
        }
        $headers = $parsed;
    }
    if (!empty($args['cookies'])) {
        $pairs = [];
        foreach ($args['cookies'] as $name => $cookie) {
            $pairs[] = $cookie instanceof WP_Http_Cookie ? $cookie->getHeaderValue() : rawurlencode((string) $name) . '=' . rawurlencode((string) $cookie);
        }
        $headers['Cookie'] = implode('; ', $pairs);
    }
    if (!empty($args['user-agent']) && empty($headers['User-Agent']) && empty($headers['user-agent'])) {
        $headers['User-Agent'] = $args['user-agent'];
    }
    $method = strtoupper($args['method'] ?? 'GET');
    $body = $args['body'] ?? null;
    if (is_array($body) || is_object($body)) {
        $body = http_build_query($body, '', '&');
        if (!in_array($method, ['GET', 'HEAD'], true) && !isset(array_change_key_case((array) $headers)['content-type'])) {
            $headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
        }
    }
    // The URL is authoritative for routing; a caller-supplied Host must never override it.
    $headers = array_filter((array) $headers, static fn($name) => strcasecmp((string) $name, 'Host') !== 0, ARRAY_FILTER_USE_KEY);
    $body = $body === null || $body === '' ? null : base64_encode((string) $body);
    $limit = min(20, max(0, (int) ($args['redirection'] ?? 5)));
    $target = $bridge(['type' => 'monpress.http.target', 'url' => $url]);

    for ($hop = 0; ; $hop++) {
        if (empty($target['url'])) {
            return new WP_Error('http_request_failed', __('A valid URL was not provided.'));
        }
        $url = $target['url'];
        $policy = monpress_http_policy($url, !empty($args['reject_unsafe_urls']), $bridge);
        if (is_wp_error($policy)) {
            return $policy;
        }
        $data = $bridge([
            'type' => 'monpress.http',
            'url' => $url,
            'method' => $method,
            'headers' => (object) $headers,
            'body' => $body,
            'timeout' => (float) ($args['timeout'] ?? 5),
            'followRedirects' => $limit > 0,
            'limitResponseSize' => is_numeric($args['limit_response_size'] ?? null) ? (int) $args['limit_response_size'] : null,
            'blocking' => !isset($args['blocking']) || (bool) $args['blocking'],
        ]);
        if (!isset($data['status'])) {
            return new WP_Error('http_request_failed', $data['error'] ?? 'The site could not reach the network.');
        }
        $status = (int) $data['status'];
        if (!$limit || !in_array($status, [301, 302, 303, 307, 308], true) || empty($data['headers']['location'])) {
            break;
        }
        if ($hop >= $limit) {
            return new WP_Error('http_request_failed', __('Too many redirects.'));
        }
        $next = $bridge(['type' => 'monpress.http.target', 'base' => $url, 'url' => $data['headers']['location']]);
        if (!$next) {
            return new WP_Error('http_request_failed', __('A valid URL was not provided.'));
        }
        if ($target['origin'] !== $next['origin']) {
            // Extensions can put credentials in arbitrary headers. Only replay representation headers across origins.
            $headers = array_intersect_key(array_change_key_case($headers), array_flip(['accept', 'accept-language', 'content-type', 'user-agent']));
        }
        if (($status === 303 && $method !== 'HEAD') || (in_array($status, [301, 302], true) && $method === 'POST')) {
            $method = 'GET';
            $body = null;
            $headers = array_diff_key(array_change_key_case($headers), array_flip(['content-encoding', 'content-language', 'content-length', 'content-location', 'content-type']));
        }
        $target = $next;
    }
    $bytes = base64_decode($data['body'] ?? '');
    if (!empty($args['stream']) && !empty($args['filename'])) {
        file_put_contents($args['filename'], $bytes);
        $bytes = '';
    }
    $response_headers = new WpOrg\Requests\Utility\CaseInsensitiveDictionary();
    foreach (($data['headers'] ?? []) as $name => $value) {
        $response_headers[$name] = $value;
    }
    $cookies = [];
    foreach (($data['setCookies'] ?? []) as $line) {
        $cookies[] = new WP_Http_Cookie($line, $url);
    }
    return [
        'headers' => $response_headers,
        'body' => $bytes,
        'response' => ['code' => (int) $data['status'], 'message' => $data['statusText'] ?? get_status_header_desc((int) $data['status'])],
        'cookies' => $cookies,
        'filename' => $args['filename'] ?? null,
    ];
}

add_filter('pre_http_request', function ($pre, $args, $url) {
    if (false !== $pre) {
        return $pre;
    }
    return monpress_http_request($args, $url, static function ($message) {
        return json_decode((string) post_message_to_js(json_encode($message)), true);
    });
}, 10, 3);
