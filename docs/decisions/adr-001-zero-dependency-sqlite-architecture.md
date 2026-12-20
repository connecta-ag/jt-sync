---
title: ADR 001 – Zero-dependency Node 24 bundles and per-flow SQLite state
summary: Explains why JT Sync runs each flow as an isolated Node 24 process with built-in node:sqlite and zero backend npm runtime dependencies.
status: sealed
date: 2026-12-01
---

# ADR 001 – Zero-dependency Node 24 bundles and per-flow SQLite state

## Context

JT Sync holds live Jira Cloud and Trello API tokens with write access to team boards and issue trackers. Self-hosted users want a single container or bare-metal process that is trivial to deploy, back up, and audit, without operating PostgreSQL, Redis, or a large third-party Node dependency tree inside the credential-holding backend.

## Decision

1. **Zero npm runtime dependencies in the backend:** `apps/sync/` and `apps/ui/server/` import only `node:*` built-ins (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`, etc.) and repository modules, bundled into two single-file ESM artifacts (`dist/sync/jt-sync.mjs` and `dist/ui/server.mjs`). Frontend build packages (React, Vite, Tailwind, Lucide, TanStack Query) never load in the server process.
2. **One SQLite file and one process per flow:** each flow stores pairs, baselines, create/comment intents, write logs, and request counters in its own `node:sqlite` database, locked by a sidecar `.lock` file. The UI server opens flow databases with `{ readOnly: true }`.
3. **Polling over webhooks by default:** each flow polls on `pollIntervalMs` (default 30s) so deployments work behind NAT/firewalls without exposing public webhook endpoints.
4. **Supervisor mode by default, systemd mode optional:** the UI server supervises engine child processes and daily backups out of the box (ideal for Docker Compose), while bare-metal Linux operators can switch to socket-activated `systemd` units for OS-level isolation between the UI and privileged config/credential writes.

## Consequences

- Minimal supply-chain surface in the processes that hold API tokens.
- Backups and restores are plain file copies (`state/backups/<flow>-<timestamp>.sqlite`); no external database server to maintain.
- A bug or rate-limit stall in one flow cannot corrupt or block another flow.
- Requires Node.js 24+ (for `node:sqlite`).
