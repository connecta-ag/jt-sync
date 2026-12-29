---
title: Deployment guide
summary: Running JT Sync with Docker Compose, automatic Caddy HTTPS, existing reverse proxies, authentication modes, bare-metal setups, backups, restore, and upgrades.
---

# Deployment

JT Sync runs as one server process that serves the web UI, supervises one engine process per flow, and stores everything in one data directory. All environment variables are documented in [configuration.md](configuration.md#environment-variables).

## Docker Compose

```sh
cp .env.example .env && chmod 600 .env
# set JT_SYNC_ADMIN_PASSWORD (or JT_SYNC_ADMIN_PASSWORD_HASH) and JT_SYNC_PUBLIC_URL
docker compose up -d
```

What `docker-compose.yml` configures:
- **Named volume `jt-sync-data` at `/data`:** holds `config/` (settings, flow configs, credentials) and `state/` (SQLite files, adoption plans, backups). Only `/data` and `/tmp` are writable.
- **Loopback port `127.0.0.1:8787`** (override via `JT_SYNC_PORT`), intended to sit behind an HTTPS reverse proxy.
- **Container hardening:** `read_only: true`, `init: true`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, unprivileged UID `10001`.

The server refuses to bind non-loopback interfaces without authentication; inside Docker, `.env` must set `JT_SYNC_ADMIN_PASSWORD`, `JT_SYNC_ADMIN_PASSWORD_HASH`, or `JT_SYNC_AUTH_MODE=proxy`.

Set `JT_SYNC_PUBLIC_URL` to the `https://` address your team opens. Without it, the browser can read the UI, but every changing request is refused with `"Origin not allowed"`. For a local trial without a reverse proxy, set `JT_SYNC_UI_ORIGIN=http://localhost:8787` instead.

Health check (unauthenticated; returns `ok` and build commit only):

```sh
docker compose ps
docker compose logs -f
curl http://127.0.0.1:8787/api/v1/health
```

## Automatic HTTPS with bundled Caddy

If no reverse proxy runs on the host yet:

1. Point DNS for your domain at the server and open ports `80` and `443`.
2. Set `JT_SYNC_DOMAIN=jt-sync.example.com` in `.env` (derives `JT_SYNC_PUBLIC_URL=https://...`).
3. Start with both Compose files (reuse both `-f` flags on later `logs`, `pull`, and `down` commands):

```sh
docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d
```

## Behind an existing reverse proxy

Start with `docker compose up -d` and forward HTTPS traffic to `http://127.0.0.1:8787`. Ready-to-adapt examples:
- [deploy/reverse-proxy/Caddyfile.example](../deploy/reverse-proxy/Caddyfile.example)
- [deploy/reverse-proxy/nginx.conf.example](../deploy/reverse-proxy/nginx.conf.example)
- [deploy/reverse-proxy/traefik-labels.example.yml](../deploy/reverse-proxy/traefik-labels.example.yml)

Proxy requirements: terminate HTTPS, pass `Host` unchanged, set `X-Forwarded-Proto`, and allow request bodies of at least 256 KiB. Plain HTTP requests and polling only (no WebSockets needed).

## Choosing the authentication mode

- **Built-in Basic Auth (default):** one admin account (`JT_SYNC_ADMIN_USER`, default `admin`) with `JT_SYNC_ADMIN_PASSWORD_HASH` (preferred; see [generating a password hash](configuration.md#generating-a-password-hash)) or `JT_SYNC_ADMIN_PASSWORD`.
- **Proxy mode (`JT_SYNC_AUTH_MODE=proxy`):** your reverse proxy authenticates individual users (SSO, OIDC, forward-auth, or proxy user list) and forwards the username in `JT_SYNC_OPERATOR_HEADER` (default `X-Remote-User`), recorded as the operator of every action. Missing or malformed values (outside `[A-Za-z0-9._@+-]`, 1 to 64 chars) return `401`. Optionally, if the proxy forwards `X-Sign-Out-Url` (an `/oauth2/sign_out` path), the web UI header shows a sign-out link; if the proxy answers expired API sessions with `401` and JSON `{"error":{"code":"signed_out"}}`, the web UI redirects through `/oauth2/start` to sign in again.

> **Warning:** In proxy mode JT Sync trusts the identity header completely. Keep the port bound to `127.0.0.1` (or a private container network) and configure the proxy to **remove or overwrite** the identity header on every incoming request.

See [SECURITY.md](../SECURITY.md) for the full threat model, CSRF/CSP checks, and webhook SSRF rules.

## Bare-metal Linux

Docker is not required. The simplest bare-metal setup runs supervisor mode directly under any process manager: Node 24, `pnpm install && pnpm build`, and `pnpm start` with `JT_SYNC_DATA_DIR` on a persistent disk.

For hardened bare-metal hosts with per-flow `systemd` units, socket activation, and OS-level isolation between the UI and config/credential writes, see [deploy/systemd/README.md](../deploy/systemd/README.md).

## Backups

Supervisor mode copies every flow's SQLite state every 24 hours to `state/backups/<flow>-<UTC timestamp>.sqlite` (integrity-checked, newest 5 kept; failures log `[backup:<flow>] FAILED`).

**Off-host backups are your job:** automatic copies protect against a damaged state file, not against a lost disk. Include the full `/data` volume (`config/` + `state/backups/`) in your regular server backup and store it encrypted (`config/` holds API tokens). Copy a live `<flow>.sqlite` only together with its `-wal` file, or take an on-demand backup first:

```sh
docker compose exec jt-sync node dist/sync/jt-sync.mjs backup \
  --config /data/config/flows/<flow>/config.json --dir /data/state/backups
```

## Restoring from a backup

To restore a single flow:

1. Stop the flow in the web UI (or stop the server).
2. Replace `<flow>.sqlite` with the newest good backup copy and remove stale `-wal` and `-shm` files:

```sh
docker compose exec jt-sync sh -c 'cd /data/state \
  && cp backups/<flow>-<timestamp>.sqlite <flow>.sqlite \
  && rm -f <flow>.sqlite-wal <flow>.sqlite-shm'
```

3. Start the flow and inspect its first cycles on the dashboard. Edits made since the backup sync as normal changes; records paired after the backup are held rather than duplicated.

To restore a whole server, stop it, put the saved data directory back in place (the `/data` volume), and start it. Flows that were running start again automatically.

## Upgrading

1. Read [CHANGELOG.md](../CHANGELOG.md) for breaking changes or migration notes.
2. Take an on-demand backup (or copy the data directory).
3. Update and restart:

```sh
git pull
docker compose build --pull
docker compose up -d
```

Without Docker: `git pull && pnpm install --frozen-lockfile && pnpm build`, then restart the server process.

4. Open the dashboard and verify every flow completes a cycle.

On shutdown the server drains engines for up to 15 seconds; in-flight creates and comments recover automatically on restart, and flows that were running start again by themselves. To roll back, check out the previous release, rebuild, and restore the backup from step 2.
