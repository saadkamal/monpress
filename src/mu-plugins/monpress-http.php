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

add_filter('pre_http_request', function ($pre, $args, $url) {
    if (false !== $pre) {
        return $pre;
    }
    $headers = $args['headers'] ?? [];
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
    $body = $args['body'] ?? null;
    if (is_array($body) || is_object($body)) {
        $body = http_build_query($body);
    }
    $reply = post_message_to_js(json_encode([
        'type' => 'monpress.http',
        'url' => $url,
        'method' => strtoupper($args['method'] ?? 'GET'),
        'headers' => (object) $headers,
        'body' => $body === null || $body === '' ? null : base64_encode((string) $body),
        'timeout' => (float) ($args['timeout'] ?? 5),
        'redirection' => (int) ($args['redirection'] ?? 5),
        'limitResponseSize' => is_numeric($args['limit_response_size'] ?? null) ? (int) $args['limit_response_size'] : null,
        'blocking' => !isset($args['blocking']) || (bool) $args['blocking'],
    ]));
    $data = json_decode((string) $reply, true);
    if (!is_array($data)) {
        return new WP_Error('http_request_failed', 'The site could not reach the network.');
    }
    if (!empty($data['error'])) {
        return new WP_Error('http_request_failed', $data['error']);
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
}, 10, 3);
