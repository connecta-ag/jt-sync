---
title: Deployment guide
summary: Running JT Sync with Docker Compose, automatic Caddy HTTPS, existing reverse proxies, authentication modes, backups, restore, and upgrades.
---

# Deployment

JT Sync runs as one server process that serves the web UI, supervises one engine process per flow, and stores everything in one data directory. All environment variables are documented in [configuration.md](configuration.md#environment-variables).

For hardened bare-metal Linux installations using `systemd` socket activation, see [deploy/systemd/README.md](../deploy/systemd/README.md).

## Docker Compose

```sh
cp .env.example .env && chmod 600 .env
# set JT_SYNC_ADMIN_PASSWORD (or JT_SYNC_ADMIN_PASSWORD_HASH) and JT_SYNC_PUBLIC_URL
docker compose up -d
```

What `docker-compose.yml` configures:
- **Named volume `jt-sync-data` at `/data`:** holds `config/` (settings, flow configs, credentials) and `state/` (SQLite files, adoption plans, backups). Only `/data` and `/tmp` are writable.
- **Loopback port `127.0.0.1:8787`** (overridable via `JT_SYNC_PORT`), intended to sit behind an HTTPS reverse proxy.
- **Container hardening:** `read_only: true`, `init: true`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, unprivileged UID `10001`.

The server refuses to bind non-loopback interfaces without authentication; inside Docker, `.env` must set `JT_SYNC_ADMIN_PASSWORD`, `JT_SYNC_ADMIN_PASSWORD_HASH`, or `JT_SYNC_AUTH_MODE=proxy`. Set `JT_SYNC_PUBLIC_URL` to your `https://` URL (or `JT_SYNC_UI_ORIGIN=http://localhost:8787` for local trial without a proxy).

Health check (unauthenticated; returns `ok` and build commit only):

```sh
docker compose ps
curl http://127.0.0.1:8787/api/v1/health
```

## Automatic HTTPS with bundled Caddy

If you have no reverse proxy on the host:

1. Point DNS for your domain to the server and open ports `80` and `443`.
2. Set `JT_SYNC_DOMAIN=jt-sync.example.com` in `.env` (derives `JT_SYNC_PUBLIC_URL=https://...`).
3. Start with both Compose files (reuse both `-f` flags on later commands):

```sh
docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d
```

## Behind an existing reverse proxy

Start with `docker compose up -d` and proxy HTTPS traffic to `http://127.0.0.1:8787`. Ready-to-adapt examples:
- [deploy/reverse-proxy/Caddyfile.example](../deploy/reverse-proxy/Caddyfile.example)
- [deploy/reverse-proxy/nginx.conf.example](../deploy/reverse-proxy/nginx.conf.example)
- [deploy/reverse-proxy/traefik-labels.example.yml](../deploy/reverse-proxy/traefik-labels.example.yml)

Proxy requirements: terminate HTTPS, preserve `Host`, set `X-Forwarded-Proto`, and allow request bodies >= 256 KiB. Plain HTTP requests and polling only (no WebSockets needed).

## Choosing the authentication mode

- **Built-in Basic Auth (default):** single admin (`JT_SYNC_ADMIN_USER`, default `admin`) with `JT_SYNC_ADMIN_PASSWORD_HASH` (preferred; see [generating a password hash](configuration.md#generating-a-password-hash)) or `JT_SYNC_ADMIN_PASSWORD`.
- **Proxy mode (`JT_SYNC_AUTH_MODE=proxy`):** reverse proxy authenticates individual users (SSO/OIDC/Basic) and forwards the username in `JT_SYNC_OPERATOR_HEADER` (default `X-Remote-User`), recorded as the operator on actions. Missing or malformed header values (`[A-Za-z0-9._@+-]{1,64}`) return `401`.

> **Warning:** In proxy mode JT Sync trusts the identity header completely. Keep the port bound to `127.0.0.1` (or a private container network) and configure your proxy to strip or overwrite the header on every incoming request.

See [SECURITY.md](../SECURITY.md) for the full threat model, CSRF/CSP checks, and webhook SSRF rules.

## Backups

Supervisor mode automatically takes a consistent, integrity-checked SQLite backup of each flow every 24 hours to `state/backups/<flow>-<UTC timestamp>.sqlite` (keeping the newest 5; failures log `[backup:<flow>] FAILED`).

**Off-host backups:** include the full `/data` volume (`config/` + `state/backups/`) in your regular server backups and store them encrypted (`config/` holds API tokens). Copy a live `<flow>.sqlite` only together with its `-wal` file, or take an on-demand backup first:

```sh
docker compose exec jt-sync node dist/sync/jt-sync.mjs backup \
  --config /data/config/flows/<flow>/config.json --dir /data/state/backups
```

## Restoring from a backup

1. Stop the flow in the web UI (or stop the server).
2. Replace `<flow>.sqlite` and remove stale WAL/SHM files:

```sh
docker compose exec jt-sync sh -c 'cd /data/state \
  && cp backups/<flow>-<timestamp>.sqlite <flow>.sqlite \
  && rm -f <flow>.sqlite-wal <flow>.sqlite-shm'
```

3. Start the flow and inspect its first cycles on the dashboard. Records paired after the backup are held rather than duplicated.

## Upgrading

1. Read [CHANGELOG.md](../CHANGELOG.md) for breaking changes or migration notes.
2. Take an on-demand backup (or snapshot `/data`).
3. Rebuild and restart:

```sh
git pull
docker compose build --pull
docker compose up -d
```

Without Docker: `git pull && pnpm install --frozen-lockfile && pnpm build`, then restart `pnpm start`. On shutdown, engines drain up to 15 seconds cleanly; in-flight creates/comments recover automatically on restart. To roll back, check out the previous release, rebuild, and restore the backup from step 2.
