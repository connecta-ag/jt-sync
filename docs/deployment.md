# Deployment

JT Sync is one server process. It serves the web UI, starts one engine process per flow, and keeps everything in one data directory. This page covers:

- [Docker Compose](#docker-compose)
- [Automatic HTTPS with the bundled Caddy](#automatic-https-with-the-bundled-caddy)
- [Behind an existing reverse proxy](#behind-an-existing-reverse-proxy)
- [Choosing the authentication mode](#choosing-the-authentication-mode)
- [Bare-metal Linux with systemd](#bare-metal-linux-with-systemd)
- [Backups](#backups)
- [Restoring from a backup](#restoring-from-a-backup)
- [Upgrading](#upgrading)

All environment variables are described in [configuration.md](configuration.md#environment-variables).

## Docker Compose

```sh
cp .env.example .env && chmod 600 .env
# set JT_SYNC_ADMIN_PASSWORD and JT_SYNC_PUBLIC_URL in .env
docker compose up -d
```

What `docker-compose.yml` sets up:

- **One named volume, `jt-sync-data`, mounted at `/data`.** It holds the configuration, the credential files, the SQLite state and the backups. Apart from a temporary `/tmp`, nothing else in the container is writable
- **A loopback port: `127.0.0.1:8787`.** The UI is reachable from the host only. A reverse proxy on the same host adds HTTPS and makes it reachable for your team. `JT_SYNC_PORT` in `.env` changes the host port
- **A hardened container:**
  - `read_only: true` – the root file system is read-only
  - `init: true` – an init process forwards signals and reaps child processes
  - `cap_drop: [ALL]` – no Linux capabilities
  - `security_opt: [no-new-privileges:true]` – no privilege escalation
  - the process runs as the unprivileged user with UID `10001`

The server refuses to start when it would listen on a non-loopback address without authentication. Inside a container it listens on all interfaces, so `.env` must set `JT_SYNC_ADMIN_PASSWORD` (or `JT_SYNC_ADMIN_PASSWORD_HASH`), or `JT_SYNC_AUTH_MODE=proxy`.

Set `JT_SYNC_PUBLIC_URL` to the `https://` address your team opens. Without it, the browser can read the UI but every change is refused with "Origin not allowed". To try JT Sync on your own machine without a reverse proxy, set `JT_SYNC_UI_ORIGIN=http://localhost:8787` instead and open that address.

Check that it runs:

```sh
docker compose ps
docker compose logs -f
curl http://127.0.0.1:8787/api/v1/health
```

`/api/v1/health` answers without a login and returns only `ok` and the build commit, so it suits uptime checks.

## Automatic HTTPS with the bundled Caddy

If no reverse proxy runs on the host yet, add the second Compose file. It starts Caddy in front of JT Sync, and Caddy obtains and renews a certificate for your domain.

1. Point a DNS record for your domain at the server
2. Open ports 80 and 443 to the server
3. In `.env`, set `JT_SYNC_DOMAIN` (for example `jt-sync.example.com`). The public URL is set to `https://` plus this domain for you
4. Start both files together:

   ```sh
   docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d
   ```

Use the same two `-f` options for every later `docker compose` command (`logs`, `pull`, `down`).

## Behind an existing reverse proxy

Start with `docker compose up -d` and let your proxy forward to `http://127.0.0.1:8787`. Ready-to-adapt examples:

- [deploy/reverse-proxy/Caddyfile.example](../deploy/reverse-proxy/Caddyfile.example)
- [deploy/reverse-proxy/nginx.conf.example](../deploy/reverse-proxy/nginx.conf.example)
- [deploy/reverse-proxy/traefik-labels.example.yml](../deploy/reverse-proxy/traefik-labels.example.yml)

What the proxy has to do:

- Terminate HTTPS. Basic Auth sends the password with every request, so never serve the UI over plain HTTP
- Pass the `Host` header through unchanged and set `X-Forwarded-Proto`
- Allow request bodies of at least 256 KiB (flow configurations)

The UI uses plain HTTP requests and polling. No WebSocket or streaming support is needed.

## Choosing the authentication mode

**Built-in Basic Auth (the default).** One administrator account: `JT_SYNC_ADMIN_USER` (default `admin`) with `JT_SYNC_ADMIN_PASSWORD` or `JT_SYNC_ADMIN_PASSWORD_HASH`. The proxy only adds HTTPS. Choose this for a single operator or a small team that shares one login. Prefer the hash, so no plain-text password sits in `.env`: [how to generate it](configuration.md#generating-a-password-hash).

**Proxy mode (`JT_SYNC_AUTH_MODE=proxy`).** Your reverse proxy authenticates users (single sign-on, OIDC, a forward-auth service, or the proxy's own user list) and passes the user name in a request header, `X-Remote-User` by default (`JT_SYNC_OPERATOR_HEADER`). JT Sync then records that name as the operator of every action. Choose this when people should sign in with their own accounts.

In proxy mode JT Sync does not check a password. It trusts the header:

> **Warning.** Whoever can reach the port and send the identity header is an administrator. Never expose a proxy-mode server directly. Keep the `127.0.0.1` port binding (or a private container network), and configure the proxy to **remove or overwrite** the identity header on every incoming request, so a client cannot send its own. Check the example files for the matching directive of your proxy.

A request without the header, or with a value outside letters, digits and `. _ @ + -` (1 to 64 characters), is answered with `401`.

## Bare-metal Linux with systemd

Docker is not required. The simplest bare-metal setup is the same process the container runs: Node 24, `pnpm install && pnpm build`, and `pnpm start` under any process manager, with `JT_SYNC_DATA_DIR` on a persistent disk. This is supervisor mode.

For a hardened host installation there is an optional systemd mode. Every flow is its own systemd unit, the UI is started through socket activation, and the UI process has no write access to configuration or credentials: changes go through a small root helper. The scripts are in `deploy/systemd/`:

- [deploy/systemd/preflight.sh](../deploy/systemd/preflight.sh) – checks the host before anything is changed
- [deploy/systemd/install.sh](../deploy/systemd/install.sh) – installs the bundles, users, directories and units
- [deploy/systemd/uninstall.sh](../deploy/systemd/uninstall.sh) – removes them again

```sh
pnpm install && pnpm build
bash deploy/systemd/preflight.sh
sudo bash deploy/systemd/install.sh \
  --public-url https://jt-sync.example.com \
  --jira-site https://your-org.atlassian.net
```

On RHEL or Fedora, pass `--socket-group nginx` (the default is `www-data`). `preflight.sh` changes nothing and needs no root. `install.sh` is idempotent: run it again after `git pull && pnpm build` to upgrade. The header of each script lists all options.

Key differences in systemd mode:

- **Configuration and state paths:** configuration lives in `/etc/jt-sync-engine` and state in `/var/lib/jt-sync-engine`; `uninstall.sh` keeps both unless you pass `--purge`.
- **Instance settings live in `ui.env`, not `/setup`:** `jt-sync-ui.service` mounts `/etc/jt-sync-engine` read-only, so saving instance settings in the browser is refused. Pass `--public-url` and `--jira-site` on first install (they only populate a new `/etc/jt-sync-engine/ui.env` and are ignored on upgrades), or edit `/etc/jt-sync-engine/ui.env` and run `sudo systemctl restart jt-sync-ui.service`. If you change `JT_SYNC_JIRA_SITE`, delete or replace `/etc/jt-sync-engine/shared/jira.env` before restarting so the old token is never verified against the new site. Shared Jira and Trello credentials are still managed through `/setup` or `/credentials` (written by the root action helper).
- **Unix socket and proxy auth by default:** the UI listens on `/run/jt-sync-ui/api.sock` (group `--socket-group`), not `127.0.0.1:8787`, and `install.sh` writes `JT_SYNC_AUTH_MODE=proxy` into `ui.env`. Point your reverse proxy at `http://unix:/run/jt-sync-ui/api.sock` with authentication enabled and `X-Remote-User` set (see the proxy-auth block in [deploy/reverse-proxy/nginx.conf.example](../deploy/reverse-proxy/nginx.conf.example)), or change `ui.env` to `JT_SYNC_AUTH_MODE=basic` with `JT_SYNC_ADMIN_PASSWORD_HASH`.

## Backups

Everything worth backing up is in the data directory (the `/data` volume):

- `config/` – instance settings, flow configurations, **API credentials**
- `state/` – one SQLite file per flow, adoption plans, alert settings, and `backups/`

**Automatic state backups.** In supervisor mode the server copies the state of every flow every 24 hours, counted from server start, to `state/backups/<flow>-<UTC timestamp>.sqlite`. The copy is taken consistently while the engine runs, passes an integrity check before it counts, and the newest five per flow are kept. Failures appear in the server log as `[backup:<flow>] FAILED`. In systemd mode a daily timer per flow (`jt-sync-engine-backup@<flow>.timer`) makes the same copies in `/var/lib/jt-sync-engine/backups/`.

**Off-host backups are your job.** The automatic copies protect against a damaged state file, not against a lost disk. Include the whole data directory in your regular server backup. The files in `state/backups/` are complete and safe to copy at any time; copy a live `<flow>.sqlite` only together with its `-wal` file, or use the backup command. The `config/` directory contains credentials, so store its backup encrypted.

**A backup on demand**, for example before an upgrade:

```sh
docker compose exec jt-sync node dist/sync/jt-sync.mjs backup \
  --config /data/config/flows/<flow>/config.json --dir /data/state/backups
```

(`jt-sync` is the service name in `docker-compose.yml`; without Docker, run the same command with the paths of your data directory.)

## Restoring from a backup

To put one flow back to an earlier state:

1. Stop the flow on its page in the web UI (or stop the whole server)
2. In `state/`, replace `<flow>.sqlite` with the backup copy and delete the leftovers of the old file, `<flow>.sqlite-wal` and `<flow>.sqlite-shm`:

   ```sh
   docker compose exec jt-sync sh -c 'cd /data/state \
     && cp backups/<flow>-<timestamp>.sqlite <flow>.sqlite \
     && rm -f <flow>.sqlite-wal <flow>.sqlite-shm'
   ```

3. Start the flow again and watch its first cycles on the dashboard

What to expect afterwards: the restored state knows the pairs and the last agreed values from the time of the backup. Edits made since then are picked up as normal changes. Records that were paired after the backup are not in the restored state. The engine does not pair them a second time and does not create duplicates: it holds them and shows the reason. Restore the newest good copy to keep that set small.

To restore a whole server, stop it, put the saved data directory back in place (the `/data` volume), and start it. Flows that were running start again by themselves.

## Upgrading

1. Read the release notes
2. Take a backup on demand (above), or copy the data directory
3. Update and restart:

   ```sh
   git pull
   docker compose build --pull
   docker compose up -d
   ```

   Without Docker: `git pull && pnpm install --frozen-lockfile && pnpm build`, then restart the server process.

4. Open the dashboard and check that every flow completes a cycle

On shutdown the server stops the engines first and gives each one up to 15 seconds to end cleanly. A create or comment that was in flight is recorded as an intent and resolved on the next start, not sent twice. On start, every flow that was running before is started again, and an engine brings its state file up to date when it opens it.

To go back to the previous version, check out the previous release, rebuild, and restore the backup you took in step 2.
