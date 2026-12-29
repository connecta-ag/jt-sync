---
title: Architecture
summary: Runtime topology (supervisor and systemd modes), WriteGate safety invariants, three-way sync model, and source layout.
---

# Architecture

An engineering overview: how the processes fit together, which invariants protect your data, and how a sync cycle decides what to write. Durable design rationale lives in [ADR 001](decisions/adr-001-zero-dependency-sqlite-architecture.md) and [ADR 002](decisions/adr-002-write-gate-capability-model.md).

## Runtime topology

```text
            browser
               │ HTTPS (reverse proxy)
               ▼
   ┌──────────────────────────┐
   │ UI server                │  dist/ui/server.mjs
   │ web app, JSON API, auth  │  reads state files read-only
   │ supervisor, alerts       │  holds no provider write path
   └───┬─────────┬────────┬───┘
       │ spawn   │ spawn  │ spawn
       ▼         ▼        ▼
   engine     engine    engine       dist/sync/jt-sync.mjs run --config …
   flow a     flow b    flow c       one process and one SQLite file per flow
       │         │        │
       └─────────┴────────┴──────▶  Jira Cloud REST API, Trello REST API
```

**Two bundles, no runtime dependencies.** The build produces two single-file ESM bundles: `dist/sync/jt-sync.mjs` (the engine and its command line) and `dist/ui/server.mjs` (the web server), plus the static web app in `dist/ui/web/`. Both bundles import `node:*` built-ins only. State is SQLite through Node 24's built-in `node:sqlite`. React, Vite and Tailwind are used to build the web app and are not loaded by the server.

**One engine process per flow.** A flow is one Trello board paired with one Jira project. Each flow has its own configuration, credentials, state file and process. A failure in one flow cannot write to, or stall, another.

**The UI server never writes to Jira or Trello.** Everything that writes to a provider, or needs provider clients for more than a read, runs through the engine command line as a child process: the sync loop, adoption, reactivation, backup. The UI server reads the state files read-only for the dashboard and performs read-only provider calls for discovery (lists, statuses, users, fields) and credential checks.

### Supervisor mode (default)

The UI server runs the engines itself:

- Starts every enabled flow at boot, one per second
- Restarts an engine after an unexpected exit, after 5, 15, 30 and then 60 seconds. More than five unexpected exits within ten minutes mark the flow failed, and it stays stopped until an operator starts it
- Stops engines with `SIGTERM`, and `SIGKILL` after 15 seconds
- Runs host actions (start, stop, configuration change, credential rotation, onboarding) one at a time, each as a job with a live log
- Installs a changed configuration transactionally: stop, write, start, wait for a completed cycle. If no cycle completes, the previous configuration is restored and started again
- Copies every flow's state every 24 hours and keeps the newest five

Engines get a minimal environment. The admin password and other server settings are not passed on.

### systemd mode (optional)

For hardened bare-metal hosts, each flow is a systemd unit (`jt-sync-engine@<flow>.service`), and the UI server is socket-activated and unprivileged. It cannot write configuration or credentials itself: host actions go as single-line JSON requests over a Unix socket to a small root helper. The web UI and the API are identical in both modes. See [deploy/systemd/README.md](../deploy/systemd/README.md).

## Write-safety invariants

These hold for every write, in normal sync and in adoption.

**One write path.** Provider clients cannot send a write on their own. Every write is a named operation (`summary`, `transition`, `comment`, `add-label`, …) handed to the `WriteGate`. Callers name an operation, never a method or URL. The transport dispatches a non-`GET` request only when it is called with a capability that the gate alone holds.

**One board, one project.** A configuration is valid only when `allowlist.boardIds` is exactly its board and `allowlist.projectIds` is exactly its project. Before each write, the gate reads the target record fresh and checks the container it reports: an issue that was moved to another project, or a card moved to another board, is refused.

**Approved flows.** `approved-flows.json` is a registry of the flows an operator approved. Each entry binds a flow name to `jiraSite`, `boardId`, `boardShortLink`, `projectId`, `projectKey` and `issueType`, with who approved it and when. When a registry is present, the engine refuses any configuration that does not match its entry exactly. A board id, project id or flow name can appear once. The web UI writes an entry when you add a flow; a configuration edited by hand cannot point an approved flow at another board or project.

**One state file, one flow, one site.** A state file records its flow and Jira site. The engine refuses to open the state of another flow or site, and a lock prevents two engines, or an engine and a maintenance command, from working on one state file at the same time.

**Per-cycle write cap.** A flow dispatches at most 40 writes per cycle. Further writes are deferred to the next cycle, nothing is dropped. Five capped cycles in a row pause the flow. A hard limit of 50 writes in one cycle pauses it immediately. New records are taken in at `intakePerCycle` per cycle, and a configuration is refused when that number times the worst-case writes per new record exceeds 40.

**Per-field loop breaker.** Ten writes to the same field of the same pair within ten minutes pause the flow, with the pair and field in the reason. Two automations that answer each other are stopped after ten rounds, not after ten thousand.

**Pause stops writes.** A paused flow, or a global pause, sends no write. The gate checks the pause for every single write, so a pause takes effect in the middle of a cycle.

**Security-level holds.** An issue with a Jira security level, or whose security metadata cannot be read, is held: never written, never copied to a card.

**No deletions.** No operation deletes an issue, a card, a comment or an attachment. The only two `DELETE` routes the gate can produce remove one label or one member from a card. Archiving a card moves its issue to Done once, and after that no field of the pair is written.

**Read back, then remember.** After a write the engine reads the value back and stores it as the new agreed value only when it matches. A concurrent edit is seen as a change in the next cycle.

**Every write is logged.** The state file keeps a write log: time, cycle, pair, field, provider, outcome and HTTP status. The dashboard and `status` read from it.

## Sync model

**Polling cycles.** Every `pollIntervalMs` the engine reads the board and the project, pairs new records, and runs each field handler over each pair.

**Three-way comparison.** For every field of every pair, the state file stores the last value both sides agreed on (the baseline). Each cycle compares both current values with it:

- both equal: store the value, write nothing
- only one side differs from the baseline: write that value to the other side
- both differ: the side changed last wins, and Trello wins a tie

A custom field can be limited to one direction; then only changes of its source side are written. Labels and members are decided one element at a time, so adding a label on one side never removes a different label on the other.

**Canonical description conversion.** Jira stores descriptions as ADF, Trello as Markdown. Both are parsed into one canonical block model (`packages/content/`) and compared there, so formatting noise is not a change. Each converter reports what it cannot carry: tables, media, panels, expand blocks, mentions, status lozenges, task lists and unknown nodes. When a Trello description holds image lines that correspond in place to Jira media blocks, text edits splice around the existing images on both sides without overwriting them. Any write that would overwrite unsupported structure on the richer side is held with the reason. The description then stays as it is on both sides until a person resolves it; the other fields keep syncing.

**Footers and ownership.** Each description ends with a footer that links the counterpart. The link's fragment carries the ownership marker and the record id (`#jt-sync-v1:…`). The engine treats a footer as its own only when it stands at the end of the description and has the exact shape the engine writes, including a checksum over its attachment lines. The human text above is never part of the footer, and the same text inside a code block is ordinary content.

**Crash-safe creates.** Before creating a counterpart, the engine stores a create intent. The create is sent only for an intent that has never reached the network. After a crash or a lost answer, the engine does not send again: it looks for a record that carries the intent's origin in its footer and adopts it. If it cannot decide, the intent is held for a person (`intent list`, `intent link`, `intent abandon`). The same pattern protects comments: a copy carries the fingerprint of its source, and is sent only while the source still matches.

**Copy, template and clone guards.** Copying a card or cloning an issue also copies the footer. The engine removes an inherited footer only when it can prove it is a copy of a pair it knows, then treats the record as new. Anything else, such as a footer naming an unknown record, several footers, or a marker and a link that disagree, is held untouched with the reason. A record that carries a link to an existing record never becomes a new origin, so a copy cannot produce a duplicate chain.

**Intake boundary.** Only records created after the flow went live become new origins. Records that existed before are paired through adoption, or left alone.

**Adaptive request budget.** Each provider transport sends requests through one pacer with spacing between them; reads for Jira and Trello run concurrently while sharing their provider pacer. Jira requests send `Accept-Language: en` (`X-Force-Accept-Language: true`) so provider status names and errors remain locale-independent. An HTTP 429 blocks the transport until the time in `Retry-After`. For Trello, the transport reads the remaining-token header and slows down before the limit is reached. Only reads are retried automatically on transient failures. A write whose answer was lost is recorded with an unknown outcome and counts toward the loop breaker. Request counts, 429s, server errors and timeouts are stored per day and shown on the dashboard.

**Redaction.** Log lines and error messages pass through a redactor that removes URL queries and authorization values. Provider URLs, response bodies and headers are never included in errors.

## Source layout

- `apps/sync/` – the engine: configuration, write gate, state store, field handlers, adoption, command line
- `apps/ui/server/` – the UI server: HTTP handler, authentication, supervisor, onboarding, credentials, alerts
- `apps/ui/web/` – the web app (React)
- `packages/content/` – the canonical description model and the ADF and Markdown converters
- `scripts/` – repository checks
