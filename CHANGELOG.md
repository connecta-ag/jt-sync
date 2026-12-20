# Changelog

All notable user-facing changes to JT Sync are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases use [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- Persist a separate `lastCompletedCycle` cursor when a sync cycle completes and check it in supervisor `waitCycle` and `deploy/systemd/host-lib.sh` `wait_cycle`, eliminating false startup timeouts and spurious config rollbacks when a slow first cycle immediately starts Cycle 2.
- Log a redacted wait line (`<provider> 429: waiting <n>s`) whenever Jira or Trello returns HTTP 429 with `Retry-After`.
- Adoption refuses a card whose footer links to an issue on another Jira site also when a later line or list item holds unsupported Markdown (such as a lone `-` under text or `&copy;` in a list item); before, that line could hide the foreign footer. Legacy card footers above such lines are read again as well.
- Flow settings opened again after a configuration change (for example an Apply that finished after you left the page) show the installed configuration instead of a stale draft marked "Unsaved changes" whose Review offered to revert the just-applied change.
- Prevent horizontal page overflow on narrow viewports (`390px`) in card/table views and add WAI-ARIA `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard navigation to `TabBar`.

## [0.1.0] – 2026-12-01

### Added

- Continuous bidirectional Jira Cloud and Trello sync engine (`apps/sync/`) on Node 24 built-in `node:sqlite` with zero backend npm runtime dependencies.
- `WriteGate` safety controls: single-board/single-project allowlist, fresh target reads, per-field loop breaker, per-cycle write cap (40 soft / 50 hard), crash-safe create/comment intents, security-level holds, and zero provider deletions.
- Built-in Web UI control plane (`apps/ui/`) with live flow overview, pause/resume, visual mapping editor, 3-step `/setup`, 4-step `/flows/new` wizard with read-only Unito adoption dry-run, write-only `/credentials` rotation with fan-out, and generic JSON webhook `/alerts`.
- Supervisor mode (default) and optional bare-metal Linux `systemd` socket-activated mode, Docker Compose + optional Caddy HTTPS setup, and daily SQLite backups.
