---
title: Testing and verification gates
summary: Which checks to run while authoring (pnpm verify:changed), before merging (full gate), and how CI skips code jobs on docs-only changes.
---

# Testing and verification gates

Two local gates, one rule: the fast author gate is for iteration, the full merge gate decides.

## Author gate: `pnpm verify:changed`

`scripts/verify-changed.mjs` reads the working-tree changes against `HEAD` (`git status`, untracked files included) or against an explicit ref with `pnpm verify:changed --base <ref>`. It runs only the checks those paths can affect, stops at the first failure, and prints a receipt: revision and dirty state, changed file count, selected and skipped checks.

| Changed paths | Checks |
|---|---|
| Docs only: `**/*.md`, `docs/**` (except `docs/config.example.json`), `LICENSE`, `.github/ISSUE_TEMPLATE/**`, `.github/PULL_REQUEST_TEMPLATE.md` | `verify:hygiene`, `docs:check` |
| `apps/sync/**`, `packages/content/**`, `docs/config.example.json` | docs checks + `typecheck`, `sync:build`, `sync:test`, `check-config` |
| `apps/ui/**`, `assets/**` | docs checks + `typecheck`, `ui:build`, `ui:test:only` |
| Anything else (`package.json`, lockfile, `tsconfig.json`, `scripts/**`, Docker, `.github/**`, unknown paths) | full gate |

- Engine and UI changes together run the union, builds before their consumers.
- A clean tree (no changed paths) runs nothing. Pass `--base main` to check a committed branch.
- Renames and copies count both the old and the new path; deletions count the deleted path.
- The UI server and UI tests import some engine modules (`config.ts`, `store.ts`, `gate.ts`). An engine-only run skips UI tests, so a subset run always ends with "Full gate required before merge".

## Merge gate

Run before every merge and release:

```sh
pnpm test && pnpm build && node dist/sync/jt-sync.mjs check-config --config docs/config.example.json
```

`pnpm test` runs `verify:hygiene`, `docs:check`, `typecheck`, `scripts:test`, `sync:test`, and `ui:test` (which builds the UI first).

## CI

`.github/workflows/ci.yml` runs on pushes to `main`, pull requests, and manual dispatch. A newer pull-request run cancels an older one for the same ref; pushes to `main` are never cancelled mid-run so a docs push cannot cancel verification of an earlier code push.

| Job | Runs | Steps |
|---|---|---|
| `docs-and-hygiene` | always | hygiene check, docs check, script tests, change detection (no `pnpm install`) |
| `verify` | code changed | `typecheck`, `build` once, `sync:test`, `ui:test:only`, `check-config` |
| `docker` | code changed | `docker build --pull` |

"Code changed" is false only when every path in the diff is docs-only by the table above (`docs/config.example.json` counts as code). Manual dispatch, a missing or all-zero base SHA, an empty diff, or any detection error runs `verify` and `docker`. GitHub counts skipped jobs as passing, so `Verify` and `Docker image` can stay required checks as long as `Docs and hygiene` is also required in branch protection (otherwise a failing `Docs and hygiene` job skips both downstream jobs).

`.github/workflows/release.yml` runs `pnpm test`, `pnpm build`, and `check-config` before publishing the image.
