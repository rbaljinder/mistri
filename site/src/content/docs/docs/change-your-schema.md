---
title: Change your schema
description: Change the database with versioned SQL files, and see what the change breaks in the App before it runs.
keywords: [migrations, migrate, schema change, alter table, flyway, drift, baseline, ddl]
---

Change the database with versioned SQL files, and see what the change breaks in the App before it runs.

```sh
npx @mistriwork/mistri migrate new add_payoff_quote --app .   # writes migrations/V2__add_payoff_quote.sql
npx @mistriwork/mistri check --app . --pending                # the App against the schema to come
npx @mistriwork/mistri migrate up --app .                     # apply, regenerate the types, check
```

<!-- no picture: the change happens in a terminal; its output is quoted below. -->

## What you'll see

- `check --pending` applies the pending files to a scratch copy (`--pending-on <url>`: to a scratch database you name, such as a branch, where the role cannot create databases) and names what a dropped or renamed column breaks (`[unknown-column] view "tasks": "due" is not a column on task`), before anything changes.
- `migrate up` applies each file in its own transaction (a pending file with no statement in it, only comments, is refused by name: recorded, it would never run what is written into it later), makes the stores the App uses, rewrites `mistri-schema.d.ts`, and runs `check` (exit 4 when the App no longer fits, 5 when a store could not be made). It ends with the bootstrap plan and what it changed:

  ```text
  Bootstrap of "desk" (sqlite, desk.db)
    1 migrations     applied  V2__add_payoff_quote.sql
    2 stores         done     command journal, event store
    3 sign-in store  at start a SQLite file the first start makes (…/auth/desk.db)
    4 seed           —        the App's tables hold rows
    5 check          passed   the App fits the schema and the stores this run left
  Changed: 1 migration.
  ```

- `migrate status` lists applied, pending and drift, and whether the App's types are older than the database, and warns (as `plan()` does) when pending versioned migrations skip an integer version (for example `V1` to `V3`, skipping `V2`); with `--app .` it prints the same plan and changes nothing (`--json` prints it as data, and `validate --app .` exits 2 while a phase is pending).

## When to use it, and when not

- Use `mistri migrate` when the App's team owns the schema: forward-only `V2__name.sql` files, plus `R__views.sql` files that rerun whenever they change.
- Keep your existing tool when one already runs migrations; run `mistri check --app .` after it, which rewrites the types and checks the App.
- Use `migrate stores` instead for mistri's own tables (sign-in, history, inbox, jobs, workflows, a tenant App's tenant and sandbox stores): they move only through it, and serving never migrates them.

## Options

| Command | What it does |
| --- | --- |
| `new <name>` | The next `V` file (`--repeatable`: an `R__` one; `--number 0042`: that version, refused when a file already has it). |
| `up` | Applies what is pending (`--dry-run` prints the SQL). |
| `status` | Applied, pending, drift, version-gap warnings (`plan()`) and stale types. |
| `validate` | Exit 2 unless nothing is changed, missing, failed or pending and there is no drift. |
| `baseline` | Records an existing database as version 0; nothing in it changes. |
| `repair` | Removes failed entries, accepts changed files, marks missing ones deleted. |
| `stores status`, `stores up` | mistri's own stores, each step in its own transaction, safe to run twice (`--suite suite.json`). |

Files live in `migrations/` in the App, the connection's `"migrations"`, or `--migrations`. A run holds a lock (a PostgreSQL advisory lock, SQLite's write lock), so two deploys never migrate at once, and it owns only the schemas the App's sources use. On PostgreSQL, `--pending` copies the database with `CREATE DATABASE … TEMPLATE`, which needs `CREATEDB`; a `V3__index.sql.conf` saying `executeInTransaction=false` runs a file outside a transaction (`CREATE INDEX CONCURRENTLY`).

Names, checksums and the history layout are Flyway's. To take over from Flyway, name its table (`--history-table flyway_schema_history`); `--tool flyway` runs a command through an installed Flyway (on the `PATH`, or `MISTRI_FLYWAY`).

## Common mistakes

- `up`, `baseline` or `repair` says the connection "is not writable", or `up` refuses a database that has tables and no history → they write to the database, so a connection your config names needs `"writable": true` (without `--app`; `--dry-run` and a database named with `--db` are not asked); a database with tables and no history needs `migrate baseline` once, which changes nothing in it.
- `[pending-migration]` → a pending file failed on the scratch copy, or the files and their history disagree; fix the file, or `repair` after an edit you meant.
- `[schema-types-stale]` → someone changed the database outside migrations; `mistri check` rewrites the types, and `status` lists the drift until a migration settles it (`ADD COLUMN IF NOT EXISTS note`).
- Adding a value to a `CHECK (status IN (…))` list on SQLite means rebuilding the table, since SQLite cannot change a constraint in place → for a vocabulary that grows, keep the words in a small table (`status(code text primary key, label text)`) and point the column at it with a foreign key; a new word is then an `INSERT` in the next `V` file, on SQLite and PostgreSQL alike. Keep `CHECK` lists for values that never change.

## Related

- [Change the schema from schema.sql](/docs/schema-sql/): write the schema you want, and let a diff write the next file.
- [mistri check](/docs/check-codes/): every step and code `--pending` can print.
- [Build and deploy](/docs/build-and-deploy/): where `migrate up` sits in a deploy.
- [Sources](/docs/sources/): which schemas a run owns.
- [Reload and restart](/docs/reload-and-restart/): what a schema change needs from a running server.
