# Account service contract

The installer signs the customer in with their browser and fetches the license and the release. This needs three endpoints on `https://admin.blasto.dev`. **They are not implemented yet.** Until they are, the installer stops at sign-in with a clear message and changes nothing.

All answers use the Admin envelope: `{"ok": true, "api_version": "1", "data": {...}}` or `{"ok": false, "api_version": "1", "error": "code"}`.

## Start: `POST /api/v1/installer/device`

Body: `{"client": "stack-installer", "language": "en"}`

```json
{
  "device_code": "opaque",
  "user_code": "ABCD-1234",
  "verification_uri_complete": "https://admin.blasto.dev/device?code=ABCD-1234",
  "expires_in": 900,
  "interval": 5
}
```

The page must be HTTPS on `blasto.dev` or one of its subdomains. It lets the customer sign in, sign up or use an invite code, shows the code and asks for approval. Show the page in `language`.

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
    "packages": { "core": { "url": "https://...", "sha256": "64 hex characters" } },
    "images": { "core": "registry.blasto.dev/core:1.0.0" },
    "registry": { "host": "registry.blasto.dev", "username": "short-lived", "password": "short-lived" }
  }
}
```

- `packages` is required for `cloudflare` and `images` for `on-premise`. Both have the keys `admin`, `core`, `bots`, `pulse`, `vibe` and `command-center`.
- Package links and registry credentials should be short-lived. Leave out `registry` if the images are public.
- The registry host should be used only by Blasto. The installer signs out of it after the download.
- Errors: `401` for an ended sign-in, `access_pending` while early access is under review, `no_license` without an active plan.

## Without the service

Blasto staff can test a full install with a file that holds the `data` of the fetch answer. Packages may use `"file": "/path/core.tgz"` in place of `url`. Keep this file private and never give it to customers.

```sh
BLASTO_STACK_GRANT=/path/grant.json blasto-stack
```

`BLASTO_ACCOUNT_URL` selects another account service, such as staging.
