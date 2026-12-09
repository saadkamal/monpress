<?php
// The live suite does not ship a third-party plugin. These types capture the public AWS HTTP-handler contract.
namespace DeliciousBrains\WP_Offload_Media\Aws3\GuzzleHttp\Promise {
    class FulfilledPromise { public function __construct(public $result) {} }
    class RejectedPromise { public function __construct(public $reason) {} }
}
namespace DeliciousBrains\WP_Offload_Media\Aws3\GuzzleHttp\Psr7 {
    class Utils {
        public static function copyToString($stream, $limit) { return substr($stream->bytes, 0, $limit); }
    }
    class Response { public function __construct(public $status, public $headers, public $body) {} }
}
namespace {
    require_once '/wordpress/wp-load.php';

    function check_offload($condition, $message) {
        if (!$condition) {
            throw new \RuntimeException($message);
        }
    }

    $request = new class {
        public $scheme = 'https';
        public $bytes = "a\0\xffb";
        public $declaredSize = null;
        public function getSize() { return $this->declaredSize; }
        public function isSeekable() { return false; }
        public function getUri() { return $this; }
        public function getScheme() { return $this->scheme; }
        public function getUserInfo() { return ''; }
        public function __toString() { return $this->scheme . '://bucket.example/object.png'; }
        public function getMethod() { return 'PUT'; }
        public function getBody() { return $this; }
        public function getHeaders() { return ['Authorization' => ['fixture-signature']]; }
        public function getHeaderLine($name) { return implode(', ', $this->getHeaders()[$name]); }
    };

    $handler = apply_filters('as3cf_aws_init_client_args', [])['http_handler'];
    $explicit = ['http_handler' => 'operator_handler'];
    check_offload(apply_filters('as3cf_aws_init_client_args', $explicit) === $explicit, 'Operator transport was replaced');

    $calls = 0;
    $status = 200;
    $replyBody = 'S3 reply';
    add_filter('pre_http_request', function ($pre, $args, $url) use (&$calls, &$status, &$replyBody, $request) {
        $calls++;
        check_offload($args['reject_unsafe_urls'] && $args['redirection'] === 0, 'Signed destination was not protected');
        check_offload($url === (string) $request && $args['method'] === 'PUT', 'Signed request target changed');
        check_offload($args['headers']['Authorization'] === 'fixture-signature' && $args['body'] === $request->bytes, 'Signed request or binary contents changed');
        return [
            'response' => ['code' => $status, 'message' => 'fixture'],
            'headers' => ['etag' => 'fixture-etag'],
            'body' => $replyBody,
        ];
    }, 1, 3);

    $success = $handler($request, []);
    check_offload($success->result->status === 200 && $success->result->headers['etag'] === 'fixture-etag', 'S3 response headers were lost');
    foreach ([307, 403, 404] as $status) {
        $failure = $handler($request, []);
        check_offload($failure->reason['response']->status === $status && $failure->reason['response']->body === 'S3 reply', 'S3 error or redirect reported as success');
    }
    $request->scheme = 'http';
    $denied = $handler($request, []);
    check_offload(isset($denied->reason['exception']) && $calls === 4, 'Credentials could be sent over HTTP');
    $request->scheme = 'https';
    $request->declaredSize = 8 * MB_IN_BYTES + 1;
    check_offload(isset($handler($request, [])->reason['exception']) && $calls === 4, 'A declared oversized body was sent');
    $request->declaredSize = null;
    $request->bytes = str_repeat('x', 8 * MB_IN_BYTES + 1);
    check_offload(isset($handler($request, [])->reason['exception']) && $calls === 4, 'An oversized unknown-length stream was sent');
    $request->bytes = 'ok';
    $status = 200;
    $replyBody = str_repeat('x', 8 * MB_IN_BYTES + 1);
    check_offload(isset($handler($request, [])->reason['exception']) && $calls === 5, 'An oversized response was accepted');
    echo 'ok';
}
