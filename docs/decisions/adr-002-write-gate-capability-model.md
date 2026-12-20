---
title: ADR 002 – Single WriteGate capability and read-only UI server boundary
summary: Explains why every Jira/Trello write passes through a single WriteGate capability in apps/sync/ while apps/ui/server/ remains strictly read-only toward providers.
status: sealed
date: 2026-12-01
---

# ADR 002 – Single WriteGate capability and read-only UI server boundary

## Context

Bidirectional sync tools fail catastrophically when a bug, bad configuration, or loop between automations writes to the wrong board/project, creates duplicate chains, or deletes human work. Adding a Web UI control plane increases attack surface if the HTTP server itself can issue arbitrary provider writes.

## Decision

1. **Single write capability (`apps/sync/gate.ts`):** provider clients cannot execute non-`GET` requests directly. Every write is a named operation submitted to `WriteGate`, which holds the sole mutation capability.
2. **Fresh-read verification on every write:** before sending a mutation, `WriteGate` checks the global and per-flow pause state, verifies the single-board/single-project allowlist against `approved-flows.json`, re-reads the target record afresh (rejecting moved records, security-level issues, or stale plans), enforces the per-field loop breaker (10 writes / 10 min) and per-cycle write cap (40 soft / 50 hard), and logs every write outcome.
3. **No provider deletions:** `WriteGate` exposes no delete operations for issues, cards, comments, or attachments (only label/member removal and owned footer updates).
4. **Read-only UI server:** `apps/ui/server/` performs `GET`-only discovery and `whoami` checks against Jira and Trello; all provider mutations (continuous sync, Unito adoption apply, pair reactivation) execute strictly through the engine CLI (`dist/sync/jt-sync.mjs`).

## Consequences

- Write-safety invariants are enforced in one auditable module rather than scattered across handlers or HTTP routes.
- Adoption planning and dry runs are structurally unable to write to Jira or Trello (`readOnlyFetch` refuses non-`GET` requests before the network layer).
- New sync features must declare explicit named gate operations and refusal tests before merging.
