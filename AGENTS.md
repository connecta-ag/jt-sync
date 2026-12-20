# AGENTS.md

## Purpose

Self-hosted, continuous two-way sync between Jira Cloud and Trello (`apps/sync/`), with a zero-database Web UI control plane (`apps/ui/`). Runs on Node.js 24+ using built-in `node:sqlite` and zero backend npm runtime dependencies.

## Progressive disclosure: read only what the task needs

Open only the single document that owns the area you are changing; do not bulk-read `docs/`:

| Code or task area | Read next |
|---|---|
| Full generated documentation map | [docs/INDEX.md](docs/INDEX.md) |
| Sync engine, `WriteGate` safety invariants, polling & adoption (`apps/sync/`, `packages/content/`) | [docs/architecture.md](docs/architecture.md) |
| Environment variables, `config.json`, data dir (`apps/sync/config.ts`, `apps/ui/server/instance.ts`, `.env.example`) | [docs/configuration.md](docs/configuration.md) and [docs/config.example.json](docs/config.example.json) |
| Jira Cloud & Trello API token setup | [docs/credentials.md](docs/credentials.md) |
| Docker Compose, reverse proxies, auth modes, backups, upgrades (`Dockerfile`, `docker-compose*.yml`, `deploy/reverse-proxy/`) | [docs/deployment.md](docs/deployment.md) |
| Bare-metal Linux systemd deployment (`deploy/systemd/`) | [deploy/systemd/README.md](deploy/systemd/README.md) |
| Unito migration & footer markers | [docs/migrating-from-unito.md](docs/migrating-from-unito.md) |
| Web UI tokens, primitives, focus, CSP (`apps/ui/web/`) | [DESIGN.md](DESIGN.md) |
| Security model, auth boundaries, webhook SSRF rules (`apps/ui/server/auth.ts`, `alerts.ts`, `http.ts`) | [SECURITY.md](SECURITY.md) |
| Architectural decisions (immutable records) | [docs/decisions/INDEX.md](docs/decisions/INDEX.md) |
| Local setup, style, PR checklist | [CONTRIBUTING.md](CONTRIBUTING.md) |

## Non-negotiable invariants

- **Zero backend npm runtime dependencies:** `apps/sync/` and `apps/ui/server/` import `node:*` built-ins and repo modules only.
- **One write path (`WriteGate`):** every Jira/Trello mutation goes through `apps/sync/gate.ts` as a named operation with allowlist + fresh target read + write log. The UI server never gets a provider write path.
- **No deletions:** never add operations that delete issues, cards, comments, or attachments.
- **Strict CSP & design tokens:** `apps/ui/server/http.ts` enforces `style-src 'self'`; no `<style>` tags or JSX `style={...}` attributes. Fix visual issues in shared tokens/primitives (`index.css`, `ui.tsx`, `Select.tsx`).
- **Synthetic data and secret redaction:** never commit tokens, real Jira sites, real IDs, or personal paths (`pnpm verify:hygiene` enforces this).
- **One home per fact:** update the single owning doc in the same PR when changing env vars, CLI commands, config keys, or behavior; record release history in [CHANGELOG.md](CHANGELOG.md) and durable design choices in new `docs/decisions/adr-NNN-*.md` files (never edit sealed ADRs).

## Verification

```sh
pnpm test         # verify:hygiene + docs:check + typecheck + sync:test + ui:test
pnpm docs:build   # regenerate docs/INDEX.md and docs/decisions/INDEX.md
pnpm build        # build dist/sync/jt-sync.mjs, dist/ui/server.mjs, dist/ui/web/
node dist/sync/jt-sync.mjs check-config --config docs/config.example.json
pnpm ui:dev       # local demo UI at http://127.0.0.1:5173 (simulated providers, light & dark check)
```
