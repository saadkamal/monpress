# Self-host MonPress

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

## Get notified and apply a MonPress PHP security update

PHP is compiled into the MonPress Worker. Changing WordPress core in the catalog or updating PHP on your laptop leaves the deployed PHP binary unchanged. MonPress maintainers publish the runtime change in the engine repository. The operator of each Cloudflare account deploys it using that account’s existing credentials. On MonstarX, the platform operator handles that rollout.

**Check your site.** In wp-admin, open **Dashboard → MonPress Updates** to see the running WordPress and PHP versions alongside the versions MonPress has tested. Administrators see a dismissible notice on the main Dashboard only when their installed version falls in a published security advisory’s affected range. Dismissal applies to the current administrator and that advisory. Routine releases appear on the updates page. An existing installation gains this screen when its operator first deploys a MonPress revision that includes it.

The Worker requests a small [public release feed](https://raw.githubusercontent.com/saadkamal/monpress/main/updates/stable.json) when an administrator opens either screen. A successful check is cached for 12 hours and an unsuccessful check for one hour. The request carries a fixed user agent and omits the site URL, installed versions, user information and credentials. To disable these checks, add `"MONPRESS_UPDATE_CHECKS": "off"` to the existing `vars` in `wrangler.jsonc` and redeploy. Installed versions remain visible. The setting applies to the MonPress feed only.

**Follow updates outside wp-admin.** Subscribe to [MonPress main commits (Atom)](https://github.com/saadkamal/monpress/commits/main.atom) or watch [GitHub Releases](https://github.com/saadkamal/monpress/releases) for published tags. See the [maintainer procedure](../CONTRIBUTING.md#maintain-wordpress-and-php-updates) for how an upstream release becomes a tested MonPress update.

**Apply an update to a self-hosted site**

1. Record your current deployed Worker version, Git revision, catalog, manifest and Cloudflare configuration. Export and verify a backup. Keep the site secret and other credentials in your existing secret store.
2. Fetch upstream and build from a **specific reviewed commit or release tag** in a clean checkout. In a fork, merge the upstream changes into your deployment branch and review the diff. Retain your site's Worker name, site ID, Durable Object binding and migration history, site URL, visibility, catalog settings, extensions, and signing secret. An update must point at the existing resources to preserve site data.
3. Run `npm ci`, `npm run catalog`, `npm run typecheck`, `npm test`, `npm run build` and `npm run test:live`. Apply any custom catalog options your site uses. Trial the build on a separate staging Worker and Durable Object with a separate secret.
4. From the intended production checkout, use `npx wrangler whoami` to check the account. Deploy the reviewed Worker with its production configuration and existing secret file as described under **Host one site on Cloudflare**. Never rerun initial secret generation for an existing site.
5. In WordPress, open **Tools → Site Health → Info → Server** and check the running PHP version against the release notes. Check a known page and upload, sign into wp-admin, verify the intended anonymous visibility, and generate an export. If the release also updates WordPress, complete any requested database upgrade on staging first.
6. For rollback, redeploy the recorded previous Worker with its matching catalog and manifest. Reverting Worker code does not reverse database or content changes. If data recovery is necessary, use the verified backup and account for edits made since it was taken.

## Update WordPress core, themes and plugins

The [stable feed](../updates/stable.json) lists the default WordPress and PHP versions for this revision. A new site uses Twenty Twenty-Five. WordPress core comes from the official release archive. Core, themes, and plugins are deployed as code. Dashboard file edits, plugin ZIP installation, and background core updates are disabled.

1. Export the existing site and keep its current Worker version and catalog. Use a separate staging Worker and Durable Object for the trial.
2. Pick a published core version. In the command below, replace VERSION with the numeric release. The builder verifies the archive against the official checksum and verifies the SQLite plugin files. Sites using a custom manifest also need its core entry updated through the signed `manifest.set` operation. Preserve the theme and plugin entries. See the [operator API](architecture.md#the-control-plane-api).
   ```sh
   npm run catalog -- --core VERSION
   npm run build
   npm run test:live
   ```
3. Check signed admin access, post edits, uploads and export with your theme and plugins. Run any WordPress database upgrade requested by wp-admin. Deploy the tested catalog with the same Worker name, bindings and site secret. Record the chosen version in your build configuration for future deployments.
4. For a PHP update, update the Playground dependencies, the PHP loader import and pinned binary identity together. Run the full suite against the new binary.

## Bring a theme or plugin

The WordPress template hierarchy, block themes, hooks and plugin APIs run inside WordPress. Twenty Twenty-Five is the default theme. Assets and PHP files are provisioned as site code. An operator can use the signed `code.put` operation with files under `themes/<slug>/` or `plugins/<slug>/`, or provide versioned packs through a catalog manifest. Keep theme directories intact, including `style.css` and the templates. Activate provisioned themes under **Appearance → Themes** and plugins under **Plugins** in wp-admin. Test plugins that depend on MySQL-specific SQL, native PHP extensions, raw sockets, loopback requests or a writable code directory individually. Configure a mail service for features that send email.

## Move to another host

The MonPress export contains `database.sql`, `wp-content/` and restore instructions. On MonstarX, open **Site → Download the WordPress package**. For a local site, run `npm run export-site -- backup.zip`. For a Cloudflare deployment, run the command below with the same site URL, site ID and secret used for wp-admin:

```sh
SITE_URL=https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev SITE_ID=monpress node --env-file=.env.production scripts/export.ts backup.zip
```

Choose a new filename for each export and keep it private. For a fresh PHP/MySQL installation, use the matching WordPress version, import the SQL into an empty database, copy the exported wp-content, and configure database credentials and salts for the destination. If the origin changes, use WP-CLI search-replace to update serialized URLs. Verify the homepage, media, wp-admin and permalink settings before switching traffic.

## Other runtimes

Local Wrangler runs the engine in workerd. The hosted implementation targets Cloudflare Workers and Durable Objects. A port to another edge platform would need compatible storage, alarms, request handling and catalog bindings. Conventional WordPress hosting is a supported export destination.
