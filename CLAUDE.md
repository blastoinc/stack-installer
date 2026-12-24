# Blasto Stack Installer

Follow [AGENTS.md](AGENTS.md). [docs/MAINTAINERS.md](docs/MAINTAINERS.md) explains how an install works and its known limits. The BlastoSpec files live under [spec/](spec/). The product contracts are [spec/service.blastospec](spec/service.blastospec), [spec/i18n.blastospec](spec/i18n.blastospec) and [spec/shared-sign-in.blastospec](spec/shared-sign-in.blastospec), which defines how the apps sign in through Core. Each major module also has its own `.blastospec` file in that folder. Every install and repair also registers the eight desktop and mobile apps there as public clients, never with a secret.

Customer packages contain only compiled, minified output, with no raw source, source maps, tests or specs. CI enforces this with `scripts/verify-compiled.js`.

Always put [core-safety](https://github.com/blastoinc/core-safety) in front of every Blasto Core install, including retries and upgrades. Use `enforce` mode and fail closed on content requests. Keep Core private and route every caller through core-safety, including Command Center. Generate Ed25519 keys and require signed attestations. Never trust client-supplied `X-Core-Safety-*` headers or ask for signing keys.
