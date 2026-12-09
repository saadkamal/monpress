<?php
/**
 * Plugin Name: MonPress S3 transport for WP Offload Media
 * Description: Sends the plugin's already-signed S3 requests through the WordPress HTTP API.
 * License: GPL-2.0-or-later
 */

use DeliciousBrains\WP_Offload_Media\Aws3\GuzzleHttp\Promise\FulfilledPromise;
use DeliciousBrains\WP_Offload_Media\Aws3\GuzzleHttp\Promise\RejectedPromise;
use DeliciousBrains\WP_Offload_Media\Aws3\GuzzleHttp\Psr7\Response;
use DeliciousBrains\WP_Offload_Media\Aws3\GuzzleHttp\Psr7\Utils;

if (!function_exists('post_message_to_js')) {
    return;
}

add_filter('as3cf_aws_init_client_args', static function ($args) {
    if (!isset($args['handler']) && !isset($args['http_handler'])) {
        $args['http_handler'] = 'monpress_offload_media_request';
    }
    return $args;
});

/** AWS handles signing, retries and region selection. Never forward a signed request through an HTTP redirect. */
function monpress_offload_media_request($request, array $options) {
    try {
        $uri = $request->getUri();
        if ($uri->getScheme() !== 'https' || $uri->getUserInfo() !== '') {
            throw new RuntimeException('MonPress requires a public HTTPS endpoint for S3.');
        }
        // The WP HTTP bridge transfers one complete binary body between PHP and the Worker.
        // Bound each part before buffering it, including streams without Content-Length.
        $limit = 8 * MB_IN_BYTES;
        $stream = $request->getBody();
        if ($stream->getSize() > $limit) {
            throw new LengthException('An individual MonPress S3 request can transfer up to 8 MiB.');
        }
        if ($stream->isSeekable()) {
            $stream->rewind();
        }
        $body = Utils::copyToString($stream, $limit + 1);
        if (strlen($body) > $limit) {
            throw new LengthException('An individual MonPress S3 request can transfer up to 8 MiB.');
        }
        $headers = [];
        foreach (array_keys($request->getHeaders()) as $name) {
            $headers[$name] = $request->getHeaderLine($name);
        }
        $reply = wp_safe_remote_request((string) $uri, [
            'method' => $request->getMethod(),
            'headers' => $headers,
            'body' => $body,
            'limit_response_size' => $limit + 1,
            'timeout' => $options['timeout'] ?? 30,
            'redirection' => 0,
            'decompress' => false,
        ]);
        if (is_wp_error($reply)) {
            return new RejectedPromise(['exception' => new RuntimeException($reply->get_error_message()), 'connection_error' => true]);
        }
        $status = wp_remote_retrieve_response_code($reply);
        $received = wp_remote_retrieve_headers($reply);
        $receivedBody = wp_remote_retrieve_body($reply);
        if (strlen($receivedBody) > $limit) {
            throw new LengthException('An individual MonPress S3 response can transfer up to 8 MiB.');
        }
        $response = new Response($status, $received instanceof Traversable ? iterator_to_array($received) : $received, $receivedBody);
        if ($status < 200 || $status >= 300) {
            return new RejectedPromise(['exception' => new RuntimeException('S3 returned HTTP ' . $status), 'response' => $response]);
        }
        // The SDK translates GetObject's SaveAs argument to a Guzzle sink.
        if (isset($options['sink'])) {
            $sink = $options['sink'];
            $stream = Utils::streamFor(is_string($sink) ? Utils::tryFopen($sink, 'w+b') : $sink);
            Utils::copyToStream($response->getBody(), $stream);
            if ($stream->isSeekable()) {
                $stream->rewind();
            }
            $response = $response->withBody($stream);
        }
        return new FulfilledPromise($response);
    } catch (Throwable $error) {
        return new RejectedPromise(['exception' => $error]);
    }
}
