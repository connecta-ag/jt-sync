---
title: ADR 002 – Single WriteGate capability and read-only UI server boundary
summary: Why every Jira/Trello write passes through a single WriteGate capability in apps/sync/ while apps/ui/server/ remains strictly read-only toward providers.
date: 2026-12-01
---

# ADR 002 – Single WriteGate capability and read-only UI server boundary

## Context

Bidirectional sync tools fail catastrophically when a bug, misconfiguration, or automation loop writes to the wrong board/project, creates duplicate chains, or deletes human work. Adding a Web UI control plane increases attack surface if the HTTP server itself can issue arbitrary provider mutations.

## Decision

1. **Single write capability (`apps/sync/gate.ts`):** provider clients cannot execute non-`GET` requests directly. Every mutation is a named operation handed to `WriteGate`, which holds the sole transport write capability.
2. **Fresh-read verification on every write:** before sending a mutation, `WriteGate` checks global and per-flow pause state, verifies the single-board/single-project allowlist against `approved-flows.json`, re-reads the target record afresh (rejecting moved records, security-level issues, or stale plans), enforces the per-field loop breaker (10 writes / 10 min) and per-cycle write cap (40 soft / 50 hard), and records every write outcome.
3. **No provider deletions:** `WriteGate` exposes no delete operations for issues, cards, comments, or attachments (only label/member removal and owned footer updates).
4. **Read-only UI server:** `apps/ui/server/` performs `GET`-only discovery and `whoami` checks against Jira and Trello; all provider mutations (continuous sync, Unito adoption apply, pair reactivation) execute strictly through the engine CLI (`dist/sync/jt-sync.mjs`).

## Alternatives considered

- **Per-handler allowlist checks inside Jira/Trello client methods:** rejected because every new field handler or onboarding path could accidentally bypass pause, loop-breaker, or fresh-read checks.
- **Direct provider writes from the UI HTTP server (e.g., during adoption or reactivation):** rejected because separating the HTTP surface from provider write credentials reduces blast radius and ensures adoption/reactivation obey the exact same write cap, lock, and audit log as continuous sync.
- **Optimistic writes without fresh target re-read:** rejected because a card moved off-board or an issue given a Jira security level between discovery and write would otherwise be mutated out of scope.

## Consequences

- Write-safety invariants live in one auditable module rather than scattered across handlers or HTTP routes.
- Adoption planning and dry runs are structurally unable to write to Jira or Trello (`readOnlyFetch` rejects non-`GET` requests before the network layer).
- Every new write operation requires an explicit named gate operation and refusal tests before merging.
