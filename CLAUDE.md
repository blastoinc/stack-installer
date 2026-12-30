# Blasto Stack Installer

Follow [AGENTS.md](AGENTS.md). [docs/MAINTAINERS.md](docs/MAINTAINERS.md) explains how an install works and its known limits. The BlastoSpec files are [spec/service.blastospec](spec/service.blastospec), [spec/i18n.blastospec](spec/i18n.blastospec), [spec/email.blastospec](spec/email.blastospec), [spec/theme.blastospec](spec/theme.blastospec) and [spec/shared-sign-in.blastospec](spec/shared-sign-in.blastospec), which defines how the apps sign in through Core. Every install and repair also registers the eight desktop and mobile apps there as public clients, never with a secret.

Blasto is free. The installer has no account, license or tracking, and it downloads only from GitHub. [docs/RELEASE_MANIFEST.md](docs/RELEASE_MANIFEST.md) describes the signed manifest that it trusts.

## Language Requirement (Blasto Only)

The rules of the installer are written in [Blasto](https://github.com/blastoinc/blasto): `blasto/*.blasto`, compiled to `generated/blasto/program.wasm`. Every new or changed rule goes there. Never move one back to JavaScript or TypeScript, and never add one there. JavaScript stays the thin bridge for files, processes, the network, the command line and the Electron window. [AGENTS.md](AGENTS.md) has the exact boundary.

After every change in `blasto/`, run `npm run build:blasto` and `npm run test:blasto` and commit `generated/blasto` with it. `npm run check` fails when they do not match.

## Customer packages

Customer packages contain only compiled, minified output, with no raw source, source maps, tests or specs. CI enforces this with `scripts/verify-compiled.js`.
