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

JT Sync keeps one Trello board and one Jira Cloud project in step. Each flow runs as its own Node.js 24 process with its own SQLite state file, polls both sides, and writes only what changed. Your API tokens never leave your server.

## Why JT Sync

**Two-way sync of the fields teams work with**

- Titles (with Jira key prefix on cards) and rich descriptions (canonical ADF <-> Markdown conversion that holds writes instead of flattening tables, media, panels, or mentions)
- Trello lists and Jira statuses via transitions, plus archive-to-Done
- Confirmed user maps (Jira assignee <-> Trello card members), labels, and timezone-aware due dates
- Comments in both directions and link-only attachment footers
- Custom fields (`text`, `number`, `date`, `checkbox`, `list`) in one or both directions, plus read-only Jira footer fields

**Small to operate**

- No external database: state lives in SQLite through Node 24's built-in `node:sqlite`
- Zero backend npm runtime dependencies: two single-file ESM bundles importing `node:*` built-ins only
- Built-in process supervisor (or optional bare-metal `systemd` units) and daily integrity-checked SQLite backups

**Write safety first**

- Single `WriteGate` mutation path bound to one board and one project, with fresh target reads on every write
- Per-field loop breaker (10 writes / 10 min) and per-cycle write cap (40 deferred / 50 hard stop)
- Crash-safe create and comment intents, Jira security-level holds, and zero provider deletions
- Full safety contract: [docs/architecture.md](docs/architecture.md#write-safety-invariants)

**Built-in web UI**

- Live dashboard with flow health, holds, recent writes, and request counters, plus instant pause/resume
- Visual mapping editor with diff preview, 3-step `/setup`, and 4-step `/flows/new` wizard with read-only Unito dry-run
- Write-only `/credentials` rotation with fan-out to sharing flows
- Health alerts to one generic JSON webhook at `/alerts` (Slack and Mattermost incoming webhooks display the payload's `text` field; any JSON `POST` endpoint works)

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

The web UI covers routine operation. For offline inspection, backups, and manual recovery, run the engine bundle directly (full command table in [docs/cli.md](docs/cli.md) or `--help`):

```sh
node dist/sync/jt-sync.mjs --help
node dist/sync/jt-sync.mjs check-config --config docs/config.example.json
node dist/sync/jt-sync.mjs status --config <path/to/config.json>
node dist/sync/jt-sync.mjs pause --config <path/to/config.json>
node dist/sync/jt-sync.mjs resume --config <path/to/config.json>
```

## Documentation

- [docs/credentials.md](docs/credentials.md) – dedicated sync accounts and Jira/Trello API token setup
- [docs/configuration.md](docs/configuration.md) – environment variables, data directory, and instance settings
- [docs/flow-config.md](docs/flow-config.md) – per-flow `config.json` reference and [config.example.json](docs/config.example.json)
- [docs/deployment.md](docs/deployment.md) – Docker Compose, HTTPS, reverse proxies, auth modes, backups, upgrades
- [deploy/systemd/README.md](deploy/systemd/README.md) – bare-metal Linux with socket-activated `systemd` units
- [docs/migrating-from-unito.md](docs/migrating-from-unito.md) – zero-duplication Unito migration and footer markers
- [docs/cli.md](docs/cli.md) – engine command-line reference
- [docs/architecture.md](docs/architecture.md) – runtime topology, write-safety invariants, and sync model
- [docs/roadmap.md](docs/roadmap.md) – concrete milestones on the road to `v1.0.0`
- [SECURITY.md](SECURITY.md) – security model and vulnerability reporting
- [CONTRIBUTING.md](CONTRIBUTING.md) – local setup, guidelines, and PR checklist
- [CHANGELOG.md](CHANGELOG.md) – release history

## License

Apache-2.0. See [LICENSE](LICENSE).

Built and maintained by [Connecta AG](https://github.com/connecta-ag). JT Sync is an independent project and is not affiliated with or endorsed by Atlassian, Trello, or Unito.
