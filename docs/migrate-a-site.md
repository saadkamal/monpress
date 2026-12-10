# Move an existing WordPress site into MonPress

Create a private copy from a conventional single-site WordPress installation running MySQL or MariaDB. Your original stays online while you test the copy. The package includes the database, including compatible plugin tables, themes and plugins, as well as files in the local uploads directory. Existing external media URLs, such as S3 URLs, stay external.

## Before you start

Back up the source. Use a destination with the same WordPress database schema version. Some WordPress releases change that schema. If the exporter or importer identifies a version difference, update a **copy** of the source or choose a matching target catalog and retry. Confirm you have permission to move every theme and plugin, including licensed extensions. Migration copies extension code and data; it cannot guarantee that a plugin's queries or integrations run on SQLite or Cloudflare.

This version supports InnoDB single-site tables with compatible schemas. The source plugin checks the database and files and explains what to change when it cannot package them safely. The ZIP limit is **24 MiB compressed**, **64 MiB expanded**, **8 MiB per file or table data file**, and **8,192 entries**. Use the private staging copy to check the fit. For a large media library, keeping externally hosted images at their existing URLs avoids copying their bytes. The package may contain private posts, password hashes, and plugin credentials. Transfer and store it privately.

## 1. Download the migration plugin

On a self-hosted destination, download the installable ZIP from `<SITE_URL>/_monpress/migration-plugin.zip`. If your WordPress installation lives at `/dx/`, use `/dx/_monpress/migration-plugin.zip`. Operators can also build the same ZIP from this repository with `npm ci --ignore-scripts && npm run migration-plugin`. The result is `dist/migrate-to-monpress.zip`.

On the **existing WordPress site**, open **Plugins → Add Plugin → Upload Plugin**, upload the plugin ZIP and activate **Migrate to MonPress**. Open **Tools → Migrate to MonPress** and select **Create migration package**. Save the downloaded site package privately. The plugin reads your site and streams a download back to your browser. It never asks for your Cloudflare credentials.

## 2. Import into a fresh private site

For self-hosting, provision a **new** private MonPress Worker with its own site secret and Durable Object storage. Set `SITE_URL` to the complete destination URL, including any subdirectory. For the final import use the address readers will visit, since the importer writes that address into posts and settings. The signed import requires HTTPS or local loopback. To reserve the site until upload succeeds, set the optional Worker variable `IMPORT_PACKAGE_SHA256` to the lowercase SHA-256 of your downloaded site package before deploying. This also prevents an early preview visit from installing an empty site.

With `.dev.vars` configured for this destination, run:

```sh
npm run import-site -- /private/path/monpress-migration.zip
```

After import, directory-based plugins can be managed in wp-admin. Imported themes and single-file plugins are managed by the operator. An explicit catalog selection for that component replaces its imported copy.

The result includes the package digest, table and row counts, file count, active plugins, theme and warnings. A retry of the same package returns its receipt. A different package needs a new private site. If a schema, path or checksum check fails, the partial copy never goes live.

## 3. Verify the private copy, then switch traffic

Use `npm run admin-link` to open wp-admin. Sign in, edit a draft and verify a real article, its author, a media file, and a plugin feature that reads custom data. Check your SEO metadata, redirects, and URLs under your intended installation path. Check external media access from a browser. The importer preserves database IDs, maps WordPress table prefixes, and updates the source site URL in supported text and serialized WordPress data. Existing sessions, application passwords, and password-reset keys are cleared. Core, the source configuration, infrastructure drop-ins and caches are excluded. Review external credentials, licensed plugins, and integration settings before publication.

On an imported private site, WordPress scheduled events, outgoing mail and HTTP requests through the MonPress bridge are paused. Account for queued jobs and reconnect services before making the site public. For final cutover, briefly pause edits on the source, take a final package, and import it into another fresh private destination. Recheck that copy before switching your route and visibility. Keep the previous host available until the new site is verified.
