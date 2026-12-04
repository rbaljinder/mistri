---
title: Connections and services
description: Name your databases in mistri.json, then add the optional cache, webhook and email services a deployment uses.
---

Name your databases in mistri.json, then add the optional cache, webhook and email services a deployment uses.

```json title="mistri.json"
{
  "connections": [
    { "name": "crm", "url": "${DATABASE_URL}", "writable": true, "pool": { "read": 8 } },
    { "name": "shared", "kind": "cache", "url": "valkeys://cache.internal:6379",
      "auth": { "password": "${VALKEY_PASSWORD}" } },
    { "name": "mail", "kind": "email", "url": "smtps://smtp.example.com:465",
      "from": "CRM <no-reply@example.com>",
      "auth": { "username": "${SMTP_USER}", "password": "${SMTP_PASSWORD}" } }
  ],
  "apps": [{ "dir": "./crm-app", "env": ["REGION"] }]
}
```

```sh
DATABASE_URL=postgres://crm_app@db.internal/crm npx @mistriwork/mistri --config mistri.json
```

<!-- no picture: configuration; the running App looks the same with or without a service. -->

## What you'll see

- Each database is opened when it is first used, not at start.
- An unset `${VAR}` is refused, naming the variable, so a missing secret never becomes an empty password.
- A start with no services runs the same; each adds a capability, never a source of truth.

## When to use it

- Use a config file as soon as there is a password, a second database or an App to serve: it keeps credentials out of the command line.
- Use `--db postgres://…` (or `DATABASE_URL`) instead for one database you are only looking at.
- Use a [suite file](/docs/suites/) instead when several Apps each need their own connections and secrets in one process.

## Connections

Without `--config`, mistri reads `mistri.json` in the working directory, then `~/.config/mistri/connections.json`. A database connection takes:

| Key | Does | Default |
| --- | --- | --- |
| `name`, `url` | What the browser and Apps call it; `postgres://` or `sqlite:<path>`, usually `${DATABASE_URL}` | required |
| `writable` | Allows writes, checked in every route and tool that writes. Connect as a database role that may write | `false` |
| `pool` | `{ "read": n, "write": m }`, 1 to 64, PostgreSQL ([pools](/docs/performance/#postgresql-pools)) | 4 and 4 |
| `replicas` | Read replicas' URLs, PostgreSQL, up to 8: lists, dashboards and exports read them ([replicas](/docs/performance/#read-replicas)) | none |
| `schemas` | PostgreSQL schemas to read | every user schema |
| `hidden` | Columns never served: `{ "staff": ["password_hash"], "*": ["*_token"] }` ([secrets](/docs/secrets/)) | none |
| `rows` | `false` serves the shape only, never a row | `true` |
| `migrations` | `{ "dir": "./migrations" }` for [`mistri migrate`](/docs/change-your-schema/) | none |

Beside `connections`, the file may list `apps` (a directory, or `{ "dir", "env" }` naming the environment variables that App may read), `mount`, `basePath` ([where an App is served](/docs/build-and-deploy/#where-an-app-is-served)) and `analytics` ([behavior analytics](/docs/analytics/)). The file is read once, at start; a change waits for a [restart](/docs/reload-and-restart/).

## HTTP APIs (`"kind": "http"`)

A read-only OpenAPI source bound into an App alongside databases (`sources` in `app.ts`):

```json
{ "name": "upstream", "kind": "http", "url": "https://api.upstream.example/v1/",
  "description": "upstream.http.json", "forwardUserBearer": "workforce" }
```

| Key | Does | Default |
| --- | --- | --- |
| `name`, `url`, `description` | Connection name, `https://` base URL, and description file (drafted by `--from-openapi`) or inline description | required |
| `auth` | Shared service credential: `{ "bearer": "${TOKEN}" }` or `{ "header": "x-api-key", "value": "${KEY}" }` | none |
| `forwardUserBearer` | Forward the signed-in caller's delegated OIDC bearer token: `"<oidc-provider>"` or `true` (active forwardable provider) | off |
| `cache` | `{ "ttl": 60 }` — cache 2xx GET responses for 1 to 86,400 seconds (bypassed when `forwardUserBearer` is set) | off |
| `insecure`, `allowLinkLocal` | Allow plain `http://` on a trusted network, or link-local addresses | `false` |

With `forwardUserBearer`, the target `"kind": "oidc"` provider must set `"forwardTokens": true` ([identity providers](/docs/identity-providers/)). Every outbound request carries `Authorization: Bearer <token>` (auto-refreshed on the server), automatically bypasses the shared response cache and cursor walks so responses never leak across users, and refuses anonymous or tokenless requests with `401`.

## The cache (`"kind": "cache"`)

A Valkey server (or Redis) every instance of a deployment shares. It holds cached answers for an HTTP connection with `"cache": { "ttl": 60 }`, and the rate-limit windows of public forms, sign-in lockouts and the sign-in routes' request budget, so instances behind a load balancer spend one budget. When configured alongside a 32+ byte sealing key (`MISTRI_CACHE_KEY`, falling back to `BETTER_AUTH_SECRET`), it also serves as an AES-256-GCM sealed L2 cache and Pub/Sub bus across pods — sharing attested PostgreSQL catalog snapshots, feature-flag snapshots, auth sessions, tenant admissions and tab contexts, tenant branding/hosts, and `live.wake` / `jobs.wake` notifications without polling lag behind PgBouncer (`pooler: "transaction"`). Business records are never cached.

`url` is `valkeys://host:6379` (TLS) or `valkey://`; `rediss://` and `redis://` too, and `/2` picks a database. `auth` takes `password` and, for an ACL user, `username`. Plain `valkey://` needs `"insecure": true`. When the cache does not answer, reads miss, L1 flushes on reconnect, and rate limits fall back to the process's own count, said on stderr at most once a minute.

## Search

A `contains` filter (the list's search box, a reference picker, the palette) runs on the database. Search engines are not services: providers are separate packs plugged in through `@mistriwork/mistri/search` or `createHandler({ search })`. Until one is plugged in, an App that declares `search` is refused at startup — except through the built-in connection `memory`, which searches an in-memory index in the server process (lost on restart until the next reindex, and suited to moderate tables, not a large catalog). A `"kind": "search"` entry is refused.

The packs are `@mistriwork/search-sqlite` (SQLite FTS5 in one file beside the deployment, on Node's built-in `node:sqlite` — no external engine, and the index survives a restart), `@mistriwork/search-postgres` (Postgres tsvector tables, GIN-indexed, in the deployment's own database — no external engine, and the index survives a restart) and `@mistriwork/search-typesense` (a dedicated Typesense engine over core egress). A deployment passes one to `createHandler({ search: sqliteSearch([{ name: 'fts', file: './search.db' }]) })`, `createHandler({ search: postgresSearch([{ name: 'pgsearch', url: '${DATABASE_URL}' }]) })`, or `createHandler({ search: typesenseSearch([{ name: 'catalog', url: '${TYPESENSE_URL}', auth: { apiKey: '${TYPESENSE_API_KEY}' } }]) })` (or plugs it into a `Registry` with `plugSearch` from `@mistriwork/mistri/search`), and an App names the connection in its resource:

```ts
resources: { ticket: { search: { connection: 'fts', fields: ['subject', 'requester.name'] } } }
```

Search is an index, never a source of truth: it holds a copy of the declared fields under the record's key and answers keys, and the rows are re-read from the database under the reader's grants. `mistri --reindex` fills the index from the database; the App's writes keep it in step after that. The Postgres pack's tests are Postgres-gated, so a live Postgres run in CI is what proves them.

## Webhooks (`"kind": "webhook"`)

Where a command's [effects](/docs/commands/#starting-values-other-sources-webhooks) go after it commits. `url` is https (plain http only to loopback); redirects and link-local addresses are refused. `auth` is `{ "bearer": "${TOKEN}" }`, `{ "header": "x-signature", "value": "${SECRET}" }`, or HMAC-SHA256 signing over the exact JSON wire bytes (`t=<unix-sec>.<body>`): `{ "hmac": "${WEBHOOK_SECRET}", "previousHmac": "${PREV_SECRET}" }` (emitting `x-mistri-signature-256` and `x-mistri-timestamp`, customizable via `header` / `timestampHeader`, with dual-secret rotation).

Each delivery is a JSON `POST` with an `Idempotency-Key` that is the same on every attempt; deduplicate by it. A 2xx is delivered; anything else is retried with backoff (1 s doubling to five minutes, eight attempts), then waits for an operator ([redrive](/docs/observe/#failed-jobs-and-deliveries)). Provision the delivery store once, with the server stopped: `provisionStores({ postgres: url }, { app: { id, commands } })` from `@mistriwork/mistri/maintenance`.

## Email (`"kind": "email"`)

The one service mail goes through: `smtps://` (or `smtp://` with STARTTLS), `from`, and `auth`; or `log:` to write each message to the log instead. What an App sends, and when: [email](/docs/email/). A tenant App's mail in and out adds `inbound`, `dkim`, `domains`, `links`, `spf` and `returnPath` ([tenant mail](/docs/tenant-mail/)).

## OAuth (`"kind": "oauth"`)

Lets a person signed in to an App give an agent a token of their own, through the browser, instead of asking the operator for one:

```json
{ "name": "agents", "kind": "oauth", "apps": ["lintel"], "roles": ["sales"] }
```

`apps` names the Apps it issues for; `roles` caps what a token may carry (absent: the App's `api.roles`); `redirectHosts` limits where a client may send people back. In a tenant App each token is one membership's, never a platform-realm role's. It needs an `api` declaration, a provisioned token store and an https address, and is not served in a suite. What a client sees: [the App API](/docs/app-api/#oauth-for-agents).

## Common mistakes

- `Connection references $SMTP_PASSWORD, which is not set` → export it, or set it in the container's environment; the file never holds the value.
- A credential written in the `url` → move it to `auth` as a `${VAR}`; `auth` values are never logged.
- Two instances each enforce their own rate limit → name a cache connection so they share one budget.

## Related

- [Build and deploy](/docs/build-and-deploy/): containers, load balancers and where an App is served.
- [Performance and pools](/docs/performance/): sizing `pool` against `max_connections`.
- [Secrets and hidden columns](/docs/secrets/): what `hidden` and `env` protect.
- [Identity providers](/docs/identity-providers/): the `"kind": "oidc"` and [`"kind": "saml"`](/docs/saml/) connections, and [`"kind": "scim"` provisioning](/docs/scim/).
- [App API](/docs/app-api/#oauth-for-agents): the `"kind": "oauth"` authorization server, as an agent meets it.
