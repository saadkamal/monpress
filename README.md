# MonPress

MonPress runs stock WordPress on Cloudflare Workers. PHP runs as WebAssembly, and each site's Durable Object persists its database and uploads. You can edit pages in wp-admin and export the database and wp-content to a conventional WordPress host. Created by [Saad Kamal](https://github.com/saadkamal) and originally developed for MonstarX.

## Run your first site

Use Node.js 24.18 or later and npm 11.16 or later. Local development uses Wrangler's local runtime. You can try it without a Cloudflare or MonstarX account.

```sh
git clone https://github.com/saadkamal/monpress.git
cd monpress
npm ci
node scripts/init-local.mjs
npm run catalog
npm run dev
```

The site starts private at `http://127.0.0.1:8787`. In a second terminal, run `npm run admin-link` from the same directory and open the printed URL. This two-minute link signs you into wp-admin. Keep it private. The first visit installs WordPress. Local site data persists under `.wrangler/` between restarts.

## Host one site on Cloudflare

The reference setup uses one Worker, one SQLite-backed Durable Object and Workers Static Assets for the code catalog. Use a Workers Paid account for the configured CPU allowance. See [Cloudflare's limits](https://developers.cloudflare.com/workers/platform/limits/) and [pricing](https://developers.cloudflare.com/workers/platform/pricing/).

1. In `wrangler.jsonc`, set a unique Worker `name` and choose your `SITE_TITLE`. Keep a stable `SITE_ID`. Set `ADMIN_EMAIL` to the site owner's address under `vars` before installation. Use a dedicated Worker name for each site.
2. Run `npm ci` and `npm run catalog`. Authenticate Wrangler to the intended account (`npx wrangler login`, then `npx wrangler whoami`).
3. Create a separate production secret file once, store a backup in your password manager, then deploy the Worker and its catalog:

   ```sh
   node --input-type=module -e 'import {writeFileSync} from "node:fs"; import {randomBytes} from "node:crypto"; writeFileSync(".env.production","SITE_SECRET="+randomBytes(32).toString("hex")+"\n",{flag:"wx",mode:0o600})'
   npx wrangler deploy --config wrangler.jsonc --secrets-file .env.production
   ```

4. Set `SITE_URL` under `vars` to the HTTPS origin Wrangler assigned to your site, then deploy the same configuration again. Generate your admin link locally using that exact address. If you changed `SITE_ID`, supply the same value here:

   ```sh
   SITE_URL=https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev SITE_ID=monpress node --env-file=.env.production scripts/admin-link.ts
   ```

5. Set `VISIBILITY` to `public` in the Worker configuration and redeploy when ready. Set it to `private` and redeploy to restrict access again. Keep the same secret and Worker identity on upgrades.

The MonstarX hosted service uses an R2 catalog and provisions sites in Workers for Platforms. This single-site configuration uses the static assets binding instead. Other hosts would need equivalents for Durable Object storage, alarms, the catalog and the Worker runtime. The bundled WordPress export is the supported route to a conventional PHP/MySQL host.

## Development checks

```sh
npm run typecheck
npm test
npm run catalog
npm run build
npm run test:live
```

The live suite boots an isolated WordPress install, exercises wp-admin, checks posts and uploads after a restart, verifies privacy and generates a WordPress export.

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
- **Code** comes from the catalog: WordPress core, themes and plugins as packs (`src/pack-format.ts`), each file
  compressed on its own. A site copies each pack it runs from the catalog into its own storage once, checked against
  the pack's checksum, in 1 MiB parts per file (`src/pack-store.ts`); later boots read only the packs' indexes, and
  packs the site no longer runs are removed. Every file is created at boot at its real size and its bytes are read
  from storage and decompressed only when PHP first reads it (`src/lazy-fs.ts`); a page reads about 750 of the ~3,800
  files, and the bytes PHP has read are dropped again past 16 MiB. Stylesheets, scripts, images and fonts are streamed
  straight from storage without PHP (`src/static-files.ts`), and cached at Cloudflare's edge once the site is public.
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

Not supported yet: installing plugins or themes from wp-admin (they come from the catalog; `DISALLOW_FILE_MODS`), raw
sockets (`fsockopen`, `curl_*` to other hosts), a request to the site's own pages that waits for the answer (a
non-blocking one, such as WP-Cron's spawn, runs right after), and more than one PHP request at a time per site.

## The control-plane API

Everything a control panel does goes through `POST /_monpress/ops` with `Authorization: Bearer <ops token>`, a token
signed with the site's secret (`src/tokens.ts`):

| op | Does |
| --- | --- |
| `export` | Returns a ZIP with a MySQL database dump, wp-content and restore instructions |
| `status` | Versions (`phpRelease`: the exact PHP release, from `src/php-release.ts`), whether WordPress is installed, storage and memory figures |
| `php` | Runs PHP in the site (`require '/wordpress/wp-load.php'` for WordPress's API); changes are saved |
| `code.put`, `code.delete`, `code.list` | The site's own theme and plugin files (`themes/<slug>/…`, `plugins/<slug>/…`) |
| `manifest.set` | The catalog components the site runs (core, themes, plugins); takes effect on the next request |

`GET /_monpress/login?token=<login token>` signs the owner into wp-admin and sets the preview cookie that lets them see
a site that is not public yet.

`GET /_monpress/preview/<preview token>/<page>` is a preview link: it sets that cookie and continues to `/<page>`, so a
control panel can add the page to show to the link's end (`/_monpress/preview/<token>` + `/about/`). The older
`/<page>?monpress_preview=<token>` still works. Without the cookie a private site answers 403 "Coming soon", and inside
a frame that page also posts `{ monpress: 'private' }` to the page around it, so the control panel can say what is
happening instead of showing it.

## Site configuration

| Variable | |
| --- | --- |
| `SITE_ID`, `SITE_SECRET` | The site's identity and the secret its tokens and WordPress salts derive from |
| `SITE_URL` | The address WordPress knows itself by |
| `SITE_TITLE`, `SITE_LANGUAGE`, `ADMIN_EMAIL`, `ADMIN_USER` | Used by the installer on the first visit |
| `VISIBILITY` | `public` once published; otherwise only people with a preview cookie see the site |
| `MAIL_URL`, `MAIL_TOKEN` | Where email goes |
| `CATALOG` (R2) or `ASSETS` | The code catalog |
| `PHP_INI`, `PHP_ENV` | JSON overrides for tuning. PHP sessions stay off whatever `PHP_INI` says (`src/php-ini.ts`), since WordPress uses its own login cookies |

## Credits

MonPress builds on WordPress, WordPress Playground (the PHP WebAssembly build, its boot and the SQLite integration),
and ideas documented by Pagefeather and HostlessWP. No code from those two projects is used.

## License and attribution

Copyright © 2026 the MonPress contributors, including project creator Saad Kamal. MonPress is free software under the [GNU GPL, version 2 or any later version](LICENSE). Commercial use is welcome. Redistributors must preserve applicable copyright and license notices and follow the GPL's source distribution terms. An optional project credit is “MonPress by Saad Kamal” with a link to this repository.

WordPress, its themes, the SQLite Database Integration plugin, WordPress Playground, PHP and fflate retain their upstream licenses and notices. The catalog and PHP binary are obtained at build time. See [WordPress](https://wordpress.org/about/license/), [WordPress Playground](https://github.com/WordPress/wordpress-playground), [PHP](https://www.php.net/license/) and [fflate](https://github.com/101arrowz/fflate).
