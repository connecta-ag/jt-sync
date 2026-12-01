# Security

JT Sync holds API tokens for your Jira site and your Trello boards and writes to both. This page describes how it protects them, what it relies on you to do, and how to report a vulnerability.

## Reporting a vulnerability

Please report security issues privately. Do not open a public issue or pull request for them.

1. Open [private vulnerability reporting](https://github.com/connecta-ag/jt-sync/security/advisories/new) on GitHub (or open the **Security** tab and click **Report a vulnerability**)
2. Describe the problem, the affected version or commit, and the steps to reproduce it

The report is visible to the maintainers only. They answer in the advisory thread, work on a fix with you there, and publish the advisory together with the fixed release. If you prefer, say in the report how you would like to be credited.

Never include real API tokens, passwords or private board content in a report. A reproduction against test data is enough.

Security fixes are made on the latest release. Run the latest release.

## Security model

### Who is trusted

JT Sync has one role: the administrator. Anyone who can sign in to the web UI can add flows, change mappings, rotate credentials and pause the sync. There are no read-only users. The operating system account that runs the server, and anyone with access to the data directory, can read the stored API tokens.

### Credential storage

- Jira and Trello credentials are stored as plain `NAME=value` files inside the data directory, one pair per flow and one shared pair. They are not encrypted at rest; file permissions protect them
- The server writes them with mode `0600`, through a temporary file and a rename, so a failure never leaves a half-written file. The data directory is created with mode `0700`
- The engine refuses a credential file that is not a regular file with mode `0600` or `0640` (`0640` serves hosts where root owns the file and the service reads it through its group)
- Symbolic links are refused wherever the server reads or writes credentials
- **Write-only in the API.** No endpoint returns a credential value. The web UI shows a 12-character fingerprint (a hash prefix) and the account a credential signs in as, nothing more
- **Never an argument, never in the environment.** Credential values travel from the browser to the server in a request body and from there into the file. They are not passed as command-line arguments, where a process list would show them. Engines are started with a minimal environment that does not contain the admin password
- **Never logged.** Log lines and error messages pass through a redactor that removes URL queries and authorization values. Provider URLs, response bodies and headers are not included in errors
- New credentials are verified against Jira or Trello before they are saved
- Jira credentials are sent to the configured Jira site origin only. Changing the site removes the stored shared Jira credentials, and the site cannot change while flows exist

The state files contain copies of synced content, such as titles and descriptions, as the comparison baseline. Protect the data directory and its backups like the systems they mirror.

### Authentication and the bind guard

- **Built-in Basic Auth.** User name and password are compared in constant time. The password can be supplied as a salted scrypt hash (`JT_SYNC_ADMIN_PASSWORD_HASH`), so no plain-text password is stored
- **Proxy mode.** With `JT_SYNC_AUTH_MODE=proxy`, a reverse proxy authenticates users and passes the user name in a header. JT Sync trusts that header. The proxy must remove or overwrite it on incoming requests, and the server port must be reachable through the proxy only. See [docs/deployment.md](docs/deployment.md#choosing-the-authentication-mode)
- **Fail closed.** Without any authentication configured, the server starts only on a loopback address. On any other address it refuses to start, unless `JT_SYNC_ALLOW_INSECURE_NO_AUTH=1` is set explicitly
- **Everything is protected.** The API and the static web app both require authentication. The single exception is `GET /api/v1/health`, which answers unauthenticated callers with `ok` and the build commit only
- Basic Auth sends the password with every request. Always put HTTPS in front
- There is no built-in limit on failed sign-in attempts. Use a long random password, and add rate limiting at your reverse proxy if the UI is reachable from the internet

### CSRF and origin enforcement

Every changing request (`POST`, `PUT`) must:

- carry `Content-Type: application/json`. A cross-site HTML form cannot send that without a CORS preflight, and the server never answers preflights
- have an `Origin`, when the browser sends one, that equals the configured public URL (or an entry of `JT_SYNC_UI_ORIGIN`)
- have `Sec-Fetch-Site`, when the browser sends it, of `same-origin` or `none`

The read requests that trigger calls to Jira or Trello (discovery, credential checks) pass the same origin check, so another site cannot spend your API request budget.

Responses carry a strict Content Security Policy (`default-src 'self'`, no inline scripts, no framing), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. Request bodies are limited to 16 KiB, and 256 KiB for flow configurations. Static file paths are checked against traversal before they are resolved.

### Alert webhook

Health alerts are sent to one webhook URL that an administrator configures.

- The URL must be `https://` and must not contain a user name or password
- **Never Jira or Trello.** Hosts under `atlassian.net` and `trello.com` are refused when the URL is saved and again before every delivery. An alert can never become a write to a synced system
- Loopback and link-local addresses are refused (`localhost`, `127.0.0.0/8`, `169.254.0.0/16`, `::1`), including the cloud metadata address `169.254.169.254`. The check reads the host as written in the URL; a DNS name that resolves to such an address is not detected
- Redirects are not followed, and a delivery times out after 10 seconds
- The URL is stored in a mode `0600` file. The API returns only its origin with the path masked, and logs name only the host

Addresses in private network ranges are accepted, so that a chat server on your own network can receive alerts. Only an administrator can set the URL.

### Write safety

The engine is built so that a bug, a misconfiguration or a compromised mapping cannot write outside one board and one project:

- one write path, the `WriteGate`, which re-reads the target and checks it against the allowlist before every write
- a configuration bound to exactly one board and one project, and to a registry of approved flows
- a per-field loop breaker and a per-cycle write cap that pause a flow
- holds for issues with a Jira security level
- no operation that deletes an issue, card, comment or attachment
- adoption planning and dry runs that can send `GET` requests only

Details: [docs/architecture.md](docs/architecture.md#write-safety-invariants).

### Container hardening

The provided Docker Compose setup runs the server as an unprivileged user (UID `10001`) with a read-only root file system, all capabilities dropped and `no-new-privileges`, and publishes the port on `127.0.0.1` only. See [docs/deployment.md](docs/deployment.md#docker-compose).

## Your part

- Serve the UI over HTTPS only, and set `JT_SYNC_PUBLIC_URL`
- Use a dedicated sync account in Jira and Trello with access to the synced projects and boards only ([docs/configuration.md](docs/configuration.md#use-a-dedicated-sync-account))
- Restrict access to the data directory and encrypt its backups
- Rotate API tokens at `/credentials` when a person with access leaves, and before they expire
- Keep `.env` out of version control
