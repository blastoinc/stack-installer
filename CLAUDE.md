# Blasto Stack Installer

Follow [AGENTS.md](AGENTS.md). [docs/MAINTAINERS.md](docs/MAINTAINERS.md) explains how an install works and its known limits. [spec/shared-sign-in.blastospec](spec/shared-sign-in.blastospec) defines how the apps sign in through Core.

Customer packages contain only compiled, minified output, with no raw source, source maps, tests or specs. CI enforces this with `scripts/verify-compiled.js`.
