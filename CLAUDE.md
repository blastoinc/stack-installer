# Blasto Stack Installer

Follow [AGENTS.md](AGENTS.md). [docs/MAINTAINERS.md](docs/MAINTAINERS.md) explains how an install works and its known limits. The BlastoSpec files are [spec/service.blastospec](spec/service.blastospec) and [spec/i18n.blastospec](spec/i18n.blastospec).

Customer packages contain only compiled, minified output, with no raw source, source maps, tests or specs. CI enforces this with `scripts/verify-compiled.js`.
