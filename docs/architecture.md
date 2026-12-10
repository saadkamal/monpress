# MonPress runtime architecture

## How a site runs

```
browser ──► site Worker (src/worker.ts) ──► site Durable Object (src/site.ts)
            private until published          PHP 8.3 (WebAssembly) + WordPress
            edge cache for static files      code: read-only packs, copied once from the catalog into the object's storage
                                             data: SQLite file + uploads in the object's storage
```

- **One Worker script and one Durable Object per site.** Durable Objects of one script can share an isolate and its
  128 MB, and PHP needs most of it, so sites never share a script.
- **PHP** is WordPress Playground's build of official PHP 8.3 (`@php-wasm/web-8-3`), unmodified. It is started with
  the loader's `init('WEB')` (workerd has no `window`, so it would otherwise take itself for Node.js) and the module
  compiled at upload time (`instantiateWasm`). `USE_ZEND_ALLOC=0`, PHP's own switch for the system allocator, keeps a
  site inside the isolate: measured on WordPress 7.1.5, the WebAssembly memory stays at 64 MiB through the home page
  and nine wp-admin screens, where the default allocator grew it to 133 MiB.
- **Operator-managed code** comes from the catalog: WordPress core, themes and plugins as packs (`src/pack-format.ts`), each file
  compressed on its own. A site copies each pack it runs from the catalog into its own storage once, checked against
  the pack's checksum, in 1 MiB parts per file (`src/pack-store.ts`); later boots read only the packs' indexes, and
  packs the site no longer runs are removed. Every file is created at boot at its real size and its bytes are read
  from storage and decompressed only when PHP first reads it (`src/lazy-fs.ts`); a page reads about 750 of the ~3,800
  files, and the bytes PHP has read are dropped again past 16 MiB. Stylesheets, scripts, images and fonts are streamed
  straight from storage without PHP (`src/static-files.ts`), and cached at Cloudflare's edge once the site is public.
- **Administrator-installed plugins** use WordPress’s upgrader. MonPress saves each successful installation as a package in the site’s own Durable Object. A restart mounts the installed files from that store. Operator-supplied packages stay under control of the catalog or site-code API.
- **Memory.** A site's isolate has 128 MB: PHP's 64 MiB of WebAssembly memory, the files PHP has read, and the rest
  of the Worker. The packs (about 31 MB compressed for WordPress 7.1.5 and Twenty Twenty-Five, most of it scripts,
  images and fonts only browsers ask for) were held in memory until 20 November 2026; with them, a site under a
  build on UAT was reset by Cloudflare again and again. They are never in memory now, and measured on real
  Cloudflare the memory a site holds besides PHP fell by those 31 MB. The first boot with a new pack copies it in
  (about 5 s for a new site); a restart reads nothing from the catalog but the small SQLite plugin.
- **Data** is WordPress's SQLite database (WordPress's own SQLite Database Integration, as in WordPress Playground),
  uploads and translations, kept in the Durable Object's storage in 32 KB blocks (`src/file-store.ts`). Each request's
  changes are saved in one synchronous transaction before its response leaves, so a request's changes are kept all
  together or not at all. SQLite runs unmodified inside PHP: transactions, savepoints and functions work, and there is
  no SQL translation of our own.
- **Code never comes from a request.** A PHP file a request writes is not saved; code changes come through the
  catalog or the control plane only.

## What MonPress changes, and where

| WordPress expects | MonPress gives it | How |
| --- | --- | --- |
| A PHP server | PHP 8.3 in WebAssembly | Playground's official build, unmodified |
| MySQL | SQLite | WordPress's SQLite Database Integration (`db.php` drop-in, installed by Playground's boot) |
| A writable disk | Packs (read-only code) and the object's storage (data) | Outside PHP |
| An HTTP stack | `fetch()` | `pre_http_request` filter (`src/mu-plugins/monpress-http.php`) |
| `mail()` | The host's mail service | `pre_wp_mail` filter, so `wp_mail()` and its filters still run |
| WP-Cron on page loads | A Durable Object alarm, set to when the next event is due, that runs `wp-cron.php` as a system cron would (no `doing_wp_cron` of its own, so WordPress takes its own lock); events still due right after a run are tried again in 5 minutes | `DISABLE_WP_CRON` and a `shutdown` action |
| Login with a password | A signed link from the control panel, then WordPress's own login cookie | `init` action calling `wp_set_auth_cookie()` |
| `db-path.php` written by the SQLite plugin | Written by MonPress at every boot | The store never saves PHP files |
| A clock that moves while code runs | Every reading a little later than the last (Cloudflare's clock stands still until the isolate waits on I/O, and `uniqid()` waits for the microsecond to change) | PHP's clock imports, at instantiation (`src/moving-clock.ts`) |

The operator installs themes through the catalog or the site-code API. Runtime limitations include raw
sockets (`fsockopen`, `curl_*` to other hosts), a request to the site's own pages that waits for the answer (a
non-blocking one, such as WP-Cron's spawn, runs right after), and more than one PHP request at a time per site.

### Outbound WordPress HTTP requests

MonPress checks the site’s `WP_HTTP_BLOCK_EXTERNAL` and `WP_ACCESSIBLE_HOSTS` settings before each request,
including redirects and nonblocking calls. The safe WordPress HTTP functions also apply the site’s safe-port
and external-host filters. Each redirect is checked before the Worker follows it. A change of origin drops
cookies, authorization and other custom headers.

PHP-WASM gives hostnames synthetic addresses. For safe requests to external names, MonPress asks Cloudflare’s
public DNS-over-HTTPS resolver for A and AAAA records. Only the hostname is sent to the resolver. If the lookup
fails, the request fails closed. WordPress host exceptions can explicitly permit nonpublic addresses.
The Worker’s `fetch()` resolves the hostname again when it connects. A DNS check cannot pin that connection
to the addresses returned earlier. Operators who require network isolation must also enforce destination
restrictions at egress, including on self-hosted development networks.

## The control-plane API

The endpoints below are relative to the WordPress install. For instance, a site at `https://example.com/dx` uses `https://example.com/dx/_monpress/ops` and `https://example.com/dx/_monpress/login`. Its wp-admin dashboard is `/dx/wp-admin/`.

Everything a control panel does goes through `POST /_monpress/ops` with `Authorization: Bearer <ops token>`, a token
signed with the site's secret (`src/tokens.ts`):

| op | Does |
| --- | --- |
| `export` | Returns a ZIP with a MySQL database dump, wp-content and restore instructions |
| `status` | Versions (`phpRelease`: the exact PHP release, from `src/php-release.ts`), whether WordPress is installed, storage and memory figures |
| `php` | Runs PHP in the site (`require '/wordpress/wp-load.php'` for WordPress's API); changes are saved |
| `code.put`, `code.delete`, `code.list` | The site's own theme and plugin files (`themes/<slug>/…`, `plugins/<slug>/…`) |
| `manifest.set` | The catalog components the site runs (core, themes, plugins); takes effect on the next request |

`GET /_monpress/login?token=<login token>` signs in the WordPress account named in the token's `u` claim, with that
account's existing role. An owner link omits `u` and opens wp-admin as the site's first administrator. On success,
the browser also receives the preview cookie for a private site. An invalid or unknown login receives HTTP 403
without a WordPress session or preview cookie.

`GET /_monpress/preview/<preview token>/<page>` is a preview link: it sets that cookie and continues to `/<page>`, so a
control panel can add the page to show to the link's end (`/_monpress/preview/<token>` + `/about/`). The older
`/<page>?monpress_preview=<token>` still works. Without the cookie a private site answers 403 "Coming soon", and inside
a frame that page also posts `{ monpress: 'private' }` to the page around it, so the control panel can say what is
happening instead of showing it.

## Site configuration

| Variable | |
| --- | --- |
| `SITE_ID`, `SITE_SECRET` | The site's identity and the secret its tokens and WordPress salts derive from |
| `SITE_URL` | The public WordPress address, including an optional installation path such as `https://example.com/dx` |
| `SITE_TITLE`, `SITE_LANGUAGE`, `ADMIN_EMAIL`, `ADMIN_USER` | Used by the installer on the first visit |
| `VISIBILITY` | `public` once published; otherwise only people with a preview cookie see the site |
| `MAIL_URL`, `MAIL_TOKEN` | Where email goes |
| `CATALOG` (R2) or `ASSETS` | The code catalog |
| `PHP_INI`, `PHP_ENV` | JSON overrides for tuning. PHP sessions stay off whatever `PHP_INI` says (`src/php-ini.ts`), since WordPress uses its own login cookies |

### Import a private migration package

Send the site package as the raw body of a signed `POST <SITE_URL>/_monpress/ops` with `Content-Type: application/zip`. The destination must be a fresh private site. Set `IMPORT_PACKAGE_SHA256` to reserve it for one package. To confirm where WordPress will point imported links, send the full canonical URL, including its trailing slash, in `X-MonPress-Target-URL`. A mismatch returns HTTP 409 before import.

The engine stages the checked entries privately and converts the supported MySQL schema through WordPress’s SQLite driver. It commits the database, files, code packs and receipt in one storage transaction. A signed status request returns the receipt under `migration`, including the canonical address used during import. [Create and verify a site package](migrate-a-site.md).
