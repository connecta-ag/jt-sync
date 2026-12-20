# Contributing

Thank you for helping with JT Sync. This page covers local setup, engineering rules, and documentation conventions.

Security issues: do not open a public issue. See [SECURITY.md](SECURITY.md).

## Prerequisites

- Node.js 24 or newer (`.node-version` pins the major version)
- pnpm 12 (exact version in `packageManager` of `package.json`; `corepack enable` selects it)
- Git

No database, no Docker, and no Jira or Trello account are needed to develop and run the tests.

## Local setup

```sh
pnpm install
pnpm ui:dev
```

`pnpm ui:dev` starts the UI server on `127.0.0.1:8787` together with a Vite dev server with hot reload (`http://127.0.0.1:5173`) and a local alert webhook receiver (`http://127.0.0.1:8788/hook`). It serves synthetic demo data seeded into `.local/ui-demo/` against simulated Jira and Trello providers (no live provider calls or real credentials).

Optional dev-only port overrides for `pnpm ui:dev`:
- `PORT` / `HOST` – Vite dev server address (defaults `5173` / `127.0.0.1`)
- `JT_SYNC_UI_API_PORT` – local API server port (default `8787`)
- `JT_SYNC_UI_HOOK_PORT` – local alert webhook receiver port (default `8788`)

Other commands:

- `pnpm verify:changed` – fast author gate: runs only the checks your changed paths affect (see [docs/testing.md](docs/testing.md))
- `pnpm test` – the merge gate except the build: hygiene check, docs check, type check, script tests, systemd smoke tests, engine tests, UI tests
- `pnpm verify:hygiene` – repository secret/path hygiene check
- `pnpm docs:check` – validate frontmatter, internal links & anchors, orphan docs, `AGENTS.md` budget, and env-var parity
- `pnpm typecheck` – TypeScript, no output files
- `pnpm sync:test` – engine tests (`apps/sync/test/`), including the seeded property laws
- `pnpm systemd:test` – smoke tests of `deploy/systemd/` in a fake root (no root or systemd needed)
- `pnpm ui:test` – builds the UI, then runs the UI server and web model tests (`apps/ui/test/`)
- `pnpm ui:test:only` – runs the UI server tests against the existing `dist/ui/` build, without rebuilding
- `pnpm ui:smoke` – builds the UI, then runs the Playwright browser smoke suite (`apps/ui/smoke/`); `pnpm ui:smoke:only` skips the build. Needs Chromium once: `pnpm exec playwright install chromium`
- `pnpm build` – builds both bundles and the web app into `dist/`
- `pnpm start` – runs the built server (`node dist/ui/server.mjs`)
- `pnpm sync <command> --config FILE` – runs the engine CLI from source

Tests use Node's built-in test runner against in-memory fakes and temporary directories. [docs/testing.md](docs/testing.md) defines the author gate, the merge gate, and the CI jobs.

## Where things are

- `apps/sync/` – sync engine and CLI
- `apps/ui/server/` – UI server, supervisor, auth, discovery, alerts
- `apps/ui/web/` – React web app
- `packages/content/` – canonical description model and ADF/Markdown converters
- `docs/` – user and engineering documentation (plus ADRs in `docs/decisions/`)
- `DESIGN.md` – Web UI design system

[docs/architecture.md](docs/architecture.md) explains how the parts work together.

## Engineering guidelines

### Native first

Before adding code, check whether the platform already does it: Node built-ins, the web platform, Tailwind utilities, or an existing module in this repository. Add custom code only when verified insufficient, and state why in the pull request. Prefer deleting code to adding it.

### No runtime npm dependencies in the backend

The engine and the UI server import `node:*` built-ins and their own modules only. A pull request that adds a runtime dependency to `apps/sync/` or `apps/ui/server/` will not be merged. Build-time and web app dependencies are pinned to exact versions; adding one needs a reason in the pull request.

### Write safety is not negotiable

- Every write to Jira or Trello goes through `WriteGate` (`apps/sync/gate.ts`) as a named operation. Never add a second write path or call a provider transport directly.
- The UI server gets no provider write path. Mutating work runs through the engine CLI.
- A new write operation needs: allowlist check, fresh read of the target, write log entry, and refusal tests (wrong container, paused flow, dry run).
- Never add an operation that deletes an issue, card, comment, or attachment.
- When the engine cannot prove something, it holds the record with a reason instead of guessing.
- Adoption planning and dry runs stay read-only (`GET` only).

Changes to the gate, configuration validation, footer parser, pairing, or adoption need failure-case tests (empty input, provider errors, crash between steps, concurrent edit).

### Secrets and hygiene

- Credential values never appear in logs, errors, API responses, CLI arguments, or test output.
- Tests and docs use synthetic data only (`https://example.atlassian.net`, made-up IDs, invented names).
- `pnpm verify:hygiene` fails on API tokens, private keys, personal home paths, and real Jira site URLs. Never weaken its patterns.

### Documentation stays true and lean

- **Current state only in living docs:** update existing rules and rows in place; put user-facing release notes in [CHANGELOG.md](CHANGELOG.md) and durable design decisions in `docs/decisions/adr-NNN-slug.md` (supersede old ADRs with a new ADR rather than rewriting history).
- **One home per fact:** prefer short bullets and tables over prose walls, split docs by reading task rather than cramming unrelated topics together, and link instead of repeating.
- **Minimal YAML frontmatter:** every doc under `docs/` starts with `title` and `summary` (<= 200 chars), and must be linked from `AGENTS.md` or `README.md`.
- **Keep docs in sync with code:** when changing an env var, CLI command, config field, default, or API path, update the owning doc in the same PR and verify:

```sh
pnpm docs:check
pnpm build
node dist/sync/jt-sync.mjs check-config --config docs/config.example.json
```

### Style

- TypeScript in strict mode, ES modules, `.ts` import specifiers.
- Small modules with a top comment stating what the module is for.
- Error messages are fixed texts without secret or record content.
- Web UI changes follow [DESIGN.md](DESIGN.md) and are verified in light and dark mode.

## Pull requests

Keep pull requests focused on one topic and complete the checklist in [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md).

## License

By contributing, you agree that your contribution is licensed under the [Apache License 2.0](LICENSE).
