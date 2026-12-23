# Blasto Stack Installer development

The user knows at most their domain. Never add a question for a key, token, connection string, ID or invite. Provision or discover it instead. The one exception is **Use my own MySQL**: host, port, database, username and password of a server the customer already has, asked only after they pick that choice.

- Keep both front ends equal. New behavior belongs in `src/engine`. Front ends only ask, show and translate.
- Offer MySQL first and mark it recommended. Show costs and get a clear yes before creating anything that is billed.
- Never replace a DNS record, app or database that this installer did not create.
- Secrets go to `secrets.json`, standard input or private temporary files. Never put them in arguments, logs or error text.
- Core owns every account and permission. Never create an owner in another app. A new app signs in through Core: add it to `services`, `ssoApps` and the checks in `src/engine/owners.js`, and update `spec/shared-sign-in.blastospec`.
- Repeated installs must keep client secrets and whatever the customer changed in Core.
- Report expected problems as `Stop` codes with one plain sentence in both languages. Spanish uses formal usted. No em dashes.
- Blasto Node installs compute and AI workers. Refer to its app and its command line, and do not install it here.
- Everything customers receive is compiled and minified production output: no raw source, source maps, tests or specs. This covers the installers (`scripts/bundle-app.js`) and the app packages (`scripts/build-release.js`). `scripts/verify-compiled.js` enforces it in CI. Never weaken or skip that check to make a build pass.
- Signing stays optional and off by default. A signed build must fail without its settings. Keep `scripts/signing.js`, `.github/workflows/package.yml` and `docs/SIGNING.md` in step.
- Update `docs/ACCOUNT_API.md` and `spec/service.json` together with the wire contract.

Dependency installation, tests, screenshots and packaging run on GitHub Actions.
