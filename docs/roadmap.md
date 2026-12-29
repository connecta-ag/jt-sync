---
title: Road to v1.0.0
summary: Concrete milestones and verification gates between v0.1.0 and the first stable production release of JT Sync.
---

# Road to v1.0.0

JT Sync `v0.1.0` ships the core bidirectional sync engine (`apps/sync/`), `WriteGate` safety invariants, the zero-database Web UI control plane (`apps/ui/`), built-in supervisor mode, Docker Compose + optional Caddy HTTPS, and bare-metal `systemd` units.

This checklist tracks what remains before tagging `v1.0.0`.

## Verified on the current baseline

- [x] Offline engine, host, supervisor, and Web UI test suites (`pnpm test`), TypeScript typecheck, single-file ESM builds (`pnpm build`), and OSS hygiene / docs gates pass.
- [x] Eliminated the startup cycle-wait race (`lastCompletedCycle` cursor in `apps/sync/engine.ts`, supervisor `waitCycle`, and `deploy/systemd/host-lib.sh`) so slow first cycles that immediately start Cycle 2 never trigger false startup timeouts or config rollbacks.
- [x] Added redacted HTTP 429 `Retry-After` wait logging (`<provider> 429: waiting <n>s`) across Jira and Trello transports.
- [x] Verified fresh-volume Docker Compose hardening (`jtsync` UID 10001, `read_only: true`, `cap_drop: ALL`, `no-new-privileges`), Basic Auth, CSRF `Origin` enforcement (`"Origin not allowed"`), mode-`0600` `instance.json` persistence across restarts, and local UI walkthroughs.

## Remaining steps to v1.0.0

### 1. Push and verify GitHub CI and container release pipeline
- [x] Pushed `main` (docs harness, `lastCompletedCycle` fix, 429 wait logging); `.github/workflows/ci.yml` passes on push (`d94cea5`, 20 December 2026).
- [ ] Verify the reworked `ci.yml` (docs-only fast path, UI smoke job) on a pull request; the last pull request run predates that rework.
- [ ] Tag a release candidate (`v0.2.0` or `v1.0.0-rc.1`) and verify the multi-arch container image (`linux/amd64`, `linux/arm64`) publishes cleanly to GHCR and starts from `docker-compose.yml` without a local build.

### 2. Dedicated sandbox production trial in Docker Compose (7+ days)
- [ ] Run the published GHCR container on a real host behind TLS (`docker-compose.caddy.yml` or reverse proxy) against a dedicated Jira Cloud + Trello sandbox board using dedicated sync user credentials ([docs/credentials.md](credentials.md)).
- [ ] Walk through the full operator lifecycle end to end: `/setup`, shared credential save and rotation, `/flows/new` greenfield onboarding and Unito dry-run adoption, webhook alert delivery at `/alerts`, daily SQLite backup creation, and restore from backup ([docs/deployment.md](deployment.md#restoring-from-a-backup)).
- [ ] Verify clean upgrades across container image updates without manual intervention.

### 3. Multi-board rate-budget tuning guide
- [ ] Measure idle and active request rates across multi-board instances and document recommended `pollIntervalMs` adjustments and per-flow Trello token splitting before crossing 15–20 active boards on one Trello token.

### 4. Contributor ergonomics and community hygiene
- [ ] Add concise GitHub issue templates (bug report with redacted diagnostic checklist, provider API quirk).
- [ ] Add a documented sandbox E2E test recipe in [CONTRIBUTING.md](../CONTRIBUTING.md) so external contributors can verify provider changes safely against their own throwaway board/project.

### 5. v1.0.0 stability freeze
- [ ] Freeze `config.json` and SQLite state schema v1 semantics and document upgrade guarantees in [CHANGELOG.md](../CHANGELOG.md).
- [ ] Tag `v1.0.0` and publish release notes.

## Post-v1 ideas

- **Self-hosted alert targets:** explore first-class support (or lightweight bridge templates) for self-hosted push/notification tools such as `ntfy`, `Gotify`, or `Pushover` alongside generic Slack/Mattermost JSON webhooks.
