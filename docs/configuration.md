---
title: Configuration reference
summary: Server environment variables, scrypt password hashes, data directory layout, and instance settings.
---

# Configuration

JT Sync is configured in three places:

1. **Environment variables** of the server process: listening address, authentication, data directory.
2. **Instance settings**, edited at `/setup` and stored in `config/instance.json`: Jira site, default time zone, footer markers.
3. **One `config.json` per flow**, written and edited by the web UI: see [flow-config.md](flow-config.md) and [config.example.json](config.example.json).

For Jira and Trello API token setup, see [credentials.md](credentials.md).

## Environment variables

Read once at server start (`pnpm start`, `node dist/ui/server.mjs`, or the container).

| Variable | Default | Purpose |
|---|---|---|
| `JT_SYNC_DATA_DIR` | `~/.local/share/jt-sync` | Data directory holding `config/` and `state/` (created mode `0700`; Docker mounts `/data`) |
| `JT_SYNC_ADMIN_USER` | `admin` | Username for built-in Basic Auth (no `:` and no control characters) |
| `JT_SYNC_ADMIN_PASSWORD` | none | Plain-text Basic Auth password; setting it (or the hash) enables Basic Auth |
| `JT_SYNC_ADMIN_PASSWORD_HASH` | none | Salted `scrypt$<saltHex>$<hashHex>` hash (preferred; overrides plain password when both are set) |
| `JT_SYNC_AUTH_MODE` | derived | `basic` or `proxy`. Unset: Basic Auth when password/hash is set, else no auth (loopback only). `basic` without a password or hash refuses to start. `proxy` trusts the reverse proxy's identity header |
| `JT_SYNC_OPERATOR_HEADER` | `x-remote-user` | Identity header trusted in `proxy` mode (lowercase letters, digits, hyphens; `authorization`, `cookie`, `host`, `origin`, and `content-type` are refused) |
| `JT_SYNC_PUBLIC_URL` | none | `https://` origin users open, without a path (e.g. `https://jt-sync.example.com`); enforces CSRF `Origin` and alert links |
| `JT_SYNC_UI_ORIGIN` | public URL | Comma-separated allowed origins when the UI is reachable under more than one origin |
| `JT_SYNC_JIRA_SITE` | none | Jira Cloud `https://` origin (e.g. `https://your-org.atlassian.net`); usually entered at `/setup` |
| `JT_SYNC_DEFAULT_TIMEZONE` | `UTC` | Default IANA time zone for due dates in new flows (e.g. `Europe/Berlin`) |
| `JT_SYNC_FOOTER_MARKER` | `jt-sync-v1` | Ownership marker in footer links (3 to 32 chars: `[a-z0-9-]`, never `jira` or `trello`) |
| `JT_SYNC_ACCEPTED_FOOTER_MARKERS` | none | Comma-separated older markers (max 8) treated as owned ([migrating-from-unito.md](migrating-from-unito.md#5-coming-from-another-footer-marker)) |
| `JT_SYNC_RUNTIME_MODE` | `supervisor` | `supervisor` (server runs flow engines itself) or `systemd` (socket-activated units; auto-detected under systemd) |
| `JT_SYNC_ENGINE_BUNDLE` | `dist/sync/jt-sync.mjs` next to server bundle | Path of the engine bundle started by the supervisor |
| `JT_SYNC_APPROVED_FLOWS` | see notes | Registry path read by the engine CLI: unset uses `/etc/jt-sync-engine/approved-flows.json` if it exists, and no registry otherwise; supervisor mode sets it to `config/approved-flows.json` |
| `HOST` | `127.0.0.1` | Listening address |
| `PORT` | `8787` | Listening port |
| `JT_SYNC_ALLOW_INSECURE_NO_AUTH` | none | `1` allows listening on a non-loopback address without authentication (refused otherwise; never set on a reachable network) |

Docker Compose files read two additional Compose-only variables documented in [.env.example](../.env.example): `JT_SYNC_DOMAIN` (domain for bundled Caddy) and `JT_SYNC_PORT` (host port, default `8787`).

Notes:
- Setting `JT_SYNC_JIRA_SITE`, `JT_SYNC_PUBLIC_URL`, `JT_SYNC_DEFAULT_TIMEZONE`, `JT_SYNC_FOOTER_MARKER`, `JT_SYNC_ACCEPTED_FOOTER_MARKERS`, or `JT_SYNC_OPERATOR_HEADER` overrides `instance.json` and locks the field at `/setup`.
- `publicUrl` and `operatorHeader` have no field in the web UI; set them through environment variables (`JT_SYNC_PUBLIC_URL`, `JT_SYNC_OPERATOR_HEADER`).
- `JT_SYNC_PUBLIC_URL` must be `https://` (`http://localhost` is accepted only on a loopback development server when `NODE_ENV` is not `production`). Without a public URL or `JT_SYNC_UI_ORIGIN`, changing browser requests fail with `"Origin not allowed"` unless `proxy` mode matches `https://` + `Host` with `X-Forwarded-Proto: https`.
- Changing `defaultTimeZone` or `footerMarker` affects newly created flows only.

### Generating a password hash

Run this with Node 24, type the password, and press Enter (reads from stdin):

```sh
node -e 'const c=require("node:crypto"),s=c.randomBytes(16);process.stdin.once("data",d=>{console.log(["scrypt",s.toString("hex"),c.scryptSync(String(d).trim(),s,64).toString("hex")].join("$"));process.exit()})'
```

In a Docker Compose `.env` file, wrap the output in single quotes so Compose does not expand `$`:

```sh
JT_SYNC_ADMIN_PASSWORD_HASH='scrypt$3f1c...$9a7e...'
```

### Advanced variables

Most installations never set these:
- `JT_SYNC_UI_ETC` – configuration directory (default: `config/` in `JT_SYNC_DATA_DIR` in supervisor mode, or `/etc/jt-sync-engine` in systemd mode).
- `JT_SYNC_UI_STATE` – state directory (default: `state/` in `JT_SYNC_DATA_DIR` in supervisor mode, or `/var/lib/jt-sync-engine` in systemd mode).
- `JT_SYNC_UI_WEB_DIR` – directory of the built web app (default: `web/` next to the server bundle).
- `JT_SYNC_UI_ACTION_SOCKET` – systemd mode root action helper socket (default: `/run/jt-sync-ui-action/action.sock`).
- `JT_SYNC_UI_SYSTEMCTL_OFF` – systemd mode: `1` skips `systemctl` queries (development).
- `NODE_ENV` – `production` disables development allowances (`http://localhost` origins and webhooks).

The supervisor starts each engine with a minimal environment (`PATH`, `HOME`, `TZ`, `LANG`, `LC_ALL`, `TMPDIR`, `NODE_EXTRA_CA_CERTS`, `NODE_USE_ENV_PROXY`, `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`, and `JT_SYNC_APPROVED_FLOWS`). Admin credentials are never passed on.

## Data directory layout

```text
<data directory>/
  config/
    instance.json            instance settings (mode 0600)
    approved-flows.json      registry of approved flows
    enabled-flows.json       flows started at boot (supervisor mode)
    shared/jira.env          shared Jira credentials
    shared/trello.env        shared Trello credentials
    flows/<flow>/config.json per-flow configuration
    flows/<flow>/jira.env    flow Jira credentials
    flows/<flow>/trello.env  flow Trello credentials
  state/
    <flow>.sqlite            sync state of one flow
    adoption/<flow>/         adoption plan, report, and command output
    backups/                 daily state copies (newest 5 per flow)
    ui-alerts.json           alert settings (mode 0600)
```

## Instance settings (`config/instance.json`)

Edited at `/setup` in supervisor mode; unknown keys are refused. (In `systemd` mode `/etc/jt-sync-engine` is mounted read-only by the UI service, so set instance values in `/etc/jt-sync-engine/ui.env` and restart `jt-sync-ui.service`; see [deploy/systemd/README.md](../deploy/systemd/README.md).)

- `jiraSite` – Jira Cloud `https://` origin. Cannot change while flows exist; saving a different site removes stored shared Jira credentials so they are never sent to another site.
- `defaultTimeZone` – default `UTC`.
- `footerMarker` – default `jt-sync-v1`.
- `acceptedFooterMarkers` – default empty, at most 8.
- `publicUrl` and `operatorHeader` – stored in the schema if present, but have no `/setup` UI field; configure them via `JT_SYNC_PUBLIC_URL` and `JT_SYNC_OPERATOR_HEADER`.
