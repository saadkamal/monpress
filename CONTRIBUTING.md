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
