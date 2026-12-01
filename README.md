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

JT Sync keeps one Trello board and one Jira Cloud project in step. A flow is exactly one board paired with one project. Each flow runs as its own engine process, polls both sides, and writes only what changed. You run it on your own server, and your API tokens never leave it.

## Why JT Sync

**Two-way sync of the fields teams work with**

- Title, with the Jira key as a prefix on the card
- Rich description: Jira ADF and Trello Markdown are converted through one canonical form, and a write that would destroy structure the other side cannot carry (tables, media, panels, mentions) is held instead of sent
- Trello lists and Jira statuses, through Jira's transition API
- Archiving a card moves the issue to Done
- Jira assignee and Trello members, by a user map you confirm
- Labels, with explicit pairs where the names differ
- Due dates, at a wall time in a time zone you choose
- Comments in both directions
- Attachment links in the footer of the counterpart
- Custom fields (text, number, date, checkbox, list), per field in both directions or one
- Footer fields: selected Trello custom fields shown as read-only lines in the Jira footer

**Small to operate**

- No external database: state lives in SQLite through Node 24's built-in `node:sqlite`
- No npm runtime dependencies in the backend: the server and the engine are two single-file bundles that import `node:*` built-ins only
- Built-in process supervisor: one engine process per flow, restarted after an unexpected exit
- A consistent SQLite backup of every flow every 24 hours, newest five kept

**Write safety first**

- Strict allowlist: a flow can write to its one board and its one project, nothing else
- One write path, the `WriteGate`: every write is re-checked against the allowlist with a fresh read before it is sent
- Per-field loop breaker: ten writes of one field of one pair within ten minutes pause the flow
- Per-cycle write cap: writes beyond 40 in a cycle are deferred to the next one, and 50 is a hard stop
- Crash-safe create and comment intents: an interrupted create or comment is recovered, not sent twice
- Issues with a Jira security level are held and never written
- No issue, card, comment or attachment is ever deleted

**Built-in web UI**

- Live dashboard of all flows, with health, holds, recent writes and request counters
- Pause and resume, per flow or for all flows at once
- Mapping editor for lists and statuses, people, labels, due dates and custom fields, with a diff before you apply
- 3-step first-run setup at `/setup`: Jira Cloud URL, shared Jira account, shared Trello account
- 4-step wizard at `/flows/new` to add a board, including adoption of pairs an earlier sync tool such as Unito created
- Write-only credential rotation at `/credentials`: tokens are verified, stored, and never shown again
- Health alerts to one generic JSON webhook at `/alerts`. Slack and Mattermost incoming webhooks display the payload's `text` field; any service that accepts a JSON `POST` can receive it

## 5-minute quickstart (Docker Compose)

1. Clone the repository and create your environment file:

   ```sh
   git clone https://github.com/connecta-ag/jt-sync.git
   cd jt-sync
   cp .env.example .env && chmod 600 .env
   ```

   Edit `.env` and set `JT_SYNC_ADMIN_PASSWORD` and `JT_SYNC_PUBLIC_URL` (the `https://` address you will open in the browser). For the automatic HTTPS option below, set `JT_SYNC_DOMAIN` instead: the public URL is then derived from it.

2. Start it, in one of two ways:

   ```sh
   # Behind a reverse proxy you already run (listens on 127.0.0.1:8787)
   docker compose up -d

   # Or with automatic HTTPS through the bundled Caddy (requires DNS pointing here and ports 80/443 open)
   docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d
   ```

3. Open the address in your browser and sign in as `admin` with your password. Complete the three setup steps at `/setup` (Jira Cloud URL, Jira API token, Trello API key and token), then click **Add your first flow**.

Where to get the tokens: [docs/configuration.md](docs/configuration.md#creating-the-api-credentials). Reverse proxies, backups and upgrades: [docs/deployment.md](docs/deployment.md). Coming from Unito: [docs/migrating-from-unito.md](docs/migrating-from-unito.md).

## Running locally without Docker

Requirements: Node.js 24 or newer and pnpm 12.

```sh
pnpm install
pnpm build
JT_SYNC_ADMIN_PASSWORD='choose-a-password' pnpm start
```

The server listens on `http://127.0.0.1:8787` and keeps configuration and state in `~/.local/share/jt-sync` (change it with `JT_SYNC_DATA_DIR`). Sign in as `admin`.

## Command line

The web UI covers day-to-day operation. The engine bundle is also a command line tool for inspection and recovery:

```sh
node dist/sync/jt-sync.mjs <command> --config FILE
```

- `version` – print the build (the only command without `--config`)
- `check-config` – validate a flow configuration and print its flow, ids and paths as JSON; opens no state file and sends no request
- `whoami` – show the Jira and Trello accounts the credentials sign in as
- `status [--json]` – pairs, holds, recent writes and request counters from the state file
- `pause` / `resume` `[--flow NAME] [--reason TEXT]` – stop and continue writes
- `once` / `run` `[--dry-run]` – one sync cycle, or the polling loop
- `backup [--dir DIR]` – a consistent copy of the state while the engine runs
- `propose-users` / `propose-fields` – read-only proposals for the user map and custom fields
- `adopt-plan --out DIR` / `adopt-apply --plan FILE` – plan and apply the adoption of existing pairs
- `reactivate --pair ID` – lift a suspension and store both current sides as the new baseline, without a write
- `intent list|link|abandon` – resolve a create the engine could not confirm by itself

Run `node dist/sync/jt-sync.mjs --help` for every option. A valid example configuration is in [docs/config.example.json](docs/config.example.json).

## Documentation

- [docs/configuration.md](docs/configuration.md) – environment variables, the flow `config.json`, API credentials
- [docs/deployment.md](docs/deployment.md) – Docker Compose, HTTPS, reverse proxies, systemd, backups, upgrades
- [docs/migrating-from-unito.md](docs/migrating-from-unito.md) – taking over a board from Unito without duplicates
- [docs/architecture.md](docs/architecture.md) – runtime topology, write-safety invariants, sync model
- [docs/config.example.json](docs/config.example.json) – a complete, valid flow configuration
- [SECURITY.md](SECURITY.md) – security model and how to report a vulnerability
- [CONTRIBUTING.md](CONTRIBUTING.md) – local setup, engineering guidelines, pull request checklist
- [LICENSE](LICENSE) – Apache License 2.0

## License

Apache-2.0. See [LICENSE](LICENSE).

Built and maintained by [Connecta AG](https://github.com/connecta-ag). JT Sync is an independent project and is not affiliated with or endorsed by Atlassian, Trello or Unito.
