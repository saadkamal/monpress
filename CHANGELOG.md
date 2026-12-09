# MonPress changelog

Read the **[current changelog on GitHub](https://github.com/saadkamal/monpress/blob/changelog/CHANGELOG.md)** or **[on monpress.org](https://monpress.org/changelog/)** for the latest merged changes.

Maintainers edit this file to curate notes and prepare tagged versions. The automated changelog combines the entries below with newer PRs merged by Saad Kamal.

## Unreleased

- Install plugins from WordPress.org or a ZIP in wp-admin, then activate, update or delete them. Installed plugins persist across restarts. ([#10](https://github.com/saadkamal/monpress/pull/10))
- Signed logins now require the named WordPress account to exist. Outbound WordPress HTTP requests apply the configured host and safe-URL checks on the initial request and on every redirect. ([#9](https://github.com/saadkamal/monpress/pull/9))
- See running and tested WordPress and PHP versions in Dashboard → MonPress Updates. Administrators can dismiss a security notice after reviewing it. The default WordPress catalog now uses 7.2. ([#8](https://github.com/saadkamal/monpress/pull/8))
