# Maintainer guide

## Structure

| Path | Purpose |
| --- | --- |
| `src/engine` | The install. No user interface and no wording. Problems are `Stop` errors with a code. |
| `src/cli`, `src/gui` | Two front ends for the same engine. |
| `src/shared` | English and Spanish text. |
| `release.json`, `scripts/build-release.js` | Builds the app packages that customers download. |

State lives in `~/.blasto/stack`. `state.json` records what was created, `secrets.json` holds generated values and is readable only by the user, and `install.log` is redacted. Deleting this folder makes the installer forget an existing install, so move it rather than delete it.

## What happens on Cloudflare

1. Wrangler signs in through the browser. Cloudflare variables already set in the environment are ignored.
2. Packages are downloaded and checked against their SHA-256.
3. The database is created. For MySQL, `pscale` (a pinned download) signs in through the browser and creates a `PS_10` database billed to the Cloudflare account. Hyperdrive caching is off, because the apps must read their own writes. All apps share one database and one Hyperdrive configuration, since their table names differ.
4. Each app is uploaded with Wrangler, gets its address and receives its first sign-in immediately. Admin goes first. It issues the short-lived invite that the other apps require.

`wrangler deploy --domain` replaces existing DNS records without asking when it runs unattended. The installer attaches addresses through the API instead, with replacement off.

## What happens on-premise

Docker Compose runs the apps, MySQL and Caddy from files in `~/.blasto/stack/server`. All apps share the network of the Caddy container, so an address means the same thing to a browser and to the other apps. MySQL is never published.

The Vibe container has no sign-in. Caddy asks for the password in front of it and sets the user, and Vibe listens only inside the shared network.

The installer writes its own Compose file. The one in the Core repository passes database settings that the other apps do not read, and Admin refuses to start with them.

## Release the stack

1. Merge the database choice pull requests of the apps. `release.json` builds from `main`, which needs their setup scripts.
2. Add the repository secret `STACK_READ_TOKEN` with read access to the six app repositories.
3. Run the **Build stack packages** workflow. It produces one `.tgz` per app and a `release.json` with their hashes.
4. Publish the packages and the container images, and return them from the [account service](ACCOUNT_API.md).

## Release the installer

CI builds the Mac, Windows and Linux packages for every pull request. They are unsigned. Sign them before giving them to customers, otherwise Mac and Windows show a warning.

Update `pscale` by changing the version and all hashes in `src/engine/pscale.json` together.

## Known limits

- The account service does not exist yet, so customers cannot finish an install today.
- Installs against live Cloudflare, PlanetScale and Docker registries have not been tested. CI checks the generated files with the real tools and the full flow with fakes.
- Command Center has no first sign-in. It needs an identity service or a registered SSO client.
- Vibe on Cloudflare writes its fixed public address in emails, not the address of the customer.
- On-premise D1 covers Core only. If Cloudflare does not let the installer create the D1 key, it asks the customer to choose MySQL.
- There is no uninstall command. Cloudflare apps, the database and the Docker volumes must be removed by hand.
