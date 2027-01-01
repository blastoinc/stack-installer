# Maintainer guide

## Structure

| Path | Purpose |
| --- | --- |
| `blasto` | The rules of the install, written in Blasto: apps, validation, settings, generated files and decisions. `main.blasto` lists every operation and holds the tests. |
| `generated/blasto` | The compiled rules, `program.wasm`, and the checksums of sources and module. Both are committed. The installers contain only the module. |
| `src/blasto-runtime.js` | Runs one operation of the module at a time. The module cannot reach files, the network, the clock or the environment. |
| `src/engine` | Files, processes, network and database connections, and the order of the steps. No rules, no user interface and no wording. Problems are `Stop` errors with a code. |
| `src/engine/workers` | Small Workers that the installer uploads itself. Each file is one module without imports. |
| `blasto/storage.blasto` | The file storage choice: local disk, `file_server` nodes, or cloud backends. A new Cloudflare install uses R2 unless Change picks another store. |
| `src/cli`, `src/gui` | Two front ends for the same engine. The window shows Owner, Place and Install. A new install uses MySQL, R2 on Cloudflare or local disk on your own server, and leaves email for later. Change on the review screen can still pick another database, file store or mail provider. The window uses the locked 06 light and 03 dark themes. `theme_preference` is `system`, `light` or `dark`. |
| `src/shared` | English and Spanish text. |
| `release.json`, `scripts/build-release.js` | Builds the app packages that customers download. |
| `scripts/release-files.js`, `scripts/publish-stack.js` | Check the files of a GitHub Release before it is published. |
| `scripts/bundle-app.js` | Bundles and minifies `src` into `dist-app`. With `program.wasm` it is the only code of Blasto in the installers. |
| `scripts/build-blasto.mjs` | Compiles the rules. `--check` compares the checksums without a compiler, `--test-only` runs their tests. |
| `scripts/verify-compiled.js` | Fails CI when a customer package contains raw source, source maps, tests or specs, lacks the compiled rules, or has a companion Worker that is not minified. |

## Change a rule

1. Edit the `.blasto` file and add a `test(...)` in `blasto/main.blasto`.
2. Run `npm run test:blasto`, then `npm run build:blasto`. They need the `blasto` compiler, or its path in `BLASTO_BIN`, and Rust with the `wasm32-wasip1` target.
3. Run `npm run check` and `npm test`, and commit `generated/blasto` with the sources. CI has no compiler. It stops if the checksums do not match.

Blasto takes only text, numbers and exact records, so the wrappers in `src/engine` fill missing values with empty texts. Vibe and the file servers run their own small programs in containers and Workers, which stay JavaScript.

## State

State lives in `~/.blasto/stack`. `state.json` records what was created, `secrets.json` holds generated values and the password of a customer's own MySQL server, and is readable only by the user, and `install.log` is redacted. An install from before Blasto was free also has a license, an invite code and a client secret for Admin there. Nothing uses them any more. They stay hidden in the log. Going back to an older release does not need them either, because Cloudflare and the saved Compose files keep the settings of that release. Deleting this folder makes the installer forget an existing install, so move it rather than delete it. The window theme lives in the Electron user data folder as `theme_preference.json` and in `localStorage` as `blasto.theme_preference`. A blocking `theme.js` script applies it before first paint.

## What happens on Cloudflare

1. Wrangler signs in through the browser. Cloudflare variables already set in the environment are ignored.
2. Packages are downloaded from GitHub and checked against the SHA-256 in the signed manifest. See [Release manifest](RELEASE_MANIFEST.md).
3. The database is created. For MySQL, `pscale` (a pinned download) signs in through the browser and creates a `PS_10` database billed to the Cloudflare account. Hyperdrive caching is off, because the apps must read their own writes. All apps share one database and one Hyperdrive configuration, since their table names differ. With **Use my own MySQL** there is no `pscale` step. Hyperdrive points at the customer's server, also without caching.
4. Wrangler uploads each app and the installer connects its public address. Core goes first and receives the only owner account immediately. The installer registers the other apps there, and opens each one as the owner once it runs. See [Shared sign-in](#shared-sign-in). If the customer left **Also connect Cloudflare to Blasto Core** on, the installer then saves a lasting Cloudflare token in Core with `GET` and `POST /api/connectors/accounts`, authorized by `CORE_API_TOKEN`. A Wrangler browser sign-in expires, so the installer creates a Cloudflare API token for the permissions this sign-in can use. If that sign-in cannot create tokens, the installer signs in with the Cloudflare tool, which can. Core needs `BLASTO_CONNECTOR_KEY`, which the installer generates once and keeps. A repair of an install from before this key sends the value of `CORE_SECRET_KEY` instead, because Core sealed saved sign-ins with it. A repair never sends `BLASTO_CONNECTOR_KEY` again when the Core Worker already has one, because the customer may have changed it. The Account ID is sent only when it is 32 hexadecimal characters. The installer records which Cloudflare permissions the sign-in can use. A missing permission or a refused Core request is a warning. The stack install still finishes. A repair does not replace a lasting Cloudflare connection already in Core, does not replace a connection the customer added, and does not restore one the customer disconnected. A repair does replace a short-lived sign-in that this installer saved earlier, and only when Core still has the same connection ID.
5. With D1, the installer reads the table names of each database and stops with `databaseIncomplete` if an app has not created its tables. Command Center creates them on its first signed-in request, so the installer opens `GET /api/home` as the owner first. A new app or table belongs in `d1Tables` in `blasto/catalog.blasto`.
6. The final check runs. See below.

A new install uses MySQL with Hyperdrive, files in R2, and leaves email for later unless Change or a command-line option picks something else.

`wrangler deploy --domain` replaces existing DNS records without asking when it runs unattended. The installer attaches addresses through the API instead, with DNS replacement disabled. An address may move only between the Workers that this install created. An update records where the address of Core was, and going back returns it there before the older programs return.

### Companion Worker

| Worker | Purpose |
| --- | --- |
| `blasto-vibe-heartbeat` | A Cron Trigger that tells Vibe every minute that the worker, Core and Bots connections are set up. Vibe forgets a service after five minutes. It reaches Vibe through its `VIBE` service binding, not over the public address. The heartbeat shows that the installer linked the service. It does not test whether Core or Bots is running. |
| `blasto-file-server` | Load balancer for the `node` backend. It sends each request to one `blasto-file-server-N` Worker. Those nodes keep objects in the R2 bucket `blasto-objects`. Apps reach the balancer through a `FILE_SERVER` service binding. |

Vibe checks the Core heartbeat against `CORE_API_TOKEN` first. The installer uses that value for `VIBE_CORE_TOKEN` in Vibe, both heartbeat senders and the first requests it makes itself. An old `vibeCoreToken` in the store is ignored. The worker and Bots use independent `VIBE_WORKER_TOKEN` and `VIBE_BOTS_TOKEN` secrets. A Cron Trigger can take several minutes to start.

`scripts/bundle-app.js` minifies these Workers without source maps. `scripts/verify-compiled.js` fails if one is missing, has comments or indentation, or refers to a source map. Keep template text in the file free of indentation, because minifying does not change it.

Earlier versions also uploaded `blasto-command-center-identity`, with a route for `/api/auth/*` on the Command Center address. That route would catch the shared sign-in, so a repair deletes the route and the Worker with its stored account. It does so only if `state.json` shows that this installer created the Worker.

## Shared sign-in

Each person has one account, in Core. Core is an OpenID Connect provider and decides who may open which app and with which role. The apps create no accounts. The full contract is in [spec/shared-sign-in.blastospec](../spec/shared-sign-in.blastospec).

1. `Owners.claim` creates the owner with `POST /auth/setup` in Core. This needs `CORE_API_TOKEN` as `setup_token` and is refused once there is an owner. The email is the one that the owner typed. Bots and Pulse get a generated `BLASTO_SETUP_CODE` and Vibe a `VIBE_OWNER_KEY`, so nobody else could claim them if the shared sign-in were ever turned off.
2. `Owners.completeOwner` reads `GET /api/users/owner` with the Core service token. The login email can exist while this user record still has an empty email. It fills a missing email from the original setup and a missing display name from the part of the email before @. The default grants are owner in Core and Command Center and admin in Vibe, Pulse and Bots. Core replaces the whole `apps` map on PATCH, so the installer merges missing grants, retains existing roles, permissions and scopes, and skips unchanged profiles. It leaves MFA at Core's optional default or the customer's chosen policy.
   An install from before Blasto was free can have an owner ID, `LICENSE_TENANT_ID`. Core files its data under it, so the installer keeps giving Core exactly that value and keeps it as `apps.command_center.scopes.tenant_id`, where Command Center finds its own data. No other app gets the variable. The value comes from `tenant` in `state.json`. If that is missing, the running Core is asked first, then the old note of the license. New installs have none. **On such an install, anyone else who gets access to Command Center needs the same scope in Core.**
3. `Owners.register` saves one confidential client per web app that uses Core sign-in with `POST /api/admin/sso/clients`, authorized by `CORE_API_TOKEN`. The client secrets are generated here and stay in `secrets.json`, so every run sends the same ones. Core updates a client that it already knows. Addresses and names that the customer added in Core stay. The same step registers the [desktop and mobile apps](#desktop-and-mobile-apps).
4. `Owners.open` signs in to an app like a browser that knows only Core. This also makes the app create its tables.

| Setting | Value |
| --- | --- |
| `CORE_SSO_URL` | The public address of Core, which is also the issuer |
| `CORE_SSO_CLIENT_ID` | `bots`, `pulse`, `vibe` or `command-center` |
| `CORE_SSO_CLIENT_SECRET` | `sso-<app>` in `secrets.json` |
| `CORE` | Service binding to `blasto-core`, only on Cloudflare |

Older phone and desktop apps still send the email and password to the app, which lets Core check them. The step that links Bots and Pulse signs in this way.

`ssoApps` in `blasto/catalog.blasto` lists the apps that take part. Two do not everywhere:

- **Vibe on-premise.** The current Docker entry point can start an account server, but its proxy writes the response headers before setting the cookies. Node rejects the sign-in cookies. Keep the gateway password until a release forwards them and passes the full sign-in check.
- **Command Center on one computer.** It accepts only a Core with an HTTPS address. With a domain it takes part.

### Desktop and mobile apps

`nativeClients` in `blasto/owners.blasto` lists eight more clients: `vibe`, `bots`, `pulse` and `command-center`, each with `-desktop` and `-mobile`. `Owners.register` sends them in every install and repair on both targets, also where the web app itself cannot use the shared sign-in.

They are public clients. An app on somebody's device cannot keep a secret, so the installer never creates or sends one, and Core refuses a public client that comes with one. PKCE protects the sign-in instead. Desktop apps return to `http://127.0.0.1:*/auth/callback`, where Core accepts any port, and all except Command Center also to their own link, such as `blasto-vibe://auth/callback`. Mobile apps use only that link.

Newer versions of Core have these clients built in and list them from the start. The installer still sends them, together with the names and addresses that Core lists, so both versions end with the same clients. Core then stores them, and the stored ones replace the built-in ones. If the addresses change, change them in Core and here.

## Links between the apps

Bots and Pulse get `CORE_URL`, `VIBE_URL` and `CORE_API_TOKEN` in their environment. After both run, the installer also creates a Core token for that owner and saves `core_url`, `core_token` and `vibe_url` with `PUT /api/settings` in Bots and `PATCH /api/settings` in Pulse. It does this once per app, so later changes by the customer stay.

Vibe needs `CORE_URL` and `CORE_API_TOKEN` for schedules. Trust guardrails and walkthrough acknowledgements also use the token. Command Center uses its own SSO secret and the caller's credentials for Core requests. It receives no Core service token.

All five apps get `COMMAND_CENTER_URL`, `CORE_URL`, `VIBE_URL`, `PULSE_URL` and `BOTS_URL` as Worker variables or container environment values. Bots reads its own `PUBLIC_URL`. Vibe also uses `*_PUBLIC_URL` for the app switcher and `VIBE_URL` for links in emails.

## Optional AI keys

The installer passes nonempty `XAI_API_KEY`, `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` from its environment to Core alone through the private Wrangler secrets file or Compose configuration. They are redacted from logs and excluded from the environment of command-line tools. Supply them again on repair to keep using environment defaults. Keys saved in Core take precedence. Bots manages keys through Core's API. Neither front end requests credentials.

## The final check

The `verify` step runs on both targets. The result is saved only after it.

1. Core publishes `/.well-known/openid-configuration` with its own address as the issuer.
2. Core lists the eight desktop and mobile apps in `GET /api/admin/sso/clients`, each with `public: true`.
3. `GET /api/users/owner` returns a nonempty email and the owner can sign in to Core with the generated password. A refusal is not repeated.
4. Every app with shared sign-in reports `sso_enabled: true` and `/api/auth/sso/login` in `GET /api/auth/session`. That address leads to `/authorize` in Core with the right `client_id` and `redirect_uri`, and the owner arrives in the app without typing the password again.
5. Every app is healthy and has finished its setup, as listed below.

Problems with the shared sign-in stop with `ssoFailed`, everything else with `verifyFailed`. Both name the app. At the end the installer signs out of Core, which also ends its sessions in the apps.

| App | Must be complete |
| --- | --- |
| Core | `owner`, `storage` |
| Bots | `owner`, `storage`, `services` |
| Pulse | `owner`, `core`, `vibe` |
| Vibe on Cloudflare | `owner`, `storage`, `worker`, `services` |
| Vibe on-premise | The gateway refuses visitors without the password and accepts the owner |
| Command Center | Signed-in `GET /api/home` |
| Command Center on one computer | Health only |

The final check does not send a test message or test compute workers, AI providers or phones. Email can be set during install or left for later.

## What happens on-premise

Docker Compose runs the apps, MySQL and Caddy from files in `~/.blasto/stack/server`. All apps share the network of the Caddy container, so an address means the same thing to a browser and to the other apps. MySQL is never published.

Vibe runs in workspace mode. Caddy asks for the password in front of it and sets the user, and Vibe listens only inside the shared network.

The `vibe-heartbeat` container does the work of the Cron Worker with the Vibe image and the same three secrets. It sends the first heartbeats when it starts and logs only changes.

The installer writes its own Compose file. The one in the Core repository passes database settings that the other apps do not read.

Local disk is the default object store on your own server. Each app mounts `/data/objects`, or a folder the customer chose. No S3 or R2 account is required. On Cloudflare the default is R2. With the `node` backend the installer starts `file-server-1` and more nodes, and Caddy load balances `127.0.0.1:8090` across them. Apps receive `OBJECT_STORAGE_BACKEND`, and for local disk `OBJECT_STORAGE_PATH`.

## Email delivery

`blasto/email.blasto` owns the providers, presets, settings and templates. `src/engine/email.js` keeps the choice and its secret. The app and the command line only ask and show. A guided install and `--yes` without `--email` store `later`, so an unattended install still finishes. `--email` accepts `later`, `cloudflare`, `gmail`, `microsoft`, `icloud` or `smtp`.

Public settings live in `state.json` as `emailDelivery`. Passwords and secrets go to `secrets.json` as `emailPassword`, `emailGraph` or `emailCloudflare`. They are hidden from `install.log` and never written to `email.env.example`.

| Provider | Self-hosted | Cloudflare Workers |
| --- | --- | --- |
| `later` | No mail settings | No mail settings |
| `cloudflare` | `EMAIL_PROVIDER=cloudflare`, account ID and `CLOUDFLARE_EMAIL_API_TOKEN` | `EMAIL_PROVIDER=cloudflare` and the `EMAIL` `send_email` binding |
| `gmail` | `smtp.gmail.com:587`, or port 465 for Bots and Pulse | `smtp.gmail.com:587` |
| `microsoft` SMTP | `smtp.office365.com:587` | The same SMTP settings |
| `microsoft` Graph | `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID`, `GRAPH_CLIENT_SECRET` | The same Graph settings |
| `icloud` | `smtp.mail.me.com:587` | The same SMTP settings |
| `smtp` | The host, port and TLS choice the customer entered | The same SMTP settings |

Core, Bots, Pulse, Vibe and Command Center receive `EMAIL_FROM`, `EMAIL_FROM_NAME` and `EMAIL_REPLY_TO`. Cloudflare Email Sending adds the `EMAIL` binding to each app Worker. Self-hosted installs reuse the D1 account or discover the sending account at Cloudflare sign-in and remember it for repairs. Compose receives the secret values. The example file beside it contains no secrets.

Core expects `SMTP_USERNAME` and `APP_PASSWORD` for Gmail and Microsoft SMTP, and `SMTP_USERNAME` and `SMTP_PASSWORD` for custom SMTP. Its iCloud provider is `apple` and uses `APP_PASSWORD` with `EMAIL_USERNAME` on Workers or `EMAIL` on-premise. Other SMTP adapters use `SMTP_USER` and `SMTP_PASS`. Bots and Pulse require implicit TLS for authenticated SMTP on-premise. They use [Gmail port 465](https://developers.google.com/workspace/gmail/imap/imap-smtp) and omit incompatible STARTTLS settings so the apps can start. Command Center's Node adapter uses `EMAIL_FROM` and supports STARTTLS. Its current Worker has no mail adapter for the binding.

## The customer's own MySQL server

`src/engine/mysql.js` tests the server before the review step, with the rules in `blasto/mysql.blasto`. It signs in, checks the version and creates, changes and drops one table. On-premise, that connection starts inside Docker, because the apps connect from there. On Cloudflare, Hyperdrive signs in once more before it accepts the configuration. Until then the customer can still choose another server.

| Encryption | Cloudflare | On-premise |
| --- | --- | --- |
| `verified` | The certificate and name are valid | The same. The apps verify them too |
| `encrypted` | The certificate cannot be verified. Hyperdrive uses its default mode without a certificate authority | Not offered. Bots and Command Center support only a verified certificate or no encryption |
| `plain` | Refused. Hyperdrive requires TLS | Only for a server on a private network |

Amazon signs its database certificates with its own authorities. The installer takes them from `aws-ssl-profiles` and gives them to the containers as `mysql-ca.pem`. A numeric address never counts as verified, because the drivers check only names.

Host, port and database are fixed once an install has started. A changed user or password updates the existing Hyperdrive configuration or the Compose file.

## Update an installed stack

`src/engine/update.js` moves a finished install to the next release and back. The rules are in `blasto/update.blasto`. An update is an install of the new release over the old one, with three additions: a signature check, a backup and a check of each app before the next one.

1. **One release.** The apps are tested together, so they move together, in the install order. Core goes first because the others depend on it.
2. **Signature.** Blasto signs the version, the package hashes and the image digests with Ed25519. The installer takes hashes and images only from the signed text. Nothing else vouches for a download, so new installs and repairs need the signature too. An older version is never installed over a newer one, even when it is signed.
3. **Download first.** All packages or images are there before anything stops.
4. **Backup.** See the table. `update.phase` in `state.json` is `preparing` while a server is stopped for its backup, and `running` only when the backup is complete. The Compose files of the new release replace the old ones after that.
5. **Each app is checked** before the next one starts. An app gets three minutes to answer. The checks sign in once with the password from the install. Most owners change it or add a second step, and then each app only has to run and report no problem with its data.
6. **A failure brings the previous release back** by itself. If the computer turns off in between, the installer offers only the way back when it is opened again.

| | Backup | Way back |
| --- | --- | --- |
| Cloudflare Workers | The ID of the version that runs | A deployment of that version, with its own settings and secrets |
| D1 | A Time Travel bookmark. Cloudflare keeps the history for 30 days, or 7 on the free plan | Restore to the bookmark |
| MySQL outside the server | A copy of the tables of the apps in `backups/`. Other tables in the same database are never read | A table that the new version changed first gets its old definition back. Then the rows return in one transaction for each app |
| Your own server | The apps stop. The Compose files and the volumes of the apps are copied to `backups/`, and `mysqldump` writes the databases of the apps to `mysql.sql` there | The Compose files return. If needed, the volumes and each of those databases are replaced |
| Bots and Pulse | A note in the app itself, `POST /api/recovery/snapshots` | `POST /api/recovery/rollback` |

The way back keeps what people saved since the update when it can. First only the programs go back. If every app is healthy, that is all. Otherwise the apps that can go back to their own note. Only if an app still does not run or reports safe mode does the backup of the data return, and changes since then are lost. A refused sign-in or an open checklist never brings it back.

### Installs from before Blasto was free

The first update takes Admin out of the stack without touching its data. `leftAlone` in `blasto/catalog.blasto` lists what the installer does not read, change, copy or delete any more: the Worker, address and D1 database of `admin`, and the D1 database or table of the website.

On-premise the new Compose file has no `admin` service. `docker compose up --remove-orphans` ends its container, and Compose never deletes a volume there. Going back returns the old Compose files, so Admin starts again with its own volume and database.

`dataVolumes` in `blasto/update.blasto` keeps `admin-data` out of the backup and the way back. The volume `mysql-data` also holds the databases `admin` and `website`, and the way back starts the old release, with Admin, minutes before it knows whether the data has to return. Admin can save something in between. That is why `mysql-data` is never copied as a whole. MySQL starts without the apps, and only the databases in `databaseNames` are copied and replaced. A backup that an earlier installer made has no `mysql.sql`, only the whole volume. `dataReturns` refuses it before anything stops. The old programs run again, all data stays as it is, and the message names the folder of the backup.

On Cloudflare and with MySQL outside the server, such a backup also holds the Worker, the D1 bookmarks and the tables of Admin and the website. The way back skips them.

A release from before that asks for its license after a way back can answer with 402. That is not a problem with its data, so the update counts it as running.

### Updates from Core

`src/engine/agent.js` runs on the computer that installed the stack, when its owner turned that on. It sends `POST /api/update/stack/report` to Core every 30 seconds, with the service token that the installer already has. The answer is `{ "request": { "id", "action" } | null, "automatic": true | false }`, and `blasto/agent.blasto` decides what to do with it. An action is `update`, `undo` or `check`, never a command, an address or a version. A request runs once, because its ID is saved in `agent.json` before the work starts. Only the program writes that file. The choice of the owner is the file `agent.on`, which the program never writes. The program goes back first when an update stopped in the middle. It has no screen, so it stops where a person is needed and reports the reason.

| System | How it starts |
| --- | --- |
| macOS | `~/Library/LaunchAgents/dev.blasto.stack.updates.plist` |
| Linux | `~/.config/systemd/user/blasto-stack-updates.service`, or `/etc/systemd/system` for root |
| Windows | The `Run` list of the user in the registry. The app runs without a window |

The installer also reports the version once after each install, update and way back, so that Core can show it without the program.

Limits:

- Nothing in the background has run on a real Mac or Windows computer yet. The tests check the files and commands.
- Cloudflare cannot go back to a version from before a change of Durable Object classes, or to the oldest one that had its own sign-in Worker. The installer compares the last migration that Cloudflare reports with the package, and asks for a clear yes first. Avoid such a change, or release it on its own.
- Files in R2, S3, Azure or Google storage and in a folder that the customer chose are not copied. Apps only add files there.
- State that an app keeps only in its Durable Object is not in the backup. The committed records of every app are in D1 or MySQL.
- The copy of a server needs as much free disk space as the data. Only the backup of the last update stays.
- Going back on Cloudflare has not been tried against a live account. The tests use fakes for Cloudflare. For a server, `test/tools/update.test.js` runs an install, an update, a way back and a failed update with real Docker, volumes and MySQL, with small stand-ins for the apps.

## Release the stack

1. While one of the repositories in `release.json` is private, add the repository secret `STACK_READ_TOKEN` with read access to all of them. Public ones need no secret.
2. Once, create the release key with `npm run sign-release -- --new-key`. Put the public key into `releaseKey` in `blasto/update.blasto`, store the private key as the repository secret `RELEASE_ED25519_PRIVATE_KEY`, keep an offline copy and delete the file. Every installer has the public key built in. If the private key is lost, customers need a new installer before they can install or update again.
3. Run the release workflow of each app, which publishes `ghcr.io/blastoinc/<app>`. Make each package public in GitHub once and note the digests. An image without `@sha256:` is refused.
4. Run **Actions > Build stack packages** with the version and the images. It builds one `.tgz` per app and a signed `release.json`, signs every `.tgz`, writes `SHA256SUMS` and `SHA256SUMS.asc`, and saves everything as the draft prerelease `stack-v<version>`. It stops if a signing setting is missing or the version already has a release.
5. Test the draft with `BLASTO_STACK_RELEASE`, as [Release manifest](RELEASE_MANIFEST.md#test-a-release-before-it-is-published) explains.
6. Run **Actions > Publish stack packages** on `main` with the version. It checks the signatures and hashes again, that every image can be read without a sign-in, and that the version is not older than the current one. Then it publishes `stack-v<version>` and moves the manifest in the prerelease `stack`. New installs use it at once, and installed copies offer it.

Never edit a published `stack-v` release, and never delete one that installed copies may still download. To correct a faulty release, publish a higher version. If the workflow stops after the packages are public, run it again. Do not turn on immutable releases for this repository, because the manifest in `stack` has to change.

## Release the installer

CI builds the Mac, Windows and Linux packages for every pull request. They are unsigned. Give customers only signed packages, otherwise Mac and Windows show a warning. [Sign and distribute the installers](CODE_SIGNING.md) explains signed builds, the fail-closed release path, setup on each system and the public download location.

Update `pscale` by changing the version and all hashes in `src/engine/pscale.json` together.

## Known limits

- Nobody can install or update until a signed release is published and this repository, its releases and the images are public. Until then the installer stops with `releaseUnavailable` and changes nothing.
- Installers from before Blasto was free ask Blasto Admin for updates. Their owners need to download the newest installer once.
- GitHub replaces a file by deleting and uploading it, so the manifest can be missing for a moment while a release is published. The installer then asks to try again later.
- The release must contain app versions without a license check. With older ones an install stops, because their setup does not finish without a license.
- Installs against live Cloudflare, PlanetScale and Docker registries have not been tested. CI checks the generated files with the real tools and the full flow with fakes.
- The release must contain app versions with shared sign-in. With older ones the install stops with `ssoFailed`.
- On one computer nobody can sign in to Command Center. On-premise, Vibe asks for the owner's password at the gateway, does not know the other accounts of Core and does not take part in signing out everywhere. A password changed in Core does not change it at the gateway.
- In Vibe's workspace mode the account mailer, setup checklist and `/api/setup/heartbeat` are inactive. The heartbeat container receives 404 in that mode.
- The final check signs in with the generated password. A repair stops with `verifyFailed` for Core if the customer changed it or turned on a second sign-in step.
- Some app versions still send only through SMTP or only through Cloudflare Email Sending. The installer writes the settings for the chosen provider. Graph settings are stored even when an app cannot use Graph yet.
- On-premise D1 covers Core only. If Cloudflare does not let the installer create the D1 key, it asks the customer to choose MySQL.
- Hyperdrive to a MySQL server on a private network would need a Cloudflare Tunnel, which the installer does not set up.
- Own MySQL servers were tested with MySQL 8.4 in Docker, not with live Amazon Aurora, Google Cloud SQL or Hyperdrive.
- Signing has not run with real Apple and Azure credentials.
- There is no uninstall command. Cloudflare apps, the database and the Docker volumes must be removed by hand.
- The Cloudflare connection saved in Core uses a lasting API token. If Cloudflare will not let the installer create that token, Core is left without the connection and the stack install still finishes.
