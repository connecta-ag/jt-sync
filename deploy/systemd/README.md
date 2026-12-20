# Bare-metal Linux with systemd

Optional hardened deployment mode where each flow runs as its own `systemd` unit (`jt-sync-engine@<flow>.service`), the Web UI runs unprivileged via socket activation (`jt-sync-ui.socket` -> `jt-sync-ui.service`), and privileged config/credential changes go over a Unix socket to a small root helper (`jt-sync-ui-action.socket` -> `jt-sync-ui-action@.service`).

For Docker Compose, plain bare-metal supervisor mode, reverse-proxy examples, backups, and upgrades, see [docs/deployment.md](../../docs/deployment.md).

## Scripts

- [preflight.sh](preflight.sh) – read-only host check (no root required)
- [install.sh](install.sh) – idempotent install/upgrade of bundles, service user, directories, and units
- [uninstall.sh](uninstall.sh) – removes units and binaries (keeps config and state unless `--purge` is passed)

Read the header of each script for all supported options.

## Install and upgrade

```sh
pnpm install && pnpm build
bash deploy/systemd/preflight.sh
sudo bash deploy/systemd/install.sh \
  --public-url https://jt-sync.example.com \
  --jira-site https://your-org.atlassian.net
```

On RHEL or Fedora, pass `--socket-group nginx` (default is `www-data`). To upgrade, pull and rebuild (`git pull && pnpm install --frozen-lockfile && pnpm build`), then re-run `sudo bash deploy/systemd/install.sh`.

## Key differences from supervisor mode

| Area | Behavior in systemd mode |
|---|---|
| Paths | Config and credentials live in `/etc/jt-sync-engine/`; SQLite state and backups live in `/var/lib/jt-sync-engine/`. |
| Instance settings | `jt-sync-ui.service` mounts `/etc/jt-sync-engine` read-only, so `/setup` cannot edit instance settings. Pass `--public-url` and `--jira-site` on initial install (ignored on upgrades), or edit `/etc/jt-sync-engine/ui.env` and run `sudo systemctl restart jt-sync-ui.service`. If changing `JT_SYNC_JIRA_SITE`, delete or replace `/etc/jt-sync-engine/shared/jira.env` first. |
| Credentials | Shared and per-flow Jira/Trello credentials are still managed in the browser via `/setup` or `/credentials` (written atomically by `host-ui-action.sh`). |
| Socket & auth | Listens on `/run/jt-sync-ui/api.sock` (group `--socket-group`), not `127.0.0.1:8787`, with `JT_SYNC_AUTH_MODE=proxy` by default. Point your reverse proxy at `http://unix:/run/jt-sync-ui/api.sock` with auth and `X-Remote-User` (see [nginx.conf.example](../reverse-proxy/nginx.conf.example)), or switch `ui.env` to `JT_SYNC_AUTH_MODE=basic` with `JT_SYNC_ADMIN_PASSWORD_HASH`. |
| Daily backups | Handled per flow by `jt-sync-engine-backup@<flow>.timer` into `/var/lib/jt-sync-engine/backups/`. |
