# Release manifest

The installer finds the current packages of the stack in one public file on GitHub. There is no account, no license and no service of Blasto in between.

| What | Address |
| --- | --- |
| Manifest | `https://github.com/blastoinc/stack-installer/releases/download/stack/release.json` |
| Packages for Cloudflare | `https://github.com/blastoinc/stack-installer/releases/download/stack-v<version>/blasto-<app>-<version>.tgz` |
| Images for your own server | `ghcr.io/blastoinc/<app>@sha256:<digest>` |

The apps are `core`, `bots`, `pulse`, `vibe` and `command-center`. The addresses are rules in `blasto/update.blasto`.

`stack` and every `stack-v<version>` are prereleases, so `releases/latest` stays the installer app itself. `stack-v<version>` never changes after it is published. Only the file in `stack` moves to the next version.

## Requests

The installer sends plain `GET` requests with no identifier, token, cookie or query. It reads the manifest when somebody starts an install, a repair or an update, or chooses **Check for updates**. The background program that an owner can turn on reads it every six hours. Docker pulls the images without a sign-in.

## The manifest

```json
{
  "version": "1.1.0",
  "packages": { "core": { "file": "blasto-core-1.1.0.tgz", "sha256": "64 hex characters" } },
  "images": { "core": "ghcr.io/blastoinc/core@sha256:..." },
  "signed": {
    "statement": "{\"schema\":\"blasto.stack.release.v1\",\"version\":\"1.1.0\",\"packages\":{\"core\":\"64 hex characters\"},\"images\":{\"core\":\"ghcr.io/blastoinc/core@sha256:...\"}}",
    "signature": "base64"
  }
}
```

The example is abbreviated. A release has every app in both `packages` and `images`.

The signature is Ed25519 over the exact bytes of `statement`. The installer verifies it with the public key in `blasto/update.blasto` and then uses only `statement`:

- `version` must be the same outside and inside. The address of each package follows from it.
- `packages` has the SHA-256 of each file. A download with another hash is refused.
- `images` must name a digest. A tag alone is refused, because it can be moved.
- Every app must be there for the place where Blasto runs.
- An older version than the installed one is refused, also in a repair.

Unknown fields are ignored, so later versions may add some. Never change the meaning of the fields above, because installed copies keep reading them.

| Problem | Code |
| --- | --- |
| GitHub cannot be reached | `releaseOffline` |
| There is no manifest, or GitHub has a problem | `releaseUnavailable` |
| The file is damaged, unsigned or signed with another key | `releaseUnsigned` |
| An app is missing | `releaseIncomplete` |
| The release is older than the install | `releaseOlder` |
| A package has another hash | `downloadDamaged` |

Nothing is created or changed in any of these cases.

## Test a release before it is published

People who build Blasto can name a manifest on their own computer. Each package there needs the path of its `file`.

```sh
BLASTO_STACK_RELEASE=/path/release.json blasto-stack
```

An install accepts such a file without a signature. An update never does.

## Updates from Core: `POST /api/update/stack/report`

This one goes to the customer's own Core, not to Blasto. The header is `Authorization: Bearer` with the service token that the installer created for that Core.

The installer sends the first three fields after an install, an update and a way back. While the owner allows updates from Core, a program in the background sends all of them every 30 seconds:

```json
{
  "installed": "1.0.0", "target": "cloudflare|on-premise", "undo": "version to go back to, or empty",
  "agent": true, "offered": "1.1.0", "state": "idle|checking|updating|undoing", "step": "core", "problem": "", "handled": "ID of the last request"
}
```

- `step` is empty or one of `download`, `backup`, `core`, `bots`, `pulse`, `vibe`, `command-center`, `verify` and `restore`.
- `problem` is empty or one of `updateUndone`, `updateNoUndo`, `undoIncomplete`, `updateBusy`, `dockerMissing`, `dockerStopped`, `agentSignIn` and `failed`.
- `"agent": false` says that the program was turned off.

```json
{ "request": { "id": "ID", "action": "update|undo|check" }, "automatic": false }
```

`request` is `null` when nobody asked for anything. Core sends the same request until `handled` has its ID, and drops it after an hour. `automatic` is the switch in Core. The answer never holds a version, an address or a command. Errors: `400` for unknown values, `401` for a wrong token and `404` from a Core that is too old. The installer goes on without Core in each case.
