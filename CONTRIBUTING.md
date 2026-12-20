# Contributing

Thank you for helping with JT Sync. This page covers the local setup, the rules the code follows, and what a pull request needs.

Security issues: do not open a public issue. See [SECURITY.md](SECURITY.md).

## Prerequisites

- Node.js 24 or newer (`.node-version` pins the major version)
- pnpm 12. The exact version is in the `packageManager` field of `package.json`; `corepack enable` selects it for you
- Git

No database, no Docker and no Jira or Trello account are needed to develop and run the tests.

## Local setup

```sh
pnpm install
pnpm ui:dev
```

`pnpm ui:dev` starts the UI server on `127.0.0.1:8787` together with a Vite dev server with hot reload, and prints the address to open (`http://127.0.0.1:5173` by default). It serves demo data seeded into `.local/ui-demo/` and talks to simulated Jira and Trello providers: no live provider call, no real credentials.

Other commands:

- `pnpm test` – everything CI runs except the build: hygiene check, docs check, type check, engine tests, UI tests
- `pnpm verify:hygiene` – repository secret/path hygiene check
- `pnpm docs:build` / `pnpm docs:check` – regenerate `docs/INDEX.md` and validate links, size budgets, env-var parity, and sealed ADRs
- `pnpm typecheck` – TypeScript, no output files
- `pnpm sync:test` – engine tests (`apps/sync/test/`)
- `pnpm ui:test` – builds the UI, then runs the UI server tests (`apps/ui/test/`)
- `pnpm build` – the two bundles and the web app into `dist/`
- `pnpm start` – runs the built server (`node dist/ui/server.mjs`)
- `pnpm sync <command> --config FILE` – the engine command line from source

Tests use Node's built-in test runner. They run against in-memory fakes and temporary directories.

## Where things are

- `apps/sync/` – the engine and its command line
- `apps/ui/server/` – the UI server
- `apps/ui/web/` – the web app
- `packages/content/` – description model and converters
- `docs/` – user documentation
- `DESIGN.md` – the design system of the web UI

[docs/architecture.md](docs/architecture.md) explains how the parts work together.

## Engineering guidelines

### Native first

Before adding code, check whether the platform already does it: Node built-ins, the web platform, Tailwind utilities, an existing module in this repository. Add custom code only when that is verified to be insufficient, and say in the pull request why. Prefer deleting code to adding it.

### No runtime npm dependencies in the backend

The engine and the UI server import `node:*` built-ins and their own modules only. This keeps the supply chain of the process that holds your API tokens as small as it can be. A pull request that adds a runtime dependency to `apps/sync/` or `apps/ui/server/` will not be merged. Build-time and web app dependencies are pinned to exact versions; adding one needs a reason in the pull request.

### Write safety is not negotiable

- Every write to Jira or Trello goes through the `WriteGate` (`apps/sync/gate.ts`) as a named operation. Do not add a second write path, and do not call a provider client's transport directly
- The UI server gets no provider write path. Work that writes runs through the engine command line
- A new write operation needs: the allowlist check, a fresh read of the target, a write log entry, and tests for refusal (wrong container, paused flow, dry run)
- Never add an operation that deletes an issue, card, comment or attachment
- When the engine cannot prove something, it holds the record with a reason. It does not guess
- Adoption planning and dry runs stay read-only

A change to the gate, the configuration validation, the footer parser, pairing or adoption needs tests for the ways it can fail: empty input, provider errors, a crash between two steps, a concurrent edit.

### Secrets and hygiene

- Credential values never appear in logs, errors, API responses, command-line arguments or test output
- Tests and documentation use synthetic data only: `https://example.atlassian.net`, made-up ids, invented names. No real site, board, project, account or person
- `pnpm verify:hygiene` fails on API tokens, private keys, personal home directory paths and real Jira site URLs. Do not weaken its patterns to make a change pass

### Documentation stays true and lean

- **Current state only in living docs:** replace obsolete rules and rows in place; record release history in [CHANGELOG.md](CHANGELOG.md) and durable design choices in new `docs/decisions/adr-NNN-*.md` files (never edit sealed ADRs).
- **One home per fact:** prefer tables and one-fact bullets over prose, and link to the owning document instead of repeating rules.
- **Keep docs in sync with code:** when changing an environment variable, CLI command, config field, default, or API path, update the owning doc in the same PR, run `pnpm docs:build && pnpm docs:check`, and keep `docs/config.example.json` valid:

```sh
pnpm docs:build && pnpm docs:check
pnpm build
node dist/sync/jt-sync.mjs check-config --config docs/config.example.json
```

### Style

- TypeScript in strict mode, ES modules, `.ts` import specifiers
- Small modules with a comment at the top that says what the module is for
- Error messages are fixed texts without secret or record content
- Web UI changes follow `DESIGN.md` and are checked in light and dark mode

## Pull request checklist

- [ ] One topic per pull request, with a description of what changes and why
- [ ] `pnpm test` passes (`verify:hygiene`, `docs:check`, `typecheck`, `sync:test`, `ui:test`)
- [ ] `pnpm build` passes and `check-config` accepts `docs/config.example.json`
- [ ] New behavior has tests, including its failure cases
- [ ] No new runtime dependency in the backend
- [ ] No second write path, no deletion, no weakened guard
- [ ] No secrets, real ids or personal data in code, tests, fixtures or documentation
- [ ] Documentation updated for every changed variable, command, field, default or API path
- [ ] UI changes: screenshots in light and dark mode

## License

By contributing, you agree that your contribution is licensed under the [Apache License 2.0](LICENSE).
