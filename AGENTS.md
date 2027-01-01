# Blasto Stack Installer development

The user knows at most their domain. Never add a question for a key, token, connection string, ID or invite. Provision or discover it instead. The exceptions are the **email address of the owner**, asked once and kept in the install, **Use my own MySQL**: host, port, database, username and password of a server the customer already has, asked only after they pick that choice, and **Email delivery**: the username, password or application secret of Gmail, Microsoft 365, Apple iCloud, custom SMTP or Cloudflare Email Sending on a self-hosted install, asked only after they pick that provider.

- Keep both front ends equal. New rules belong in `blasto`, and the input and output they need in `src/engine`. Front ends only ask, show and translate.
- Offer MySQL first and mark it recommended. Show costs and get a clear yes before creating anything that is billed.
- Never replace a DNS record, app or database that this installer did not create.
- Secrets go to `secrets.json`, standard input or private temporary files. Never put them in arguments, logs or error text.
- Core owns every account and permission. Never create an owner in another app. A new app signs in through Core: add it to `apps` and `ssoApps` in `blasto/catalog.blasto` and to the checks in `blasto/owners.blasto`, and update `spec/shared-sign-in.blastospec`.
- The desktop and mobile apps are public clients in Core: `nativeClients` in `blasto/owners.blasto`. Register all of them on both targets in every run, check them in `Owners.verify`, and never create or send a secret for them. Keep them the same as in Core and `spec/shared-sign-in.blastospec`.
- Repeated installs must keep client secrets and whatever the customer changed in Core.
- Report expected problems as `Stop` codes with one plain sentence in both languages. Spanish uses formal usted. No em dashes.
- Blasto Node installs compute and AI workers. Refer to its app and its command line, and do not install it here.
- Everything customers receive is compiled and minified production output: no raw source, source maps, tests or specs. This covers the installers (`scripts/bundle-app.js`) and the app packages (`scripts/build-release.js`). `scripts/verify-compiled.js` enforces it in CI. Never weaken or skip that check to make a build pass.

- Pull request builds stay unsigned. A signed installer build, every `v*` tag release and every stack package release must fail without their settings. Keep `scripts/signing.js`, `.github/workflows/package.yml`, `.github/workflows/stack-release.yml`, `.github/workflows/release.yml`, the publish workflows and `docs/CODE_SIGNING.md` in step. The installer app is always the latest GitHub Release. Releases of the stack packages are prereleases.
- Blasto is free. Never add an account, a license, a plan, an identifier or a request to a host of Blasto. The only addresses are the ones of the customer, of the providers they chose and of GitHub.
- An installed copy trusts a release only by its signature. Never use an address, hash or image from outside the signed statement, and never accept an older release.
- Never read, change or delete the Admin app and the website database that an older install left behind. `leftAlone` in `blasto/catalog.blasto` lists them. Keep them out of every backup too, because the way back would replace them.
- Update `docs/RELEASE_MANIFEST.md` and `spec/service.blastospec` together with the manifest and the report to Core. Keep `spec/i18n.blastospec` in step with the locale catalogs.

## Language Requirement (Blasto Only)

- Installer business logic lives only in `blasto/*.blasto`: the app catalog, validation, settings, generated files, encryption choices, clients and roles in Core, and which problem a person is told about. It compiles to `generated/blasto/program.wasm`.
- Do not write, port back or duplicate such logic in JavaScript or TypeScript, including for a quick fix.
- JavaScript is allowed only where the module cannot run: files, processes, network and database connections, the clock, random keys, waiting and retrying, the order of those calls, command-line arguments, the Electron window, the programs that run inside containers and Workers (`src/engine/workers`, the two scripts in `src/engine/compose.js`), build scripts and tests.
- `src/blasto-runtime.js` is the only way into the module. It passes JSON in memory. Never put secrets into its error texts.
- An expected problem is `stop("code")` in Blasto. The bridge turns it into a `Stop` error, so the code needs a sentence in both locale catalogs.
- Put a `test(...)` in `blasto/main.blasto` for every new rule. Run `npm run build:blasto` and `npm run test:blasto`, and commit `generated/blasto` with the sources. `npm run check` compares their checksums in CI without the compiler. Set `BLASTO_BIN` if `blasto` is not on the `PATH`.

Dependency installation, tests, screenshots and packaging run on GitHub Actions.
