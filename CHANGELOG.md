# Changelog

All notable changes to JT Sync are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases use [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Standalone documentation checker (`scripts/check-docs.mjs`, `pnpm docs:check`, `pnpm docs:build`) enforcing internal links and anchors, per-doc size budgets, generated `docs/INDEX.md` freshness, environment-variable parity, `CLAUDE.md -> AGENTS.md` parity, and sealed-ADR protection.
- Agent routing guide (`AGENTS.md` with `CLAUDE.md` symlink), public ADRs under `docs/decisions/`, `CHANGELOG.md`, and `.github/PULL_REQUEST_TEMPLATE.md`.
- Split API token setup into `docs/credentials.md` and bare-metal systemd instructions into `deploy/systemd/README.md` for faster scanning and lower token cost.

## [0.1.0] – 2026-12-01

### Added

- Continuous bidirectional Jira Cloud and Trello sync engine (`apps/sync/`) on Node 24 built-in `node:sqlite` with zero backend npm runtime dependencies.
- `WriteGate` safety controls: single-board/single-project allowlist, fresh target reads, per-field loop breaker, per-cycle write cap (40 soft / 50 hard), crash-safe create/comment intents, security-level holds, and zero provider deletions.
- Built-in Web UI control plane (`apps/ui/`) with live flow overview, pause/resume, visual mapping editor, 3-step `/setup`, 4-step `/flows/new` wizard with read-only Unito adoption dry-run, write-only `/credentials` rotation with fan-out, and generic JSON webhook `/alerts`.
- Supervisor mode (default) and optional bare-metal Linux `systemd` socket-activated mode, Docker Compose + optional Caddy HTTPS setup, and daily SQLite backups.
