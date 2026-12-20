---
title: Configuration reference
summary: Server environment variables, scrypt password hashes, data directory layout, instance settings, and per-flow config.json reference.
---

# Configuration

JT Sync is configured in three places: server **environment variables**, **instance settings** (`/setup` -> `config/instance.json`), and one **`config.json` per flow** (managed by the web UI). For Jira and Trello token setup, see [credentials.md](credentials.md).

## Environment variables

Read once at server start (`pnpm start`, `node dist/ui/server.mjs`, or the container).

| Variable | Default | Purpose |
|---|---|---|
| `JT_SYNC_DATA_DIR` | `~/.local/share/jt-sync` | Data directory holding `config/` and `state/` (mode `0700`; Docker mounts `/data`) |
| `JT_SYNC_ADMIN_USER` | `admin` | Built-in Basic Auth username (no `:` or control chars) |
| `JT_SYNC_ADMIN_PASSWORD` | none | Plain-text Basic Auth password (enables Basic Auth) |
| `JT_SYNC_ADMIN_PASSWORD_HASH` | none | Salted `scrypt$<saltHex>$<hashHex>` hash (preferred; overrides plain password) |
| `JT_SYNC_AUTH_MODE` | derived | `basic` or `proxy`. Unset: Basic Auth when password/hash set, else no auth (loopback only) |
| `JT_SYNC_OPERATOR_HEADER` | `x-remote-user` | Identity header trusted in `proxy` mode (lowercase, digits, hyphens) |
| `JT_SYNC_PUBLIC_URL` | none | `https://` origin users open (no path); enforces CSRF `Origin` and alert links |
| `JT_SYNC_UI_ORIGIN` | public URL | Comma-separated allowed origins when reachable under multiple origins |
| `JT_SYNC_JIRA_SITE` | none | Jira Cloud `https://` origin (usually set at `/setup`) |
| `JT_SYNC_DEFAULT_TIMEZONE` | `UTC` | Default IANA time zone for due dates in new flows (e.g. `Europe/Berlin`) |
| `JT_SYNC_FOOTER_MARKER` | `jt-sync-v1` | Ownership marker in footer links (3 to 32 chars, `[a-z0-9-]`, not `jira`/`trello`) |
| `JT_SYNC_ACCEPTED_FOOTER_MARKERS` | none | Comma-separated older markers (max 8) recognized as owned ([migrating-from-unito.md](migrating-from-unito.md#5-coming-from-another-footer-marker)) |
| `JT_SYNC_RUNTIME_MODE` | `supervisor` | `supervisor` (server runs engines) or `systemd` (socket-activated units; auto-detected) |
| `JT_SYNC_ENGINE_BUNDLE` | `dist/sync/jt-sync.mjs` | Engine bundle path launched by the supervisor |
| `JT_SYNC_APPROVED_FLOWS` | data dir / `/etc` | Registry path (`config/approved-flows.json` in supervisor mode; `/etc/jt-sync-engine/approved-flows.json` in systemd) |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | Listening address and port |
| `JT_SYNC_ALLOW_INSECURE_NO_AUTH` | none | `1` allows non-loopback binding without auth (do not use on reachable networks) |

Docker Compose also reads `JT_SYNC_DOMAIN` (domain for bundled Caddy) and `JT_SYNC_PORT` (host port, default `8787`); see [.env.example](../.env.example).

Notes:
- Env vars for `jiraSite`, `publicUrl`, `defaultTimeZone`, `footerMarker`, `acceptedFooterMarkers`, and `operatorHeader` override `instance.json` and appear locked at `/setup`.
- `JT_SYNC_PUBLIC_URL` requires `https://` (`http://localhost` allowed only when `NODE_ENV` is not `production`). Without it (or `JT_SYNC_UI_ORIGIN`), changing browser requests fail unless `proxy` mode supplies matching `Host` + `X-Forwarded-Proto: https`.
- Changing `defaultTimeZone` or `footerMarker` affects newly created flows only.

### Generating a password hash

```sh
node -e 'const c=require("node:crypto"),s=c.randomBytes(16);process.stdin.once("data",d=>{console.log(["scrypt",s.toString("hex"),c.scryptSync(String(d).trim(),s,64).toString("hex")].join("$"));process.exit()})'
```

Wrap the output in single quotes in `.env` so Docker Compose does not expand `$`: `JT_SYNC_ADMIN_PASSWORD_HASH='scrypt$...'`.

### Advanced variables

- `JT_SYNC_UI_ETC` / `JT_SYNC_UI_STATE` / `JT_SYNC_UI_WEB_DIR` – override config dir, state dir, or built web app dir.
- `JT_SYNC_UI_ACTION_SOCKET` – systemd root helper socket (default `/run/jt-sync-ui-action/action.sock`).
- `JT_SYNC_UI_SYSTEMCTL_OFF` – `1` skips `systemctl` queries in development.
- `NODE_ENV` – `production` disables localhost origin/webhook allowances.

The supervisor spawns engines with a minimal environment (`PATH`, `HOME`, `TZ`, `LANG`, `LC_ALL`, `TMPDIR`, `NODE_EXTRA_CA_CERTS`, `NODE_USE_ENV_PROXY`, proxy vars, `JT_SYNC_APPROVED_FLOWS`); admin credentials are never passed down.

## Data directory layout

```text
<data dir>/
  config/
    instance.json            instance settings (mode 0600)
    approved-flows.json      approved flows registry
    enabled-flows.json       flows started at boot (supervisor mode)
    shared/{jira,trello}.env shared credentials (mode 0600)
    flows/<flow>/config.json flow configuration
    flows/<flow>/{jira,trello}.env
  state/
    <flow>.sqlite            per-flow sync state
    adoption/<flow>/         adoption plan, report, and logs
    backups/                 daily SQLite backups (newest 5 per flow)
    ui-alerts.json           alert webhook settings (mode 0600)
```

## Instance settings (`config/instance.json`)

Edited at `/setup` in supervisor mode (unknown keys refused; in systemd mode set env vars in `/etc/jt-sync-engine/ui.env` instead): `jiraSite` (cannot change while flows exist; changing removes shared Jira credentials), `publicUrl`, `defaultTimeZone` (`UTC`), `footerMarker` (`jt-sync-v1`), `acceptedFooterMarkers` (`[]`), `operatorHeader` (`x-remote-user`).

## Flow configuration (`config.json`)

See the complete, CI-validated example in [config.example.json](config.example.json). Validate any file offline:

```sh
node dist/sync/jt-sync.mjs check-config --config docs/config.example.json
```

| Section | Key rules and options |
|---|---|
| Top level | `flow` (lowercase `[a-z0-9-]`, max 32 chars; `soak`, `shared`, `new` reserved), `pollIntervalMs` (>= `1000`, UI default `30000`), `stateFile` (absolute or `~/` outside checkout), `dryRun`, `titleSeparator` (default ` ⁃ `), `intakePerCycle` (default `3`; refused if `intakePerCycle * worstCaseWrites > 40`). |
| `jira` | `site` (`https://` origin), `projectKey`, `projectId`, `issueType` (`{ id, name }`), `credentialsFile`. |
| `trello` | `boardShortLink` (8 chars), `boardId` (24 chars), `lists` (`[{ id, name, closed }]`), `listsResolvedAt`, `defaultListId` (open list), `credentialsFile`. |
| `allowlist` | `boardIds` (exactly `[trello.boardId]`) and `projectIds` (exactly `[jira.projectId]`). Any other value is refused. |
| `status` | `lists` (`[{ listId, name, statusIds, defaultStatusId }]`, each list once), `doneStatusId` (target on card archive; must belong to a mapped list), `statusNames`, `resolvedAt`. |
| `users` | Optional array of `{ trelloMemberId, jiraAccountId, displayName, confirmed }`. Only `confirmed: true` entries sync; each account/member confirmed at most once. |
| `labels` | Optional `map` (`[{ trello, jira }]` for differing names; Jira labels cannot contain whitespace) and `createMissingBoardLabels` (default `false`). |
| `due` | Optional `timeZone` (IANA, default `UTC`) and `time` (`HH:MM` wall time on Trello cards, default `17:00`). |
| `customFields` | Optional mappings (`trelloFieldId`, `jiraFieldId`, `trelloType`, `jiraSchema`, `direction`: `both\|trelloToJira\|jiraToTrello`, optional `jiraClearable`, `optionMap` for `list`, required `valueMap` for `checkbox`). Supports text (single-line), number, date/date-time, checkbox, and dropdown/priority; rich text is refused. |
| `footerFields` | Optional `[{ trelloFieldId, label? }]` shown as read-only lines in the Jira footer; mutually exclusive with `customFields`. |
| `footer` | Optional `marker` (default `jt-sync-v1`) and `acceptedMarkers` (up to 8 older markers upgraded on next footer write). |
| `adoption` | Optional `rule` (`trello-leads` default, or `last-change-wins` for initial alignment only), `archived` (`suspended` default, or `skip`), and `manualPairs` (`[{ cardId, issueKey }]`). |
| Test-only keys | `pairTitleFilter`, `pairTitleExclude`, and `soak` isolate test boards; leave unset in production. |
