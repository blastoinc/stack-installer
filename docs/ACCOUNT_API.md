# Account service contract

The installer signs the customer in with their browser and fetches the license and the release. This uses three endpoints on `https://admin.blasto.dev`. They are implemented in [blastoinc/admin #9](https://github.com/blastoinc/admin/pull/9). **They are not deployed yet.** Until they are deployed and configured, the installer stops at sign-in with a clear message and changes nothing.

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
    "server": "https://admin.blasto.dev",
    "plan": "free",
    "products": ["core", "vibe"]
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

- A grant without `plan` still installs every app. That release must include `admin`, `core`, `core-safety`, `bots`, `pulse`, `vibe` and `command-center` in `packages` for Cloudflare or `images` for on-premise.
- `plan` `free` is Blasto Free. It is an active plan. It covers Vibe and Core, for 1 user, 1 project and 1 worker. The installer then needs `core`, `core-safety` and `vibe` only. Admin must return this grant. It must not answer `no_license` or `plan_incomplete` for Blasto Free.
- `plan` and `products` may also sit on the grant or in `entitlements`. An empty product list means Admin did not name the products.
- The example above is abbreviated.
- core-safety is always on in front of Blasto Core, including upgrades. It runs in `enforce` mode and fails closed on content requests. Pair it with a Core build that requires Ed25519 attestations. The installer generates the keys locally. The grant carries no signing keys.
- The compiled `core-safety` Worker needs `d1` and `hyperdrive` variants with the Workers AI binding. They can share a bundle and need no database. The Docker image must include or connect to a working classifier and accept `SIGNING_JWK`, `PORT` and `UPSTREAM_CORE_URL`.
- Package links work for one hour. Admin does not return `registry` yet, so the images must be readable without a login. Registry credentials must be short-lived.
- The registry host should be used only by Blasto. The installer signs out of it after the download.
- Errors: `401` for an ended sign-in, `access_pending` while early access is under review, `no_license` without an active plan, `plan_incomplete` if the license does not cover the apps that plan needs, `INSTALLER_RELEASE_UNAVAILABLE` if no complete release is published for the target. Blasto Free is an active plan and covers Vibe and Core.

## Without the service

Blasto staff can test a full install with a file that holds the `data` of the fetch answer. Packages may use `"file": "/path/core.tgz"` in place of `url`. Keep this file private and never give it to customers.

```sh
BLASTO_STACK_GRANT=/path/grant.json blasto-stack
```

`BLASTO_ACCOUNT_URL` selects another account service, such as staging.
