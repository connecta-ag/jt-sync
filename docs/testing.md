---
title: Testing and verification gates
summary: Which checks to run while authoring (pnpm verify:changed) and before merging, Web UI unit and smoke tests, advisory Bombadil exploration, visual review, and CI job skipping.
---

# Testing and verification gates

Two local gates, one rule: the fast author gate is for iteration, the full merge gate decides.

## Author gate: `pnpm verify:changed`

`scripts/verify-changed.mjs` reads the working-tree changes against `HEAD` (`git status`, untracked files included) or against an explicit ref with `pnpm verify:changed --base <ref>`. It runs only the checks those paths can affect, stops at the first failure, and prints a receipt: revision and dirty state, changed file count, selected and skipped checks.

| Changed paths | Checks |
|---|---|
| Docs only: `**/*.md`, `docs/**` (except `docs/config.example.json`), `LICENSE`, `.github/ISSUE_TEMPLATE/**`, `.github/PULL_REQUEST_TEMPLATE.md` | `verify:hygiene`, `docs:check` |
| `apps/sync/**`, `packages/content/**`, `docs/config.example.json` | docs checks + `typecheck`, `sync:build`, `sync:test`, `check-config` |
| `apps/ui/**`, `assets/**` | docs checks + `typecheck`, `ui:build`, `ui:test:only`, `ui:smoke:only` (`apps/ui/server/jobs.ts` adds `systemd:test`) |
| `deploy/systemd/**` (except Markdown) | docs checks + `systemd:test` |
| Anything else (`package.json`, lockfile, `tsconfig.json`, `scripts/**`, Docker, other `deploy/**`, `.github/**`, unknown paths) | full gate |

- Engine and UI changes together run the union, builds before their consumers.
- A clean tree (no changed paths) runs nothing. Pass `--base main` to check a committed branch.
- Renames and copies count both the old and the new path; deletions count the deleted path.
- The UI server and UI tests import some engine modules (`config.ts`, `store.ts`, `gate.ts`). An engine-only run skips UI tests, so a subset run always ends with "Full gate required before merge".

## Merge gate

Run before every merge to `main`:

```sh
pnpm test && pnpm build && node dist/sync/jt-sync.mjs check-config --config docs/config.example.json && pnpm ui:smoke:only
```

`pnpm test` runs `verify:hygiene`, `docs:check`, `typecheck`, `scripts:test`, `systemd:test`, `sync:test`, and `ui:test` (which builds the UI first). It stays browser-free; `ui:smoke:only` adds the browser smoke suite against the build.

## Property laws

`apps/sync/test/properties.test.ts` runs inside `sync:test`: seeded [fast-check](https://fast-check.dev/) laws for footers and foreign sites, ADF and Markdown canonicalization, three-way decisions, and the write gate's allowlist, dry run, pause, stale-plan and breaker refusals.

- Every property uses the file's fixed `seed` (never a random one) and a bounded `numRuns`; the file stays under 2 seconds.
- A failure prints the seed, the replay `path` and the shrunk counterexample. Fix the cause, then add the counterexample as a named unit test next to the property (a `... regression:` test), so the case stays covered when the generators change.
- A new property must fail when the invariant it guards is broken: break the code once locally, watch the law fail, then revert.

## Systemd smoke tests

`pnpm systemd:test` (`deploy/systemd/systemd.test.mjs`) needs neither root nor systemd and runs on Linux and macOS (bash 3.2 or newer):

- `bash -n` and `set -euo pipefail` for every `deploy/systemd/*.sh`.
- The unit files: exactly the ones `host-lib.sh` manages, the install marker, hardening directives, and `ExecStart`, state, configuration and socket paths that match `host-lib.sh` and the UI.
- `host-lib.sh` and `host-ui-action.sh` copied into a temporary fake root with fake `id` and `systemctl` on `PATH`: the startup wait for a completed cycle, flow name rules, and refusals of invalid flows, `../` traversal, unknown actions and fields, and non-root callers before any host change.

## Web UI tests

- **Pure model unit tests:** `apps/ui/test/web-models.test.ts` covers the pure modules of `apps/ui/web/src/` (`settings-model.ts`, `onboarding-model.ts`, `router.ts`, `format.ts`) without a browser or DOM. They run in `ui:test:only` in well under a second.
- **Browser smoke suite:** `pnpm ui:smoke` builds the UI, then `pnpm ui:smoke:only` runs `apps/ui/smoke/ui.smoke.test.ts` in headless Chromium (Playwright, `node:test`) in about 10 seconds. Install the browser once with `pnpm exec playwright install chromium`.
  - `apps/ui/smoke/harness.ts` serves the built `dist/ui/web/` through the real `createHandler` and its strict CSP on `127.0.0.1:0`, with a fresh seeded temp dir, the simulated providers and action helper of `apps/ui/test/` (no delays), and a loopback webhook receiver. It is test-only: `bundle.test.ts` keeps it out of `dist/ui/server.mjs`.
  - Suite A visits `/`, `/flows/demo`, `/flows/demo/settings`, `/flows/new`, `/credentials`, `/alerts`, and `/setup` at 1440×900 and 390×844 in light and dark mode. Each visit fails on a CSP header whose `style-src` or `script-src` is anything but `'self'`, a `console.error`, a page error, a CSP violation, an HTTP 4xx/5xx response, a `style` attribute, horizontal overflow, or a missing `main` heading.
  - Suite B walks five journeys by role, label, and text, without fixed sleeps: pause and resume a flow across a reload, apply a settings change through `update-config`, onboard the unsynced ACME board through dry run and activation, and check credentials (fingerprints, no secret in DOM or API responses) and alerts (a loopback webhook saved masked, a test alert delivered), and revisit settings after a configuration change made while away (no stale draft).
  - A new check must fail on an injected fault (an inline `<style>`, an overflowing element, a broken route) before you rely on it; revert the fault afterwards.

## Advisory exploration (Bombadil)

`pnpm explore` (60 s at 1440×900) and `pnpm explore:mobile` (60 s at 390×844) build the UI and run [Bombadil](https://github.com/antithesishq/bombadil) (`@antithesishq/bombadil`, exact-pinned devDependency) against one promise: editing a flow's settings or switching flows while a discovery read or a `start`, `stop` or `update-config` job of another flow is in flight never overwrites the current edits, shows Flow A's state on Flow B, or leaves a dialog or control stuck. Local and advisory only: never in `pnpm test`, `verify:changed` or CI.

| Change | Run |
|---|---|
| Meaningful async or interaction change in `apps/ui/web/` | `pnpm explore` |
| Responsive layout or shared primitive (`ui.tsx`, `Select.tsx`, `index.css`) | also `pnpm explore:mobile` |
| Backend, docs or CSS-only | none |

- **Fixture:** `apps/ui/test/explore-fixture.ts` serves the built app through the real `createHandler` and its CSP on `127.0.0.1:0` against a fresh seeded temp dir with distinct per-flow settings, the simulated providers and the simulated action helper. Its test-only `/__explore/*` routes hold one Flow A response until the spec releases it (or 10 s pass) and serve facts read from the seeded files. Outbound fetch reaches loopback only. `scripts/explore.mjs` takes no target URL and checks the fixture's health and run nonce before starting Bombadil.
- **Spec:** `apps/ui/explore/spec.ts` guides one discovery race and one action race (`probes.ts`: hold Flow A, open Flow B through the app's links, type a generated edit, release, compare every settings section with the facts), then explores freely (clicks, typing, Back/Forward, reload, Escape, scrolling) with repeated checks and further races. Properties: Bombadil's defaults (uncaught exceptions, unhandled rejections, console errors, HTTP errors), heading matches the route, job panels belong to the flow, typed edits survive, one dialog at a time, in-flight work settles within 20 s, no horizontal overflow.
- **Outcomes** (`.local/explore/<run-id>/summary.json`, exit code): `pass` (0) when the trace is readable, nothing failed and every required observation occurred: both overlaps seen by the fixture, each held response released after Flow B was opened, Flow B's heading, ID and settings matched the facts after each race, at least 10 free actions and one repeated check. `incomplete` (3) names the missing observations; `violation` (2) keeps the property, state and expected versus actual values, plus any API answer of 400 or above outside the narrow expected list in `scripts/explore.mjs`; `runner_failure` (1) is a Bombadil, fixture or trace error.
- **Artifacts:** `.local/explore/<run-id>/` (gitignored) holds `summary.json`, `trace.bin` (screenshots, about 5 to 20 MB per minute), `run.log` and the fixture's `events.ndjson`. Each run prunes older runs to the last 5 or 1 GB, whichever is smaller, never a `violation` whose summary says `"finding": "open"`; set `"closed"` once it is investigated.
- **Findings:** inspect with `pnpm exec bombadil browser inspect .local/explore/<run-id>/trace.bin`, then reduce a confirmed defect to a deterministic test in `apps/ui/smoke/ui.smoke.test.ts` that fails before the fix (the settings revisit test came from this explorer). A clean run does not close a finding.
- **Calibration:** a change to the spec must still fail on an injected duplicate dialog, on Flow A's discovery result applied to Flow B, and report `incomplete` with a required race disabled; revert the faults afterwards.

## Visual review (`verify-change`)

Automated checks do not judge looks. For a visible UI change, review it proportionately in `pnpm ui:dev` (synthetic data, simulated providers) or against the smoke harness:

- desktop and mobile width, light and dark mode, the changed pages and their empty, error, and loading states
- keyboard focus and the [DESIGN.md](../DESIGN.md) tokens and primitives
- recordings or screenshots only when the reviewer asks for them, with synthetic data only
- never drive a live production instance or real Jira and Trello accounts

## CI

`.github/workflows/ci.yml` runs on pushes to `main`, pull requests, and manual dispatch. A newer pull-request run cancels an older one for the same ref; pushes to `main` are never cancelled mid-run so a docs push cannot cancel verification of an earlier code push.

| Job | Runs | Steps |
|---|---|---|
| `docs-and-hygiene` | always | hygiene check, docs check, script tests, change detection (no `pnpm install`) |
| `verify` | code changed | `typecheck`, `systemd:test`, `build` once, `sync:test`, `ui:test:only`, `check-config` |
| `docker` | code changed | `docker build --pull` |
| `ui-smoke` | UI changed | `ui:build`, `ui:smoke:only` in the `mcr.microsoft.com/playwright` image whose tag matches the exact `playwright` version (browser pre-installed) |

"Code changed" is false only when every path in the diff is docs-only by the table above (`docs/config.example.json` counts as code). "UI changed" is true when the author gate table above would select `ui:smoke:only` for the diff (`selectChecks` in `scripts/verify-changed.mjs`): any UI, asset, shared, tooling, CI, or unknown path, but not docs-only, engine-only, or `deploy/systemd`-only changes. Manual dispatch, a missing or all-zero base SHA, an empty diff, or any detection error runs `verify`, `docker`, and `ui-smoke`. GitHub counts skipped jobs as passing, so `Verify`, `Docker image`, and `UI smoke` can stay required checks as long as `Docs and hygiene` is also required in branch protection (otherwise a failing `Docs and hygiene` job skips all three downstream jobs).

Bump the `playwright` devDependency and the `ui-smoke` image tag together.

`.github/workflows/release.yml` runs `pnpm test` (including `systemd:test`), `pnpm build`, and `check-config` before publishing the image; it stays browser-free because `ci.yml` already gates `main` with `ui-smoke`.
