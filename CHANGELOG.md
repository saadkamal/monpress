# MonPress changelog

Changes that Saad Kamal has merged into the public MonPress engine. Entries under **Unreleased** are available on `main`. Read the [website changelog](https://monpress.org/changelog/) or the [self-hosting guide](https://github.com/saadkamal/monpress/blob/main/docs/self-hosting.md).

## Unreleased

- Migrate to MonPress 1.0.1 includes installation and privacy guidance in the plugin ZIP, supports translations on its export screen, and sends private download headers on older WordPress versions. Sites using bundled themes with Stylelint settings can now export them. ([#20](https://github.com/saadkamal/monpress/pull/20))
- The native WordPress restore check now handles large home pages reliably. ([#19](https://github.com/saadkamal/monpress/pull/19))
- Public images, stylesheets and scripts now load on Cloudflare Workers for Platforms when the default cache is disabled. Update the MonPress Worker to apply the fix. ([#17](https://github.com/saadkamal/monpress/pull/17))
- Move a single WordPress site from MySQL or MariaDB into a fresh private MonPress installation. Install Migrate to MonPress in the source wp-admin, download a checked package, and import it with \`npm run import-site\`. The receipt compares table counts and identifies the active theme and plugins so you can verify the copy before switching traffic. ([#16](https://github.com/saadkamal/monpress/pull/16))
- You can now install self-hosted MonPress under a path such as /dx/ or /team/blog/ on an existing domain. Set SITE\_URL to the full public address before the first visit. The dashboard, posts, uploads, preview links and export command use that path. ([#14](https://github.com/saadkamal/monpress/pull/14))
- Fix Install Now in wp-admin on HTTPS sites. Administrators can install plugins using their usual WordPress login after the site operator updates the MonPress runtime. ([#12](https://github.com/saadkamal/monpress/pull/12))
- Follow changes on GitHub and monpress.org as soon as the maintainer merges them. Each changelog entry links back to the pull request. ([#11](https://github.com/saadkamal/monpress/pull/11))
- Install plugins from WordPress.org or a ZIP in wp-admin, then activate, update or delete them. Installed plugins persist across restarts. ([#10](https://github.com/saadkamal/monpress/pull/10))
- Signed logins now require the named WordPress account to exist. Outbound WordPress HTTP requests apply the configured host and safe-URL checks on the initial request and on every redirect. ([#9](https://github.com/saadkamal/monpress/pull/9))
- See running and tested WordPress and PHP versions in Dashboard → MonPress Updates. Administrators can dismiss a security notice after reviewing it. The default WordPress catalog now uses 7.2. ([#8](https://github.com/saadkamal/monpress/pull/8))
