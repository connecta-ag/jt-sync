# Configuration

JT Sync is configured in three places:

1. **Environment variables** of the server process: listening address, authentication, data directory
2. **Instance settings**, edited at `/setup` in the web UI and stored in `config/instance.json`: Jira site, default time zone, footer markers
3. **One `config.json` per flow**, written by the web UI when you add a board and edited on the flow's settings page

You rarely edit files by hand. This page is the reference for what each value means.

## Environment variables

Read once at server start (`pnpm start`, `node dist/ui/server.mjs`, or the container).

| Variable | Default | Purpose |
|---|---|---|
| `JT_SYNC_DATA_DIR` | `~/.local/share/jt-sync` | Data directory. Holds `config/` (instance settings, flow configurations, credential files) and `state/` (SQLite state, adoption plans, backups, alert settings). Created with mode `0700`. The Docker setup mounts a volume at `/data` and points this variable there |
| `JT_SYNC_ADMIN_USER` | `admin` | User name for built-in Basic Auth. No `:` and no control characters |
| `JT_SYNC_ADMIN_PASSWORD` | none | Password for built-in Basic Auth, in plain text. Setting it (or the hash) switches Basic Auth on |
| `JT_SYNC_ADMIN_PASSWORD_HASH` | none | The password as `scrypt$<saltHex>$<hashHex>`, so no plain text is stored. Used instead of `JT_SYNC_ADMIN_PASSWORD` when both are set. See [below](#generating-a-password-hash) |
| `JT_SYNC_AUTH_MODE` | derived | `basic` or `proxy`. Unset: Basic Auth when a password or hash is set, otherwise no authentication (loopback only). `basic` without a password or hash refuses to start. `proxy` trusts the identity header of your reverse proxy |
| `JT_SYNC_OPERATOR_HEADER` | `x-remote-user` | Request header that carries the signed-in user in proxy mode. Recorded as the operator of every action. Lower-case letters, digits and hyphens; `authorization`, `cookie`, `host`, `origin` and `content-type` are refused |
| `JT_SYNC_PUBLIC_URL` | none | The `https://` origin users open, without a path, for example `https://jt-sync.example.com`. Changing requests are accepted from this origin only, and alert payloads link to it |
| `JT_SYNC_UI_ORIGIN` | the public URL | Comma-separated list of origins that may send changing requests. Set it only when the UI is reachable under more than one origin |
| `JT_SYNC_JIRA_SITE` | none | Your Jira Cloud site as an `https://` origin, for example `https://your-org.atlassian.net`. Usually entered at `/setup` instead |
| `JT_SYNC_DEFAULT_TIMEZONE` | `UTC` | IANA time zone new flows use for due dates, for example `Europe/Berlin` |
| `JT_SYNC_FOOTER_MARKER` | `jt-sync-v1` | Ownership marker in the footer links JT Sync writes. 3 to 32 characters: lower-case letters, digits, hyphens. Not `jira` or `trello` |
| `JT_SYNC_ACCEPTED_FOOTER_MARKERS` | none | Comma-separated older markers, at most 8, whose footers count as this server's own. See [Migrating from Unito](migrating-from-unito.md#5-coming-from-another-footer-marker) |
| `JT_SYNC_RUNTIME_MODE` | `supervisor` | `supervisor`: the server runs the flow engines itself. `systemd`: engines are systemd units (see [Deployment](deployment.md#bare-metal-linux-with-systemd)). systemd socket activation selects `systemd` automatically |
| `JT_SYNC_ENGINE_BUNDLE` | `dist/sync/jt-sync.mjs` next to the server bundle | Path of the engine bundle the supervisor starts |
| `JT_SYNC_APPROVED_FLOWS` | see text | Read by the engine command line: path of the approved flows registry. Unset, the engine uses `/etc/jt-sync-engine/approved-flows.json` when that file exists, and no registry otherwise. In supervisor mode the server sets it for every engine it starts to `config/approved-flows.json` in the data directory |
| `HOST` | `127.0.0.1` | Listening address |
| `PORT` | `8787` | Listening port |
| `JT_SYNC_ALLOW_INSECURE_NO_AUTH` | none | `1` allows listening on a non-loopback address without any authentication. The server refuses to start in that situation otherwise. Do not set it on a reachable network |

Notes:

- A value set through `JT_SYNC_JIRA_SITE`, `JT_SYNC_PUBLIC_URL`, `JT_SYNC_DEFAULT_TIMEZONE`, `JT_SYNC_FOOTER_MARKER`, `JT_SYNC_ACCEPTED_FOOTER_MARKERS` or `JT_SYNC_OPERATOR_HEADER` overrides `instance.json` and is shown as locked at `/setup`. Change it in the environment.
- The public URL and the operator header have no field in the web UI. Set them through the environment.
- `JT_SYNC_PUBLIC_URL` must be `https://`. `http://localhost` is accepted only for a development server (loopback address, `NODE_ENV` not `production`).
- Without a public URL or `JT_SYNC_UI_ORIGIN`, a production server refuses changing requests from browsers ("Origin not allowed"). The one exception is proxy mode, where a request is accepted when its `Origin` equals `https://` plus the `Host` header and the proxy sends `X-Forwarded-Proto: https`.
- The footer marker and the default time zone are copied into a flow's `config.json` when the flow is created. Changing them later affects new flows only.
- The Docker Compose files read two further variables that only they use: `JT_SYNC_DOMAIN` (the domain for the bundled Caddy) and `JT_SYNC_PORT` (the host port, default `8787`). `.env.example` documents them.

### Generating a password hash

Run this with Node 24, type the password, and press Enter:

```sh
node -e 'const c=require("node:crypto"),s=c.randomBytes(16);process.stdin.once("data",d=>{console.log(["scrypt",s.toString("hex"),c.scryptSync(String(d).trim(),s,64).toString("hex")].join("$"));process.exit()})'
```

It prints one line of the form `scrypt$<saltHex>$<hashHex>`. The hash contains `$` characters. In a Docker Compose `.env` file, put it in single quotes so Compose does not treat them as variables:

```sh
JT_SYNC_ADMIN_PASSWORD_HASH='scrypt$3f1c...$9a7e...'
```

### Advanced variables

These exist for unusual layouts and for development. Most installations never set them.

- `JT_SYNC_UI_ETC` – configuration directory. Default: `config/` in the data directory (supervisor mode) or `/etc/jt-sync-engine` (systemd mode)
- `JT_SYNC_UI_STATE` – state directory. Default: `state/` in the data directory (supervisor mode)
- `JT_SYNC_UI_WEB_DIR` – directory of the built web app. Default: `web/` next to the server bundle
- `JT_SYNC_UI_ACTION_SOCKET` – systemd mode: socket of the root action helper. Default: `/run/jt-sync-ui-action/action.sock`
- `JT_SYNC_UI_SYSTEMCTL_OFF` – systemd mode: `1` skips `systemctl` queries (development)
- `NODE_ENV` – `production` switches off the development allowances (`http://localhost` origins and webhooks)

The supervisor starts each engine with a minimal environment: `PATH`, `HOME`, `TZ`, `LANG`, `LC_ALL`, `TMPDIR`, `NODE_EXTRA_CA_CERTS`, `NODE_USE_ENV_PROXY`, the `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` variables in either case, and `JT_SYNC_APPROVED_FLOWS`. The admin password is never passed on.

## Data directory layout

```text
<data directory>/
  config/
    instance.json            instance settings (mode 0600)
    approved-flows.json      registry of approved flows
    enabled-flows.json       flows the supervisor starts at boot
    shared/jira.env          shared Jira credentials
    shared/trello.env        shared Trello credentials
    flows/<flow>/config.json one flow configuration
    flows/<flow>/jira.env    the flow's Jira credentials
    flows/<flow>/trello.env  the flow's Trello credentials
  state/
    <flow>.sqlite            sync state of one flow
    adoption/<flow>/         adoption plan, report and command output
    backups/                 daily state copies
    ui-alerts.json           alert settings (mode 0600)
```

## Instance settings

Edited at `/setup` and stored in `config/instance.json` in supervisor mode. Unknown keys are refused. (In `systemd` mode `/etc/jt-sync-engine` is mounted read-only by the UI service, so set instance values in `/etc/jt-sync-engine/ui.env` and restart `jt-sync-ui.service` instead.)

- `jiraSite` – the Jira Cloud site as an `https://` origin. It cannot change while flows exist, because every flow is approved for its site. Saving a different site removes the stored shared Jira credentials, so they are never sent to another site
- `publicUrl` – see `JT_SYNC_PUBLIC_URL`
- `defaultTimeZone` – default `UTC`
- `footerMarker` – default `jt-sync-v1`
- `acceptedFooterMarkers` – default empty, at most 8
- `operatorHeader` – default `x-remote-user`

## Flow configuration (`config.json`)

One file per flow. A complete, valid example is [config.example.json](config.example.json). Validate any file without touching Jira or Trello:

```sh
node dist/sync/jt-sync.mjs check-config --config docs/config.example.json
```

When you add a flow in the web UI, the server discovers the ids from Jira and Trello and writes this file for you, with absolute paths inside the data directory.

### Top level

- `flow` – name of the flow: lower-case letters, digits and hyphens. In the web UI at most 32 characters, starting with a letter or digit; `soak`, `shared` and `new` are reserved
- `pollIntervalMs` – pause between sync cycles in milliseconds, at least `1000`. The web UI uses `30000` for new flows
- `stateFile` – the flow's SQLite state. An absolute or `~/` path outside the source checkout. One state file serves one flow on one Jira site
- `dryRun` – `true`: the engine reads and decides, and sends no write
- `titleSeparator` – text between the Jira key and the title on the card, one line, not blank. The web UI uses ` ⁃ ` for new flows
- `intakePerCycle` – optional, default `3`. How many new records get a counterpart per cycle. Refused when this number times the worst-case writes one new record needs exceeds 40. Every mapped custom field adds one write to that worst case, so many custom fields can require a lower value

### `jira`

- `site` – the Jira Cloud site, `https://` origin only (no path, query or credentials)
- `projectKey` and `projectId` – the one project of this flow
- `issueType` – `{ "id", "name" }` of the issue type counterparts are created as
- `credentialsFile` – absolute or `~/` path of the Jira credential file

### `trello`

- `boardShortLink` – the 8 characters after `/b/` in the board URL
- `boardId` – the board's 24-character id
- `lists` – every list of the board as `{ "id", "name", "closed" }`
- `listsResolvedAt` – when the lists were read (ISO time), or `null`
- `defaultListId` – an open list
- `credentialsFile` – absolute or `~/` path of the Trello credential file

### `allowlist`

- `boardIds` – exactly one entry, equal to `trello.boardId`
- `projectIds` – exactly one entry, equal to `jira.projectId`

Any other content is refused. The write gate checks every write against these two ids.

### `status`

Maps Trello lists to Jira statuses.

- `lists` – one entry per mapped open list: `listId`, `name`, `statusIds` (the Jira statuses that count as this list) and `defaultStatusId` (the status an issue moves to when its card enters the list; must be one of `statusIds`). A list appears at most once
- `doneStatusId` – the status an issue gets when its card is archived. It must belong to one of the mapped lists
- `statusNames` – status id to display name
- `resolvedAt` – when the statuses were read (ISO time)

### `users`

Optional. Each entry is `{ "trelloMemberId", "jiraAccountId", "displayName", "confirmed" }`. Only entries with `"confirmed": true` are synced. A Trello member or Jira account can be confirmed once. `propose-users` and the People section of the web UI propose entries by matching names; you confirm them.

Jira has one assignee and a card can have several members. The assignee is always a member of the card.

### `labels`

Optional.

- `map` – explicit pairs `{ "trello", "jira" }` for labels whose names differ. Jira labels cannot contain white space. Each name is used once per side. Labels without an entry are matched by name
- `createMissingBoardLabels` – `true` lets the engine create a board label when a Jira label has no counterpart. Default off

### `due`

Optional. Jira stores a due date as a calendar date, Trello as a point in time.

- `timeZone` – IANA zone, default `UTC` (new flows from the web UI start with the instance default)
- `time` – wall time `HH:MM` a Jira date gets on the card, default `17:00`

### `customFields`

Optional list of field mappings:

- `trelloFieldId` – 24-character id of the Trello custom field
- `jiraFieldId` – a Jira field id such as `customfield_10050` or `priority`
- `trelloType` – `text`, `number`, `date`, `checkbox` or `list`
- `jiraSchema` – the schema Jira reports for the field: `type`, and `custom`, `system` or `items` where present
- `direction` – `both`, `trelloToJira` or `jiraToTrello`
- `jiraClearable` – optional; `false` when the Jira field must never be emptied
- `optionMap` – for `list`: Trello option id to Jira option id or exact option value. Values are unique; unlisted options have no counterpart
- `valueMap` – required for `checkbox`: `{ "true": ..., "false": ... }` as Jira option ids or values, or booleans for a Jira boolean field

Supported combinations: text with a single-line text field, number with number, date with date or date-time, checkbox with a select, checkbox group or boolean field, list with a select field or priority. Rich text (multi-line) fields are refused. Each Trello field and each Jira field can be mapped once. `propose-fields` prints the names, ids and schemas of both sides.

### `footerFields`

Optional. Trello custom fields that are shown as read-only `Label: value` lines in the footer of the Jira issue. Each entry is `{ "trelloFieldId", "label" }`; the label is optional and one line. A field cannot be in both `footerFields` and `customFields`.

### `footer`

Optional. JT Sync marks the link between a card and its issue with a footer at the end of both descriptions. The link carries an ownership marker.

- `marker` – the marker this flow writes, default `jt-sync-v1`
- `acceptedMarkers` – up to 8 older markers whose footers this flow also reads as its own. The next footer write replaces them with `marker`

Markers are 3 to 32 characters: lower-case letters, digits and hyphens, never `jira` or `trello`.

### `adoption`

Optional. Used when existing pairs are taken over from an earlier sync tool. The web UI shows `rule` as the flow's conflict rule.

- `rule` – how fields that differ at adoption time are settled. `trello-leads` (default): the card value wins. `last-change-wins`: the side changed last wins, per pair
- `archived` – pairs whose card is archived. `suspended` (default): stored but not synced. `skip`: left out
- `manualPairs` – pairs you confirm by hand: `{ "cardId", "issueKey" }`, each card and each issue at most once

After adoption, every field of every pair is synced by comparing both sides with the last agreed value. When both sides changed, the later change wins, and Trello wins a tie.

### Test-only keys

`pairTitleFilter`, `pairTitleExclude` and `soak` restrict a flow to test records or drive the soak tool on a test board. Production flows do not set them.

## Credential files

Each flow has two credential files, and the server keeps one shared pair that new flows copy. The web UI writes them; you can also create them by hand.

`jira.env`:

```sh
JIRA_EMAIL=sync-bot@example.com
JIRA_API_TOKEN=your-jira-api-token
```

`trello.env`:

```sh
TRELLO_API_KEY=your-trello-api-key
TRELLO_API_TOKEN=your-trello-api-token
```

The file must be a regular file with mode `600` or `640`. Any other mode is refused. The files are parsed as plain `NAME=value` lines and never evaluated by a shell.

## Creating the API credentials

### Use a dedicated sync account

Create one user for the sync in Jira and one in Trello, for example "Sync Bot", and create the tokens as that user. Every change JT Sync makes then shows up under that name, a person leaving the team does not break the sync, and the account needs access to the synced boards and projects only.

Give the account the least access that works:

- Jira: access to the synced projects only, with permission to browse, create, edit, transition and assign issues, and to add comments
- Trello: a normal member of the synced boards only, not a workspace admin

### Jira Cloud API token

1. Sign in to Jira as the sync account
2. Open <https://id.atlassian.com/manage-profile/security/api-tokens>
3. Click **Create API token**, name it (for example `jt-sync`), choose an expiry date, and create it
4. Copy the token now. Atlassian shows it once
5. In JT Sync, enter the account's e-mail address and the token at `/setup` (step 2)

Use the plain **Create API token** button. A token created with **Create API token with scopes** is addressed through a different API host and does not work here, because the engine sends Jira requests to your site origin only.

Atlassian tokens expire, after one year at most. Rotate the token at `/credentials` before that date: flows that use the shared credentials receive the new token and restart.

### Trello API key and token

1. Sign in to Trello as the sync account
2. Open <https://trello.com/power-ups/admin> and create a Power-Up for your workspace (name it, for example, `JT Sync`; no iframe connector URL is needed)
3. Open the Power-Up, go to **API key**, and generate a key. Copy the **API key**
4. On the same page, follow the **Token** link next to the key, review the access, and click **Allow**. Copy the token
5. In JT Sync, enter the key and the token at `/setup` (step 3)

The token acts as the account that allowed it, with that account's access to boards. Treat both values like passwords.

### Verifying

`/setup` and `/credentials` verify credentials against Jira and Trello before saving and show which account they sign in as. From the command line:

```sh
node dist/sync/jt-sync.mjs whoami --config <path to the flow's config.json>
```
