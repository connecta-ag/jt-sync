<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/jt-sync/logo-dark.svg">
    <img src="assets/brand/jt-sync/logo.svg" alt="JT Sync" width="320">
  </picture>
</p>

<p align="center">
  <strong>Self-hosted, continuous two-way sync between Jira Cloud and Trello – with a web control plane, strict write-safety guards, and zero-duplication Unito migration.</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href=".node-version"><img src="https://img.shields.io/badge/node-%E2%89%A5%2024-339933.svg" alt="Node.js 24 or newer"></a>
</p>

JT Sync keeps one Trello board and one Jira Cloud project in step. Each flow runs as its own Node.js 24 process with its own SQLite state file, polls both sides, and writes only what changed. Your API tokens stay on your own server.

## Highlights

- **Two-way field sync:** titles (with Jira key prefix on cards), rich descriptions (canonical ADF <-> Markdown conversion that holds writes rather than flattening tables, media, panels, or mentions), Trello lists <-> Jira statuses via transitions, archive-to-Done, confirmed user maps (assignee <-> card members), labels, timezone-aware due dates, comments, link-only attachment footers, custom fields, and read-only Jira footer fields.
- **Small to operate:** zero external database (built-in `node:sqlite`), zero backend npm runtime dependencies, built-in process supervisor (or optional bare-metal `systemd` isolation), and daily integrity-checked SQLite backups.
- **Write safety first:** single `WriteGate` mutation path with single-board/single-project allowlist, fresh target reads, per-field loop breaker (10/10 min), per-cycle write cap (40 soft / 50 hard), crash-safe create/comment intents, security-level holds, and zero provider deletions. Details: [docs/architecture.md](docs/architecture.md#write-safety-invariants).
- **Built-in Web UI:** live flow dashboard, instant pause/resume, visual mapping editor with diff preview, 3-step `/setup`, 4-step `/flows/new` onboarding wizard with read-only Unito dry-run, write-only `/credentials` rotation with fan-out, and generic JSON webhook `/alerts`.

## 5-minute quickstart (Docker Compose)

1. Clone the repository and create your environment file:

   ```sh
   git clone https://github.com/connecta-ag/jt-sync.git
   cd jt-sync
   cp .env.example .env && chmod 600 .env
   ```

   Set `JT_SYNC_ADMIN_PASSWORD` (or `JT_SYNC_ADMIN_PASSWORD_HASH`) and `JT_SYNC_PUBLIC_URL` in `.env` (or set `JT_SYNC_DOMAIN` for bundled Caddy HTTPS).

2. Start the server:

   ```sh
   # Behind an existing reverse proxy (binds 127.0.0.1:8787)
   docker compose up -d

   # Or with automatic HTTPS via bundled Caddy (requires DNS + ports 80/443)
   docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d
   ```

3. Open the UI, sign in as `admin`, complete `/setup`, and click **Add your first flow**.

Token setup: [docs/credentials.md](docs/credentials.md). Reverse proxies, backups, and upgrades: [docs/deployment.md](docs/deployment.md). Moving off Unito: [docs/migrating-from-unito.md](docs/migrating-from-unito.md).

## Running locally without Docker

Requires Node.js 24+ and pnpm 12:

```sh
pnpm install && pnpm build
JT_SYNC_ADMIN_PASSWORD='choose-a-password' pnpm start
```

Listens on `http://127.0.0.1:8787` and stores config/state in `~/.local/share/jt-sync` (override with `JT_SYNC_DATA_DIR`).

## Command line

The web UI covers routine operation. For inspection, validation, backups, and manual recovery, invoke the engine bundle directly:

```sh
node dist/sync/jt-sync.mjs --help
node dist/sync/jt-sync.mjs check-config --config docs/config.example.json
node dist/sync/jt-sync.mjs status --config <path/to/config.json>
node dist/sync/jt-sync.mjs pause|resume --config <path/to/config.json>
node dist/sync/jt-sync.mjs backup --config <path/to/config.json>
```

## Documentation

Full map: [docs/INDEX.md](docs/INDEX.md).

- [docs/credentials.md](docs/credentials.md) – dedicated sync accounts and Jira/Trello API token setup
- [docs/configuration.md](docs/configuration.md) – environment variables, data directory, and `config.json` reference
- [docs/deployment.md](docs/deployment.md) – Docker Compose, HTTPS, reverse proxies, auth modes, backups, upgrades
- [deploy/systemd/README.md](deploy/systemd/README.md) – bare-metal Linux with socket-activated `systemd` units
- [docs/migrating-from-unito.md](docs/migrating-from-unito.md) – zero-duplication Unito migration and footer markers
- [docs/architecture.md](docs/architecture.md) – runtime topology, write-safety invariants, and sync model
- [docs/decisions/INDEX.md](docs/decisions/INDEX.md) – Architecture Decision Records (ADRs)
- [SECURITY.md](SECURITY.md) – security model and vulnerability reporting
- [CONTRIBUTING.md](CONTRIBUTING.md) – local setup, guidelines, and PR checklist
- [CHANGELOG.md](CHANGELOG.md) – release history

## License

Apache-2.0. See [LICENSE](LICENSE).

Built and maintained by [Connecta AG](https://github.com/connecta-ag). JT Sync is an independent project and is not affiliated with or endorsed by Atlassian, Trello, or Unito.
