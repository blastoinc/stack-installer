# Blasto Stack Installer development

The user knows at most their domain. Never add a question for a key, token, connection string, ID or invite. Provision or discover it instead. The exceptions are **Use my own MySQL**: host, port, database, username and password of a server the customer already has, asked only after they pick that choice, and **Email delivery**: the username, password or application secret of Gmail, Microsoft 365, Apple iCloud, custom SMTP or Cloudflare Email Sending on a self-hosted install, asked only after they pick that provider.

- Keep both front ends equal. New behavior belongs in `src/engine`. Front ends only ask, show and translate.
- Offer MySQL first and mark it recommended. Show costs and get a clear yes before creating anything that is billed.
- Never replace a DNS record, app or database that this installer did not create.
- Secrets go to `secrets.json`, standard input or private temporary files. Never put them in arguments, logs or error text.
- Core owns every account and permission. Never create an owner in another app. A new app signs in through Core: add it to `services`, `ssoApps` and the checks in `src/engine/owners.js`, and update `spec/shared-sign-in.blastospec`.
- The desktop and mobile apps are public clients in Core: `nativeClients` in `src/engine/services.js`. Register all of them on both targets in every run, check them in `Owners.verify`, and never create or send a secret for them. Keep them the same as in Core and `spec/shared-sign-in.blastospec`.
- Repeated installs must keep client secrets and whatever the customer changed in Core.
- Report expected problems as `Stop` codes with one plain sentence in both languages. Spanish uses formal usted. No em dashes.
- Blasto Node installs compute and AI workers. Refer to its app and its command line, and do not install it here.
- Everything customers receive is compiled and minified production output: no raw source, source maps, tests or specs. This covers the installers (`scripts/bundle-app.js`) and the app packages (`scripts/build-release.js`). `scripts/verify-compiled.js` enforces it in CI. Never weaken or skip that check to make a build pass.
- Always put [core-safety](https://github.com/blastoinc/core-safety) in front of every Blasto Core install, including retries and upgrades. Use `enforce` mode and fail closed on content requests. Keep Core private and route every caller through core-safety, including Command Center. Generate Ed25519 keys and require signed attestations. Never trust client-supplied `X-Core-Safety-*` headers or ask for signing keys.

- Signing stays optional and off by default. A signed build must fail without its settings. Keep `scripts/signing.js`, `.github/workflows/package.yml` and `docs/SIGNING.md` in step.
- Update `docs/ACCOUNT_API.md` and `spec/service.blastospec` together with the wire contract. Keep `spec/i18n.blastospec` in step with the locale catalogs.

Dependency installation, tests, screenshots and packaging run on GitHub Actions.
