# Account service contract

The installer signs the customer in with their browser and fetches the license and the release. This uses four endpoints on `https://admin.blasto.dev`. They are implemented in [blastoinc/admin #9](https://github.com/blastoinc/admin/pull/9). **They are not deployed yet.** Until they are deployed and configured, the installer stops at sign-in with a clear message and changes nothing.

All answers use the Admin envelope: `{"ok": true, "api_version": "1", "data": {...}}` or `{"ok": false, "api_version": "1", "error": "code"}`.

## Start: `POST /api/v1/installer/device`

Body: `{"client": "stack-installer", "language": "en"}`

```json
{
  "device_code": "opaque",
  "user_code": "ABCD-1234",
  "verification_uri_complete": "https://admin.blasto.dev/device?code=ABCD-1234&lang=en",
  "expires_in": 900,
  "interval": 5
}
```

The page must be HTTPS on `blasto.dev` or one of its subdomains. It shows the code, confirms the customer with a code sent by email and asks for approval. New customers find a link to sign up on blasto.dev. The page is shown in `language`.

## Wait: `POST /api/v1/installer/device/token`

Body: `{"device_code": "opaque"}`. Success returns `{"access_token": "opaque", "account": {"email": "owner@example.com"}}`. Otherwise the error is `authorization_pending`, `slow_down`, `access_denied` or `expired_token`, as in RFC 8628. The access token should last about two hours, because an install can take that long. The installer keeps it in memory only.

## Fetch: `GET /api/v1/installer/grant?target=cloudflare|on-premise`

Header: `Authorization: Bearer <access_token>`

```json
{
  "account": { "email": "owner@example.com" },
  "license": {
    "key": "license key",
    "public_key": "Ed25519 public key",
    "tenant_id": "tenant",
    "server": "https://admin.blasto.dev"
  },
  "release": {
    "version": "1.0.0",
    "packages": {
      "core": { "url": "https://...", "sha256": "64 hex characters" },
      "core-safety": { "url": "https://...", "sha256": "64 hex characters" }
    },
    "images": { "core": "registry.blasto.dev/core:1.0.0", "core-safety": "registry.blasto.dev/core-safety:1.0.0" },
    "registry": { "host": "registry.blasto.dev", "username": "short-lived", "password": "short-lived" }
  }
}
```

- Every release must include `admin`, `core`, `core-safety`, `bots`, `pulse`, `vibe` and `command-center` in `packages` for Cloudflare or `images` for on-premise. The example above is abbreviated.
- core-safety is always on in front of Blasto Core, including upgrades. For now it runs in `shadow` mode with fail mode `open` while false positives are tested. It logs what it would block and lets it pass, except child sexual abuse material, which is always blocked. Pair it with a Core build that requires Ed25519 attestations. The installer generates the keys locally. The grant carries no signing keys.
- The compiled `core-safety` Worker needs `d1` and `hyperdrive` variants with the Workers AI binding. They can share a bundle and need no database. The Docker image must include or connect to a working classifier and accept `SIGNING_JWK`, `PORT` and `UPSTREAM_CORE_URL`.
- Package links work for one hour. Admin does not return `registry` yet, so the images must be readable without a login. Registry credentials must be short-lived.
- The registry host should be used only by Blasto. The installer signs out of it after the download.
- Errors: `401` for an ended sign-in, `access_pending` while early access is under review, `no_license` without an active plan, `plan_incomplete` if the license does not cover every app, `INSTALLER_RELEASE_UNAVAILABLE` if no complete release is published for the target.

## Update: `POST /api/v1/installer/updates`

Body: `{"license_key": "license key", "target": "cloudflare|on-premise"}`

An installed copy asks for the current release with its own license, so nobody has to sign in. The answer has only `release`, in the same form as above. The errors are the ones of the grant.

`release.signed` belongs to every release that is meant for updates:

```json
{ "statement": "{\"schema\":\"blasto.stack.release.v1\",\"version\":\"1.1.0\",\"packages\":{\"core\":\"64 hex characters\"},\"images\":{\"core\":\"registry.example/core@sha256:...\"}}", "signature": "base64" }
```

The signature is Ed25519 over the exact bytes of `statement`. Admin passes both on without reading them. The installer verifies them with the public key in `blasto/update.blasto`, requires every part for its target, and takes the version, hashes and images only from `statement`. Once that key is set, new installs from the account service need the signature too.

## Updates from Core: `POST /api/update/stack/report`

This one goes to the customer's own Core, not to the account service. The header is `Authorization: Bearer` with the service token that the installer created for that Core.

The installer sends the first three fields after an install, an update and a way back. While the owner allows updates from Core, a program in the background sends all of them every 30 seconds:

```json
{
  "installed": "1.0.0", "target": "cloudflare|on-premise", "undo": "version to go back to, or empty",
  "agent": true, "offered": "1.1.0", "state": "idle|checking|updating|undoing", "step": "core", "problem": "", "handled": "ID of the last request"
}
```

- `step` is empty or one of `download`, `backup`, `core`, `admin`, `bots`, `pulse`, `vibe`, `command-center`, `verify` and `restore`.
- `problem` is empty or one of `updateUndone`, `updateNoUndo`, `undoIncomplete`, `updateBusy`, `dockerMissing`, `dockerStopped`, `agentSignIn` and `failed`.
- `"agent": false` says that the program was turned off.

```json
{ "request": { "id": "ID", "action": "update|undo|check" }, "automatic": false }
```

`request` is `null` when nobody asked for anything. Core sends the same request until `handled` has its ID, and drops it after an hour. `automatic` is the switch in Core. The answer never holds a version, an address or a command. Errors: `400` for unknown values, `401` for a wrong token and `404` from a Core that is too old. The installer goes on without Core in each case.

## Without the service

Blasto staff can test a full install with a file that holds the `data` of the fetch answer. Packages may use `"file": "/path/core.tgz"` in place of `url`. Keep this file private and never give it to customers.

```sh
BLASTO_STACK_GRANT=/path/grant.json blasto-stack
```

`BLASTO_ACCOUNT_URL` selects another account service, such as staging.
