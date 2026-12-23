# Blasto Stack Installer

Follow [AGENTS.md](AGENTS.md). [docs/MAINTAINERS.md](docs/MAINTAINERS.md) explains how an install works and its known limits.

Customer packages contain only compiled, minified output, with no raw source, source maps, tests or specs. CI enforces this with `scripts/verify-compiled.js`.

Keep the [core-safety](https://github.com/blastoinc/core-safety) front door optional and backward compatible. When enabled, send all requests through it, keep Core internal and verify signed attestations. Never trust client-supplied `X-Core-Safety-*` headers. Preserve shadow and closed defaults.
