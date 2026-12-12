# Contribute to MonPress

MonPress welcomes first-time contributors. The smallest useful contribution can be a clearer setup step or a report about an existing WordPress theme. Saad Kamal maintains the project and reviews pull requests. Our [code of conduct](CODE_OF_CONDUCT.md) applies throughout the project.

## Pick a change

- For a bug, search [open issues](https://github.com/saadkamal/monpress/issues) and include the expected and observed behavior.
- For theme or plugin compatibility, use the compatibility form. Give the upstream version, runtime version, settings, and a repeatable local example.
- For a larger feature or a new hosting adapter, describe the use case in an issue before investing in the implementation.
- Send vulnerabilities through [private security reporting](SECURITY.md).

## Work locally

Fork the repository, clone your fork and create a branch for the change. Follow the [local setup](README.md#run-locally). For a code change, use Node.js 24.18+ and npm 11.16+:

```sh
npm ci
node scripts/init-local.mjs
npm run typecheck
npm test
npm run catalog
npm run build
npm run test:live
```

The unit tests cover packs, storage, tokens and PHP runtime settings. The live suite starts its own local Worker and checks WordPress installation, wp-admin, post and upload persistence, export and private mode. Set MONPRESS_TEST_PORT if port 8791 is busy. For a documentation change, check links and run any commands you changed. CI needs no cloud credentials.

## Submit and review

Open a pull request against main. Describe the user-visible result, list the checks you ran, and add a regression test when fixing a bug. Keep generated catalogs, local sites, exports, signed links and credentials out of contributions. Changes are contributed under GPL-2.0-or-later. Identify upstream code and retain its notices when relevant.

Maintainers triage bugs and documentation with labels, ask for missing reproduction details, and mark scoped tasks as good first issues. They check the diff, license provenance and CI before merging. For WordPress, PHP or storage upgrades, also exercise an existing site's data and restore a fresh export. Treat other contributors respectfully and discuss the behavior of the code.

## Write a release note

Give your PR a title that describes what changes for a site owner, operator or contributor. For extra context, put a short paragraph under **Release note** in the PR description. Mention any upgrade step that people need to take. Use plain text; the workflow links the note to your PR.

When **saadkamal** merges a PR into `main`, GitHub Actions publishes that paragraph (or the PR title if the field is empty) under **Unreleased** in the [current GitHub changelog](https://github.com/saadkamal/monpress/blob/changelog/CHANGELOG.md). Contributions from forks follow the same rule. The [website changelog](https://monpress.org/changelog/) reads the published file. The workflow also checks for missing entries daily; maintainers can run **Update the public changelog** manually to catch up sooner.

The `changelog` branch is generated. To revise a published note, copy its line into the matching section in [the source on main](https://github.com/saadkamal/monpress/blob/main/CHANGELOG.md), edit the wording and keep its PR link. Each PR appears once and reviewed wording takes precedence.

To publish a version, open a PR that copies the tested entries from the current GitHub changelog into a new `## X.Y.Z - YYYY-MM-DD` section in the source on `main`. Move any matching curated lines out of **Unreleased** and leave the remaining entries there. After the PR merges, tag the tested commit on `main` as `vX.Y.Z` and push the tag. The release workflow publishes that section as the GitHub Release notes. Ordinary PR merges update **Unreleased**.

## Release the migration plugin

The WordPress plugin lives in [migration-plugin/migrate-to-monpress](migration-plugin/migrate-to-monpress) and has its own version. Update the PHP `Version` header, the `Stable tag` and changelog in `readme.txt` together. Build the installable ZIP with `npm ci --ignore-scripts` and `npm run migration-plugin`. Run [Plugin Check](https://wordpress.org/plugins/plugin-check/) against the built plugin on a disposable WordPress site and verify an export through **Tools → Migrate to MonPress**.

For the first directory review, submit `dist/migrate-to-monpress.zip` through the [WordPress.org submission form](https://wordpress.org/plugins/developers/add/). After approval, publish the reviewed plugin files to the assigned [WordPress.org SVN repository](https://developer.wordpress.org/plugins/wordpress-org/how-to-use-subversion/) and tag that version. The ZIP contains the exporter itself. Site migration packages contain private data and must never be submitted.

## Maintain WordPress and PHP updates

The daily **Check upstream WordPress and PHP releases** workflow compares the [stable feed](updates/stable.json) with [WordPress.org’s stable versions](https://api.wordpress.org/core/stable-check/1.0/) and the PHP.net release for our supported PHP series. A failed run reports a version difference or an upstream lookup error. To check locally, run `node scripts/check-upstream.ts`. Review a new major or minor PHP series separately for extension and runtime compatibility.

1. For WordPress, update `wordpress` in the stable feed. The default catalog builder reads this pin and verifies the official archive. For PHP, wait for a compatible WordPress Playground WebAssembly build, update the packages and lockfile, change the loader and binary imports in `src/php-runtime.ts`, and update the release and module digest in `src/php-release.ts`. Set the feed’s `php` to the version reported by the running binary.
2. Run the development checks, try the update against a site with existing posts, uploads and representative extensions, complete any requested database upgrade, and restore a fresh export to native WordPress and MySQL.
3. For a confirmed security patch, include a stable advisory ID, component, first affected version (`from`, inclusive) and first fixed version (`fixed`, exclusive) in the same reviewed PR. Use distinct ranges for backports to different branches. Cite the upstream announcement in the PR. Keep historical IDs stable so a dismissal stays effective. Only list a fix available in a tested MonPress build. The first entries track the [WordPress 7.1 security update](https://wordpress.org/news/2026/11/wordpress-7-1-5-release/) and the [PHP 8.3.37 security update](https://www.php.net/releases/8_3_37.php).
4. Once CI passes and the PR merges, the public feed updates for installations with the dashboard feature. For a tagged release, publish notes with the tested versions, affected range, revision and [operator deployment steps](docs/self-hosting.md#get-notified-and-apply-a-monpress-php-security-update). A site's Cloudflare operator controls deployment.
