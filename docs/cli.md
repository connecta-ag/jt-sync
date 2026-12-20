---
title: Engine CLI reference
summary: Command-line subcommands for inspecting state, validating flow configs, pausing writes, taking backups, adopting pairs, and resolving uncertain intents.
---

# Engine CLI

The web UI covers routine operation. The engine bundle (`dist/sync/jt-sync.mjs`, or `pnpm sync` from source) exposes command-line subcommands for offline inspection, backups, and manual recovery:

```sh
node dist/sync/jt-sync.mjs <command> --config <path/to/config.json>
```

Run `node dist/sync/jt-sync.mjs --help` for every flag.

| Command | Purpose |
|---|---|
| `version` | Print build commit and timestamp (the only command that takes no `--config`) |
| `check-config` | Validate a flow `config.json` and print flow, IDs, and paths as JSON; opens no state file and sends no network request |
| `whoami` | Verify Jira and Trello credentials and print the resolved accounts |
| `status [--json]` | Show pairs, holds, recent writes, and daily request counters from the state file |
| `pause [--flow NAME] [--reason TEXT]` | Stop provider writes immediately (global by default, or per flow) |
| `resume [--flow NAME]` | Lift global or per-flow write pause |
| `once [--dry-run]` | Run a single sync cycle and exit |
| `run [--dry-run]` | Run the continuous polling loop |
| `backup [--dir DIR]` | Take a consistent, integrity-checked SQLite backup while the engine runs |
| `propose-users` | Read-only proposal matching Trello board members to Jira assignable users by name |
| `propose-fields` | Read-only listing of Trello custom fields and Jira project fields/schemas |
| `adopt-plan --out DIR` | Read-only adoption plan classifying existing footer links (`GET` requests only) |
| `adopt-apply --plan FILE [--dry-run]` | Preview or apply a reviewed adoption plan |
| `reactivate --pair ID` | Stop holds/suspension on a pair and store both current sides as the new baseline without writing |
| `intent list` | List unresolved create intents that require manual confirmation |
| `intent link <intent> <id>` | Link an unresolved create intent to its confirmed counterpart without writing |
| `intent abandon <intent> --confirm-no-counterpart` | Clear an unresolved intent when no counterpart exists |
