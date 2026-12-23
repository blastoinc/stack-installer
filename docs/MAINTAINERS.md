# Maintainer guide

## Structure

| Path | Purpose |
| --- | --- |
| `src/engine` | The install. No user interface and no wording. Problems are `Stop` errors with a code. |
| `src/engine/workers` | Two small Workers that the installer uploads itself. Each file is one module without imports. |
| `src/cli`, `src/gui` | Two front ends for the same engine. |
| `src/shared` | English and Spanish text. |
| `release.json`, `scripts/build-release.js` | Builds the app packages that customers download. |
| `scripts/bundle-app.js` | Bundles and minifies `src` into `dist-app`, the only Blasto code in the installers. |
| `scripts/verify-compiled.js` | Fails CI when a customer package contains raw source, source maps, tests or specs, or a companion Worker that is not minified. |

State lives in `~/.blasto/stack`. `state.json` records what was created, `secrets.json` holds generated values and the password of a customer's own MySQL server, and is readable only by the user, and `install.log` is redacted. Deleting this folder makes the installer forget an existing install, so move it rather than delete it.

## What happens on Cloudflare

1. Wrangler signs in through the browser. Cloudflare variables already set in the environment are ignored.
2. Packages are downloaded and checked against their SHA-256.
3. The database is created. For MySQL, `pscale` (a pinned download) signs in through the browser and creates a `PS_10` database billed to the Cloudflare account. Hyperdrive caching is off, because the apps must read their own writes. All apps share one database and one Hyperdrive configuration, since their table names differ. With **Use my own MySQL** there is no `pscale` step. Hyperdrive points at the customer's server, also without caching.
4. Wrangler uploads each app. The installer connects public addresses and creates first sign-ins through those addresses immediately. Admin goes first. It issues the short-lived invite that the other five apps require.
5. With D1, the installer reads the table names of each database and stops with `databaseIncomplete` if an app has not created its tables. Command Center creates them on its first signed-in request, so the installer opens `GET /api/home` as the owner first. A new app or table belongs in `d1Tables` in `src/engine/services.js`.
6. The final check runs. See below.

`wrangler deploy --domain` replaces existing DNS records without asking when it runs unattended. The installer attaches addresses through the API instead, with DNS replacement disabled.

### Companion Workers

| Worker | Purpose |
| --- | --- |
| `blasto-vibe-heartbeat` | A Cron Trigger that tells Vibe every minute that the worker, Core and Bots connections are set up. Vibe forgets a service after five minutes. It reaches Vibe through its `VIBE` service binding, not over the public address. The heartbeat shows that the installer linked the service. It does not test whether Core or Bots is running. |
| `blasto-command-center-identity` | Signs the owner in to Command Center, which asks it for `GET /session` through its `IDENTITY` binding. A route sends `/api/auth/*` on the Command Center address to this Worker, so the cookie works for both. The owner is claimed with `POST /api/auth/setup` and an invite from Admin. |

Vibe accepts a different secret for each service: `VIBE_WORKER_TOKEN`, `VIBE_CORE_TOKEN` and `VIBE_BOTS_TOKEN`. Do not give Vibe `CORE_API_TOKEN`, because it would then expect that one for Core. A new Cron Trigger can take several minutes to start, so the installer sends the first heartbeats itself.

`scripts/bundle-app.js` minifies both Workers without source maps. `scripts/verify-compiled.js` fails if one is missing, has comments or indentation, or refers to a source map. Keep template text in these files free of indentation, because minifying does not change it.

## Links between the apps

Bots and Pulse get `CORE_URL`, `VIBE_URL` and `CORE_API_TOKEN` in their environment. After both have an owner, the installer also creates a Core token for that owner and saves `core_url`, `core_token` and `vibe_url` with `PUT /api/settings` in Bots and `PATCH /api/settings` in Pulse. It does this once per app, so later changes by the customer stay.

## The final check

The `verify` step runs on both targets. For every app it reads the health address, signs in with the generated password and reads the setup state. It stops with `verifyFailed` and the name of the app if something is unfinished. The result is saved only after this step.

| App | Must be complete |
| --- | --- |
| Admin | Signed-in session |
| Core | `owner`, `storage` |
| Bots | `owner`, `storage`, `services` |
| Pulse | `owner`, `core`, `vibe` |
| Vibe on Cloudflare | `owner`, `storage`, `worker`, `services` |
| Vibe on-premise | The gateway refuses visitors without the password and accepts the owner |
| Command Center on Cloudflare | Signed-in `GET /api/home` |
| Command Center on-premise | Health only |

Email, compute workers, AI providers and phones are not checked. The customer adds them later.

## What happens on-premise

Docker Compose runs the apps, MySQL and Caddy from files in `~/.blasto/stack/server`. All apps share the network of the Caddy container, so an address means the same thing to a browser and to the other apps. MySQL is never published.

The Vibe container has no sign-in. Caddy asks for the password in front of it and sets the user, and Vibe listens only inside the shared network.

The `vibe-heartbeat` container does the work of the Cron Worker with the Vibe image and the same three secrets. It sends the first heartbeats when it starts and logs only changes.

The installer writes its own Compose file. The one in the Core repository passes database settings that the other apps do not read, and Admin refuses to start with them.

## Core-safety deployment

[core-safety](https://github.com/blastoinc/core-safety) is always on in front of every Blasto Core install. The installer sets `CORE_SAFETY_MODE=enforce` and `CORE_SAFETY_FAIL_MODE=closed`. Supply matched artifacts through the [grant](ACCOUNT_API.md). Preserve the Workers AI binding in both compiled variants. The Docker image must provide a working classifier without customer configuration. A missing classifier blocks content requests.

The proxy must strip client `X-Core-Safety-*` headers and sign every upstream request, including health checks. Protect the installer directory and backups. The installer saves an Ed25519 private JWK in `secrets.json` and supplies it as `SIGNING_JWK` through a temporary Wrangler secrets file or private Compose configuration. Core receives the raw base64url public key in `BLASTO_CORE_SAFETY_PUBLIC_KEY` and requires verification with `BLASTO_CORE_SAFETY_REQUIRED=true`.

**Placement.** On Cloudflare, only `blasto-core-safety` owns the Core hostname. Its `CORE_SERVICE` binding reaches `blasto-core` without a public route, preview or workers.dev address. Command Center binds `CORE` to the proxy. Docker shares the gateway network. The proxy listens on port 8765 and uses `UPSTREAM_CORE_URL=http://127.0.0.1:8766`. Override Core's image command to keep it on loopback. Preserve public URLs for owner setup and all callers.

**Upgrades and retries.** Back up state and secrets. Rerun the installer during a maintenance window. It upgrades older settings to enforce, reuses the signing key if present and deploys Core before the proxy. Cloudflare transfers the saved hostname only after verifying the previous Worker, hostname and zone. Docker moves Core to loopback and gives the proxy the original port. Check that the public `/api/capabilities` works and an unsigned internal request returns 403.

**Rollback.** Pause ingress, restore a compatible proxy and Core release with matching keys and bindings, then repeat both probes before reopening. Keep all direct routes closed.

## The customer's own MySQL server

`src/engine/mysql.js` tests the server before the review step. It signs in, checks the version and creates, changes and drops one table. On-premise, that connection starts inside Docker, because the apps connect from there. On Cloudflare, Hyperdrive signs in once more before it accepts the configuration. Until then the customer can still choose another server.

| Encryption | Cloudflare | On-premise |
| --- | --- | --- |
| `verified` | The certificate and name are valid | The same. The apps verify them too |
| `encrypted` | The certificate cannot be verified. Hyperdrive uses its default mode without a certificate authority | Not offered. Bots and Command Center support only a verified certificate or no encryption |
| `plain` | Refused. Hyperdrive requires TLS | Only for a server on a private network |

Amazon signs its database certificates with its own authorities. The installer takes them from `aws-ssl-profiles` and gives them to the containers as `mysql-ca.pem`. A numeric address never counts as verified, because the drivers check only names.

Host, port and database are fixed once an install has started. A changed user or password updates the existing Hyperdrive configuration or the Compose file.

## Release the stack

1. Merge the database choice pull requests of the apps. `release.json` builds from `main`, which needs their setup scripts.
2. Add the repository secret `STACK_READ_TOKEN` with read access to all seven repositories listed in `release.json`.
3. Run the **Build stack packages** workflow. It produces one `.tgz` per app and a `release.json` with their hashes.
4. Publish the container images. Add them to `release.json` and upload it with the packages to the storage of Blasto Admin. The steps are in `docs/INSTALLER.md` in the Admin repository, added by [admin #9](https://github.com/blastoinc/admin/pull/9).

## Release the installer

CI builds the Mac, Windows and Linux packages for every pull request. They are unsigned. Give customers only signed packages, otherwise Mac and Windows show a warning. [Sign and distribute the installers](SIGNING.md) explains the signing option, its setup on each system and the public download location.

Update `pscale` by changing the version and all hashes in `src/engine/pscale.json` together.

## Known limits

- Customers cannot finish an install until the [sign-in service in Admin](https://github.com/blastoinc/admin/pull/9) is deployed and configured and a release is published there.
- A license must include every app. Blasto Complete on the website does not include Command Center, so its customers would be told that their plan is not enough.
- Admin returns no registry login, so on-premise images must be readable without one.
- Installs against live Cloudflare, PlanetScale and Docker registries have not been tested. CI checks the generated files with the real tools and the full flow with fakes.
- Command Center has a sign-in only on Cloudflare, for one owner and without a password reset. On-premise it still needs an identity service or a registered SSO client.
- The published Vibe image runs `ai/vibe-server.mjs`, which has no `/api/setup/heartbeat` and no setup checklist. On-premise heartbeats get the answer 404 until the image includes them.
- The final check signs in with the generated password. A repair stops with `verifyFailed` if the customer changed it in an app or turned on a second sign-in step there.
- Vibe on Cloudflare writes its fixed public address in emails, not the address of the customer.
- On-premise D1 covers Core only. If Cloudflare does not let the installer create the D1 key, it asks the customer to choose MySQL.
- Hyperdrive to a MySQL server on a private network would need a Cloudflare Tunnel, which the installer does not set up.
- Own MySQL servers were tested with MySQL 8.4 in Docker, not with live Amazon Aurora, Google Cloud SQL or Hyperdrive.
- Signing has not run with real Apple and Azure credentials.
- There is no uninstall command. Cloudflare apps, the database and the Docker volumes must be removed by hand.
