=== Migrate to MonPress ===
Tags: migration, export, database, monpress
Requires at least: 6.0
Tested up to: 7.2
Requires PHP: 7.4
Stable tag: 1.0.1
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/old-licenses/gpl-2.0.html

Export a WordPress site’s database, themes, plugins and local media in one ZIP for import into a private MonPress site.

== Description ==

Migrate to MonPress makes a downloadable copy of an existing single-site WordPress installation. It includes posts, pages, users, roles, site settings, supported plugin tables, installed themes and plugins, and supported files from the uploads directory.

The exporter runs on your WordPress host. It sends the ZIP to your browser. You choose where to store it and when to import it. You can import into a self-hosted MonPress installation or use the WordPress import on MonstarX. See the [migration guide](https://github.com/saadkamal/monpress/blob/main/docs/migrate-a-site.md) for destination setup and instructions.

The ZIP can contain private posts, password hashes and credentials stored by other plugins. Store it privately and delete it when you finish. The exporter excludes login sessions, application passwords, password-reset keys and host configuration. Externally hosted media, including images on S3, keeps its existing URLs.

== Installation ==

1. Install and activate Migrate to MonPress on the site you want to move.
2. As an administrator with export permission, open Tools > Migrate to MonPress.
3. Pause edits, uploads and plugin updates for the final copy. Choose Create migration package and save the ZIP.
4. Import that ZIP into a fresh private MonPress site. On MonstarX, open Projects > Import > Import a WordPress site.
5. Check a post, an image, your theme and any important plugin features before switching traffic.

== Frequently Asked Questions ==

= Which sites can I export? =

The exporter supports single-site WordPress installations running MySQL or MariaDB with InnoDB tables. The source host needs the mysqli and ZIP PHP extensions and a writable system temporary directory outside the web root. The destination needs a matching WordPress database schema version.

= Does it copy plugin data? =

It exports compatible custom tables that use the site's WordPress table prefix. If it finds an unsupported schema, such as a table with a trigger, it stops and identifies the table. Data stored by an external service must be handled separately. Test each plugin on the destination.

= How large can a package be? =

The limits are 24 MiB compressed, 64 MiB expanded, 8 MiB per file or table data file, and 8,192 entries. Media already hosted elsewhere does not add its file size to the package.

= Do I need a MonstarX account to export? =

No. Creating the ZIP requires only access to your source WordPress site. You can import it into your own MonPress installation. Creating a hosted project on MonstarX requires a MonstarX account.

== Changelog ==

= 1.0.1 =
* Added installation instructions, package limits and privacy information to the plugin ZIP.
* Made the export screen available for translation.
* Send a private, no-store cache policy for migration downloads on older WordPress versions.
* Allowed bundled themes that include Stylelint configuration files to export. The ZIP omits these development files.

= 1.0.0 =
* First release of the single-site database, theme, plugin and media exporter.
