---
title: API credentials setup
summary: Dedicated sync accounts, Jira Cloud API tokens, Trello API keys and tokens, credential file format, and verification.
---

# API credentials

JT Sync stores one shared Jira/Trello credential pair that new flows copy, plus one pair per flow. The web UI writes them through `/setup` and `/credentials` (write-only); you can also manage the files directly.

## Use a dedicated sync account

Create one dedicated user in Jira and one in Trello (for example "Sync Bot") and generate tokens as that user so engine edits are clearly attributed, staff departures do not break sync, and permissions stay scoped to synced boards and projects only:

- **Jira:** access to synced projects only, with permission to browse, create, edit, transition, assign, and comment on issues.
- **Trello:** normal member of synced boards only (not a workspace admin).

## Jira Cloud API token

1. Sign in to Jira as the sync account and open <https://id.atlassian.com/manage-profile/security/api-tokens>.
2. Click **Create API token** (plain token, **not** "Create API token with scopes": scoped tokens use a different API host and do not work because JT Sync sends requests to your Jira site origin only).
3. Name the token (for example `jt-sync`), pick an expiry date, and copy it immediately.
4. Enter the account e-mail and token at `/setup` (step 2) or `/credentials`.

Atlassian tokens expire after at most one year. Rotate them at `/credentials` before expiry; flows using the shared credential automatically receive the new token and restart.

## Trello API key and token

1. Sign in to Trello as the sync account and open <https://trello.com/power-ups/admin>.
2. Create a Power-Up for your workspace (for example `JT Sync`; no iframe connector URL needed).
3. Open **API key**, generate a key, and copy the **API key**.
4. Follow the **Token** link next to the key, review permissions, click **Allow**, and copy the token.
5. Enter both values at `/setup` (step 3) or `/credentials`.

## Credential file format

When creating files manually under `<data dir>/config/shared/` or `<data dir>/config/flows/<flow>/`:

```sh
# jira.env (mode 0600 or 0640)
JIRA_EMAIL=sync-bot@example.com
JIRA_API_TOKEN=your-jira-api-token

# trello.env (mode 0600 or 0640)
TRELLO_API_KEY=your-trello-api-key
TRELLO_API_TOKEN=your-trello-api-token
```

Files must be regular files (no symlinks) with mode `0600` or `0640`. They are parsed as plain `NAME=value` lines and never evaluated by a shell.

## Verifying

`/setup` and `/credentials` verify tokens live against Jira and Trello before saving. From the command line:

```sh
node dist/sync/jt-sync.mjs whoami --config <path/to/config.json>
```
