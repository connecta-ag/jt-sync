# AGENTS.md

## Purpose

Self-hosted, continuous two-way sync between Jira Cloud and Trello (`apps/sync/`), with a zero-database Web UI control plane (`apps/ui/`). Runs on Node.js 24+ using built-in `node:sqlite` and zero backend npm runtime dependencies.

## Progressive disclosure: read only what the task needs

Open only the single document that owns the area you are changing; do not bulk-read `docs/`:

| Code or task area | Read next |
|---|---|
| Sync engine, `WriteGate` invariants, polling & adoption (`apps/sync/`, `packages/content/`) | [docs/architecture.md](docs/architecture.md) |
| Server env vars, data dir, instance settings (`apps/ui/server/instance.ts`, `.env.example`) | [docs/configuration.md](docs/configuration.md) |
| Per-flow `config.json` rules (`apps/sync/config.ts`) | [docs/flow-config.md](docs/flow-config.md) and [docs/config.example.json](docs/config.example.json) |
| Engine CLI subcommands (`apps/sync/cli.ts`) | [docs/cli.md](docs/cli.md) |
| Jira Cloud & Trello API token setup | [docs/credentials.md](docs/credentials.md) |
| Docker Compose, reverse proxies, auth modes, backups, upgrades (`Dockerfile`, `docker-compose*.yml`, `deploy/reverse-proxy/`) | [docs/deployment.md](docs/deployment.md) |
| Bare-metal Linux systemd deployment (`deploy/systemd/`) | [deploy/systemd/README.md](deploy/systemd/README.md) |
| Unito migration & footer markers | [docs/migrating-from-unito.md](docs/migrating-from-unito.md) |
| Web UI tokens, primitives, focus, CSP (`apps/ui/web/`) | [DESIGN.md](DESIGN.md) |
| Security model, auth boundaries, webhook SSRF (`apps/ui/server/auth.ts`, `alerts.ts`, `http.ts`) | [SECURITY.md](SECURITY.md) |
| Architectural decisions | [ADR 001](docs/decisions/adr-001-zero-dependency-sqlite-architecture.md) and [ADR 002](docs/decisions/adr-002-write-gate-capability-model.md) |
| Release roadmap (`v1.0.0` milestones) | [docs/roadmap.md](docs/roadmap.md) |
| Test gates, CI jobs, browser smoke, advisory exploration (`scripts/verify-changed.mjs`, `.github/workflows/`, `apps/ui/smoke/`, `apps/ui/explore/`) | [docs/testing.md](docs/testing.md) |
| Local setup, style, doc rules | [CONTRIBUTING.md](CONTRIBUTING.md) |

## Non-negotiable invariants

- **Zero backend npm runtime dependencies:** `apps/sync/` and `apps/ui/server/` import `node:*` built-ins and repo modules only.
- **One write path (`WriteGate`):** every Jira/Trello mutation goes through `apps/sync/gate.ts` as a named operation with allowlist, fresh target read, and write log. The UI server never gets a provider write path.
- **No deletions:** never add operations that delete issues, cards, comments, or attachments.
- **Strict CSP & design tokens:** `apps/ui/server/http.ts` enforces `style-src 'self'`; no `<style>` tags or JSX `style={...}` attributes. Fix visual issues in shared tokens/primitives (`index.css`, `ui.tsx`, `Select.tsx`).
- **Synthetic data and secret redaction:** never commit tokens, real Jira sites, real IDs, or personal paths (`pnpm verify:hygiene` enforces this).
- **Keep docs true and lean:** follow the doc rules in [CONTRIBUTING.md](CONTRIBUTING.md#documentation-stays-true-and-lean) and pass `pnpm docs:check`.

## Verification

Iterate with `pnpm verify:changed` (checks only what the changed paths affect); run the full gate before merge ([docs/testing.md](docs/testing.md)):

```sh
pnpm test         # verify:hygiene + docs:check + typecheck + scripts:test + systemd:test + sync:test + ui:test
pnpm build        # build dist/sync/jt-sync.mjs, dist/ui/server.mjs, dist/ui/web/
node dist/sync/jt-sync.mjs check-config --config docs/config.example.json
pnpm ui:smoke:only # Playwright smoke of the built UI (routes x sizes x themes, 5 journeys)
pnpm ui:dev       # local demo UI at http://127.0.0.1:5173 (simulated providers, light & dark check)
```
