---
title: Secrets and hidden columns
description: Keep a column, a credential or an environment variable out of every browser, and know which ways still hold without sign-in.
---

Keep a column, a credential or an environment variable out of every browser,
and know which ways still hold without sign-in.

```json
"hidden": { "staff": ["password_hash"], "*": ["*_token"] }
```

That entry, on a connection in `mistri.json`, cuts the columns from the browser, MCP and every App on it. The App can say the same of its own resource, and no reader of the dealers' desk then receives a car's `cost`, signed in or not (illustrative: no shipped example hides a column this way):

```ts
vehicle: { ...resources.vehicle, hidden: ['cost'] },
```

<!-- no picture: a hidden column is simply not there. -->

## What you'll see

- No `cost` in any list, record, export, search, history or App API answer; a filter or sort that names it is refused as naming a column that is not there.
- `show: ['cost']` failing the typecheck: the generated types list the column under `Hidden`, while a command's `Rows` still has it.

## When to use it, and when not

- Use `hidden` for a column no reader of the App may have; it holds with sign-in or without, and no role re-grants it.
- Use a role's `fields` ([roles](/docs/roles/#columns-fields)) when some signed-in roles may read the column and others may not.
- Use a database role without `SELECT` on the column when nothing that holds the connection may read it: the strongest answer.

## Options

| Way | Without sign-in | What it does |
| --- | --- | --- |
| A database role without `SELECT` on the column | Holds | The column never reaches the server |
| A view without it, its table out of reach (no `SELECT`, or `"schemas"` naming only the views') | Holds | A view alone hides nothing while its table is readable |
| A separate SQLite file | Holds | SQLite has no roles: every table in a file is readable |
| Leaving the table out of `resources` | Holds | The App does not serve it; the standalone browser still reads it |
| `hidden: [...]` on the resource | Holds | Cut from every answer; raw SQL refused; history redacts it. Never the key, `address` or a `search` field |
| `"hidden": { "staff": ["password_hash"], "*": ["*_token"] }` on the connection | Holds | The same cut for the browser, MCP and every App on it; raw SQL and deletes on such a table are refused |
| `fields: { read }` on the resource or a role | Needs `auth` and `roles` | A column ceiling for signed-in roles |
| `display: { x: { masked: true } }` | Hides nothing | Draws a placeholder; the value still reaches the browser |
| `show`, a page's fields, `nav` | Hides nothing | Only decides what is drawn |

`audit: { redact: ['ssn'] }` does not hide a column either: it keeps the value out of the write trails (a keyed hash instead) and out of `history()`.

### Credentials, sealing keys and the App's environment

Connection URLs, service tokens and an identity provider's `clientSecret` live in `mistri.json` as `${VARIABLE}` references read from the server's environment; an unset one is an error, and none reaches an App or a browser. `app.ts` runs in a worker with no environment, because whatever it builds from a value is sent to every browser. `mistri.json` passes the names it lists: `{ "apps": [{ "dir": "apps/ops", "env": ["REGION", { "name": "MAP_KEY", "secret": true }] }] }`. A name that reads like a credential (`PASS`, `SECRET`, `TOKEN`, `KEY`, `DATABASE_URL`, `PG…`) is refused unless written with `"secret": true`, and each name is a line of `authority.lock`. Server-only modules (`--commands`, `--jobs`, `--policy`) run with the server's environment and never reach the browser.

Server-side sealing keys (32+ random bytes each, separate from `BETTER_AUTH_SECRET`) also stay in the process environment only: `MISTRI_SECRETS_KEY` seals stored integration credentials, forwarded OIDC user tokens and ephemeral `{words.…}` notification content (AES-256-GCM); `MISTRI_FORM_KEY` signs public door tickets, capability link tokens and keyed public form input hashes; `MISTRI_AUDIT_KEY` HMAC-chains a tenant App's support audit store ([the audit key](/docs/build-and-deploy/#the-audit-key)); and `MISTRI_CACHE_KEY` seals sensitive shared L2 cache entries (AES-256-GCM; falls back to `BETTER_AUTH_SECRET`).

To rotate `MISTRI_SECRETS_KEY` or `MISTRI_FORM_KEY` without downtime, set the new 32+ byte key as the primary variable and place the retired key (or a comma-separated list of up to 8 retired keys, each 32+ bytes) in `MISTRI_SECRETS_KEY_PREVIOUS` or `MISTRI_FORM_KEY_PREVIOUS`. New writes, seals, tickets and link tokens always use the primary key while existing rows, open forms and active links continue to open or verify against the retired keys. For stored integration secrets and delegated OIDC tokens, run `mistri secrets rotate --app <dir> --dry-run` followed by `mistri secrets rotate --app <dir>` (or call `rotateIntegrationSecrets` / `rotateDelegatedTokens` from `@mistriwork/mistri/maintenance`) to re-seal every row under the new primary key, then remove the `*_PREVIOUS` variable once the rotation window has passed.

## Common mistakes

- `[needs-auth]`: `fields` in an App without sign-in → use `hidden`, or the database's privileges.
- `[env-not-passed]`: the App reads a variable its config does not pass → list it in `apps[].env`, with `"secret": true` if it is one.
- A masked value is still in the page's data → mask only for the screen; use `hidden` or a role's `fields` to withhold it.

## Related

- [Roles and field access](/docs/roles/): who reads what, by default and by grant.
- [Resources and fields](/docs/access-model/): declared resources and `access`.
- [Reload and restart](/docs/reload-and-restart/): a change to `env` needs a restart.
