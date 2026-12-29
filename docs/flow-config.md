---
title: Flow configuration reference (config.json)
summary: Per-flow config.json structure, allowlist, status/user/label/due/custom-field mappings, footer markers, and adoption rules.
---

# Flow configuration (`config.json`)

One file per flow, written by the web UI when adding a board and edited on the flow's settings page. See the complete, CI-validated example in [config.example.json](config.example.json).

Validate any file offline without contacting Jira or Trello:

```sh
node dist/sync/jt-sync.mjs check-config --config docs/config.example.json
```

## Top level

- `flow` – lowercase letters, digits, and hyphens; in the web UI at most 32 characters starting with a letter or digit (`soak`, `shared`, and `new` are reserved).
- `pollIntervalMs` – pause between sync cycles in milliseconds, at least `1000` (the web UI uses `30000` for new flows).
- `stateFile` – absolute or `~/` path outside the source checkout. One state file serves one flow on one Jira site.
- `dryRun` – `true`: reads and plans writes without sending provider mutations.
- `titleSeparator` – required, one non-blank line between the Jira key and card title (the web UI pre-fills ` ⁃ ` for new flows).
- `intakePerCycle` – optional, default `3`. Caps how many new records get a counterpart per cycle. Refused when `intakePerCycle` times the worst-case writes per new record exceeds `40`. Every mapped custom field (and an `owner` field) adds one write to that worst case, so many custom fields may require a lower value.

## `jira`, `trello`, and `allowlist`

- **`jira`:** `site` (`https://` origin without path, query, or credentials), `projectKey`, `projectId`, `issueType` (`{ "id", "name" }`), and `credentialsFile` (absolute or `~/` path).
- **`trello`:** `boardShortLink` (8 chars after `/b/`), `boardId` (24 chars), `lists` (`[{ "id", "name", "closed" }]`), `listsResolvedAt` (ISO timestamp or `null`), `defaultListId` (must be an open list), and `credentialsFile`.
- **`allowlist`:** `boardIds` must be exactly `[trello.boardId]` and `projectIds` must be exactly `[jira.projectId]`. Any other content is refused. `WriteGate` checks every write against these two IDs.

## `status`

Maps Trello lists to Jira statuses:

- `lists` – one entry per mapped open list: `listId`, `name`, `statusIds` (Jira statuses counting as this list), and `defaultStatusId` (target status when a card enters this list; must be one of `statusIds`). Each list appears at most once.
- `doneStatusId` – status an issue transitions to when its card is archived; must belong to one of the mapped lists.
- `statusNames` – map of status ID to display name.
- `resolvedAt` – ISO timestamp when statuses were read.

## `users` (optional)

Each entry is `{ "trelloMemberId", "jiraAccountId", "displayName", "confirmed" }`. Only entries with `"confirmed": true` are synced, and each Trello member or Jira account may be confirmed once. `propose-users` (and the web UI People section) proposes entries by matching names; you confirm them.

Jira has one assignee while a card can have several members. The Jira assignee is always kept as a member of the card.

## `owner` (optional)

Maps a Trello dropdown custom field (such as a task-owner selector) to Jira assignee and card membership: `{ "trelloFieldId", "options": [{ "optionId", "trelloMemberId" }] }`. Every `trelloMemberId` must reference a confirmed entry in `users`, each `optionId` and `trelloMemberId` may appear at most once, and `trelloFieldId` cannot also be mapped in `customFields`. Unmapped options are noted without writing. Backfills for existing pairs are paced at up to 10 writes per cycle, and assignments on already-finished Jira issues are sent quietly (`notifyUsers=false`) where Jira allows it.

## `labels` (optional)

- `map` – explicit `{ "trello", "jira" }` pairs for labels whose names differ (Jira labels cannot contain whitespace; each name appears at most once per side). Unlisted labels are matched by name.
- `createMissingBoardLabels` – `true` creates a missing board label when a Jira label has no counterpart (default `false`).

## `due` (optional)

Jira stores a calendar date; Trello stores an instant:

- `timeZone` – IANA zone, default `UTC` (new flows from the web UI inherit the instance default).
- `time` – `HH:MM` wall time assigned on Trello cards for a Jira due date, default `17:00`.

## `customFields` (optional)

List of field mappings; each Trello field and each Jira field may be mapped at most once. Run `propose-fields` to print names, IDs, and Jira schemas from both sides.

- `trelloFieldId` – 24-character Trello custom field ID.
- `jiraFieldId` – Jira field ID (e.g. `customfield_10050` or `priority`).
- `trelloType` – one of `text`, `number`, `date`, `checkbox`, or `list`.
- `jiraSchema` – Jira field schema (`type`, plus `custom`, `system`, or `items` where present).
- `direction` – `both`, `trelloToJira`, or `jiraToTrello`.
- `jiraClearable` – optional; set `false` when the Jira field cannot be emptied (clearing the card leaves Jira unchanged instead of failing).
- `optionMap` – for `list`: maps Trello option ID to Jira option ID or exact option value (values unique; unlisted options have no counterpart).
- `valueMap` – required for `checkbox`: `{ "true": ..., "false": ... }` as Jira option IDs/values or booleans for a Jira boolean field.

Supported type pairings: `text` <-> single-line text, `number` <-> number, `date` <-> date or date-time, `checkbox` <-> select, checkbox group, or boolean, and `list` <-> single-select or `priority`. Multi-line rich-text fields are refused.

When a custom field mapping is added to an existing flow (pairs without a stored baseline for that field), the first alignment follows the mapping's source side for one-way mappings or `adoption.rule` (default `trello-leads`) for `both`, never clears a populated side from an empty source, is paced at up to 10 writes per cycle, and sends Jira edits quietly (`notifyUsers=false`) where Jira allows it.

## `footerFields` (optional)

Trello custom fields rendered as read-only `Label: value` lines in the Jira issue footer: `[{ "trelloFieldId", "label?" }]` (`label` is optional and single-line). A field cannot appear in both `footerFields` and `customFields`.

## `footer` (optional)

- `marker` – ownership marker written into footer links (default `jt-sync-v1`; 3 to 32 chars `[a-z0-9-]`, never `jira` or `trello`).
- `acceptedMarkers` – up to 8 older markers recognized as owned and rewritten to `marker` on the next footer write.

## `adoption` (optional)

Controls initial takeover of existing pairs from an earlier sync tool (shown as the flow's conflict rule in the web UI):

- `rule` – settles fields that differ at adoption time and during first alignment of a newly added two-way custom field mapping: `trello-leads` (default, card wins) or `last-change-wins` (per pair). After a baseline is stored, ongoing sync always uses three-way comparison (latest change wins, Trello wins ties).
- `archived` – pairs whose card is archived: `suspended` (default, stored without syncing) or `skip` (ignored).
- `manualPairs` – operator-confirmed `[{ "cardId", "issueKey" }]` pairs (each card and issue at most once).

## Test-only keys

`pairTitleFilter`, `pairTitleExclude`, and `soak` restrict a flow to test records or drive soak runs on a test board. Leave unset in production.
