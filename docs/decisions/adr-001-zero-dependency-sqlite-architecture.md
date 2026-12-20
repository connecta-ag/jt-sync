---
title: ADR 001 – Zero-dependency Node 24 bundles and per-flow SQLite state
summary: Why JT Sync runs each flow as an isolated Node 24 process with built-in node:sqlite and polling instead of PostgreSQL, webhooks, and a third-party backend framework.
date: 2026-12-01
---

# ADR 001 – Zero-dependency Node 24 bundles and per-flow SQLite state

## Context

JT Sync holds live Jira Cloud and Trello API tokens with write access to team boards and issue trackers. Self-hosted users need a single container or bare-metal process that is trivial to deploy, audit, and back up, without operating external database services or a large third-party npm dependency tree inside the credential-holding backend.

## Decision

1. **Zero npm runtime dependencies in the backend:** `apps/sync/` and `apps/ui/server/` import only `node:*` built-ins (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`) and repository modules, bundled into two single-file ESM artifacts (`dist/sync/jt-sync.mjs` and `dist/ui/server.mjs`). Frontend build packages (React, Vite, Tailwind, Lucide, TanStack Query) never load in the server process.
2. **One SQLite file and one process per flow:** each flow stores pairs, baselines, create/comment intents, write logs, and request counters in its own `node:sqlite` database, guarded by a sidecar `.lock` file. The UI server opens flow databases with `{ readOnly: true }`.
3. **Polling over webhooks by default:** each flow polls on `pollIntervalMs` (default 30s) so deployments work behind NAT/firewalls without exposing public webhook endpoints.
4. **Supervisor mode by default, systemd mode optional:** the UI server supervises engine child processes and daily backups out of the box (ideal for Docker Compose), while bare-metal Linux operators can switch to socket-activated `systemd` units for OS-level isolation.

## Alternatives considered

- **Shared PostgreSQL + web framework (Fastify/Express) + worker queue:** rejected because an external database, migration runner, and web-framework dependency tree multiply operational overhead and supply-chain surface for a self-hosted tool whose total state per board is a few megabytes.
- **Webhook-driven ingestion (Jira/Trello webhooks):** rejected as the default because it requires public inbound HTTPS ingress, webhook lifecycle/renewal management, and reconciliation polling anyway to recover dropped or out-of-order deliveries.
- **Multi-flow single engine process:** rejected because process-per-flow isolation guarantees that a crash, rate-limit pause, or configuration reload on one board cannot disturb other flows.

## Consequences

- Minimal supply-chain surface in the processes holding API tokens.
- Backups and restores are plain file copies (`state/backups/<flow>-<timestamp>.sqlite`); no external DB server to run.
- Requires Node.js 24+ (for built-in `node:sqlite`).
- At very large flow counts (40+ boards on one Trello token), polling intervals or separate tokens must be tuned to stay within Trello's 100 req / 10s per-token limit.
