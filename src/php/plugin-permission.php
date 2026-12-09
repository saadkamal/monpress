<?php
// The host calls this before granting the file-store bridge to a specific wp-admin request.
// Only request cookies and the operation mapped by the host are accepted as input.
// WordPress's installation bootstrap skips ordinary plugins and theme code for this read-only check.
define('WP_INSTALLING', true);
require '/wordpress/wp-load.php';
$user = wp_validate_auth_cookie('', is_ssl() ? 'secure_auth' : 'auth');
if ($user) {
    wp_set_current_user($user);
    if (current_user_can(getenv('MONPRESS_ADMIN_CAP')) && wp_verify_nonce(getenv('MONPRESS_ADMIN_NONCE'), getenv('MONPRESS_ADMIN_ACTION'))) {
        echo 'allowed';
    }
}
