# MonPress · WordPress on Cloudflare

[![MonPress on Cloudflare Workers. WordPress core runs on PHP WebAssembly in a Durable Object per site.](docs/assets/monpress-cover.png)](https://monpress.org/)

[![Test MonPress](https://github.com/saadkamal/monpress/actions/workflows/test.yml/badge.svg)](https://github.com/saadkamal/monpress/actions/workflows/test.yml)
[![License: GPL v2 or later](https://img.shields.io/badge/license-GPL--2.0--or--later-36554a)](LICENSE)

**Run real WordPress on [Cloudflare Workers](https://developers.cloudflare.com/workers/) and [Durable Objects](https://developers.cloudflare.com/durable-objects/).** MonPress runs the official, unmodified WordPress core with PHP compiled to WebAssembly. Open wp-admin, edit a page, publish posts and upload media. A Durable Object keeps each site's SQLite database and files across requests and restarts.

Created by [Saad Kamal](https://github.com/saadkamal).

**[Try it on MonstarX](https://monstarx.com/projects)** · **[Self-host on Cloudflare](docs/self-hosting.md)** · **[Changelog](https://github.com/saadkamal/monpress/blob/changelog/CHANGELOG.md)** · **[Website changelog](https://monpress.org/changelog/)** · **[Contribute](CONTRIBUTING.md)**

## Deploy with a coding agent

Give your terminal-capable agent this prompt to deploy a private WordPress site in your own Cloudflare account:

> Deploy MonPress from https://github.com/saadkamal/monpress to my Cloudflare account using https://monpress.org/guides/cloudflare/. Confirm the account and new Worker name, keep the site private, verify anonymous access returns 403, and show me how to open wp-admin securely.

For a laptop trial, follow [Run locally](#run-locally). Browse the [MonPress docs](https://monpress.org/docs/), [FAQ](https://monpress.org/docs/faq/), [agent index](https://monpress.org/llms.txt), or [full manual](https://monpress.org/llms-full.txt).

## Bring an existing WordPress site

Install **Migrate to MonPress** in the source site’s wp-admin to move its database, themes, plugins and uploads to a fresh private Worker. Verify the copy before switching traffic. [Migration instructions, compatibility and package limits](docs/migrate-a-site.md).

## Try the hosted version

MonstarX uses MonPress in production. Sign in, start a project, describe a site and mention **WordPress**. Choose **Build a WordPress site**, then use **WordPress admin** to edit content. Under **Site**, publish it, make it private again, or download the WordPress package. [Hosted WordPress guide](https://docs.monstarx.com/build/wordpress-sites/)

## Run locally

You'll need Node.js 24.18+ and npm 11.16+. Local development runs in workerd without a cloud account.

```sh
git clone https://github.com/saadkamal/monpress.git
cd monpress
npm ci
node scripts/init-local.mjs
npm run catalog
npm run dev
```

Leave that terminal running. In a second terminal in the same directory, run `npm run admin-link` and open the printed link within two minutes. You'll land in the WordPress dashboard. Create a post, restart the dev server and open the site again to see it persist.

## What works today

| Capability | How it works |
| --- | --- |
| Posts, pages, blocks, media and wp-admin | Real WordPress core handles requests. Signed owner links open the standard dashboard. |
| Install in a subdirectory | Self-host WordPress at `https://example.com/dx/` alongside an existing site. Set the public site URL before the first visit. [Subdirectory setup](docs/self-hosting.md#install-under-a-subdirectory) |
| Existing themes and plugins | Site administrators can install plugins from WordPress.org or a ZIP in **Plugins → Add Plugin**. Operators provision themes and can also supply managed plugins. [Installation and compatibility](docs/self-hosting.md#bring-a-theme-or-plugin) |
| WordPress and PHP updates | Open **Dashboard → MonPress Updates** to compare running and tested versions. Affected administrators see a dismissible security notice. Operators deploy WordPress through the catalog and PHP through the Worker. |
| Scheduled events and email | Durable Object alarms run WP-Cron. Connect a mail service for wp_mail. |
| Portability | Export a MySQL dump and wp-content, then restore to a conventional WordPress host. |
| Other platforms | Cloudflare Workers and Durable Objects are the supported hosting target. Wrangler supports local development. Other edge providers would need a runtime adapter. |

**[Apply a PHP security update](docs/self-hosting.md#get-notified-and-apply-a-monpress-php-security-update)** · **[Deploy and update a site](docs/self-hosting.md)** · **[Read the architecture and control-plane API](docs/architecture.md)**

## Contribute

Try a theme, improve a guide or send a focused patch. The contributor guide covers local setup, test selection and how to report theme or plugin compatibility. If MonPress helps you run WordPress, a GitHub star helps other developers discover it. [Contribution guide](CONTRIBUTING.md) · [Open issues](https://github.com/saadkamal/monpress/issues) · [Security reporting](SECURITY.md)

## Credits

Cloudflare provides the compute, storage and scheduling that make this WordPress runtime possible. [Workers](https://developers.cloudflare.com/workers/) receives requests, [Durable Objects](https://developers.cloudflare.com/durable-objects/) persist each site, and [alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) wake WordPress for scheduled tasks. The reference catalog uses [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/). MonstarX operates its managed version with [Workers for Platforms](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/) and an [R2](https://developers.cloudflare.com/r2/) code catalog.

MonPress builds on WordPress, WordPress Playground (the PHP WebAssembly build, its boot and the SQLite integration),
and ideas documented by Pagefeather and HostlessWP. No code from those two projects is used.

## License and attribution

Copyright © 2026 the MonPress contributors, including project creator Saad Kamal. MonPress is free software under the [GNU GPL, version 2 or any later version](LICENSE). Commercial use is welcome. Redistributors must preserve applicable copyright and license notices and follow the GPL's source distribution terms. An optional project credit is “MonPress by Saad Kamal” with a link to this repository.

WordPress, its themes, the SQLite Database Integration plugin, WordPress Playground, PHP and fflate retain their upstream licenses and notices. The catalog and PHP binary are obtained at build time. See [WordPress](https://wordpress.org/about/license/), [WordPress Playground](https://github.com/WordPress/wordpress-playground), [PHP](https://www.php.net/license/) and [fflate](https://github.com/101arrowz/fflate).
