---
title: Dates and types
description: Know what a column's declared type lets it do (date windows, totals, yes or no) and declare SQLite text dates as dates.
keywords: [date, datetime, timestamp, type, boolean, number, bigint, sqlite text date, time window, types]
---

Know what a column's declared type lets it do (date windows, totals, yes or no) and declare SQLite text dates as dates.

```ts title="examples/apps/lintel/dashboards.ts"
    metric('Rent collected', 'charge', {
      query: 'kind = rent and status = paid',
      over: 'due_on',
      measure: 'sum amount as collected',
      // Exact, as the strip's other figures are: one notation across a row of figures.
      better: 'up',
      // …
    }),
    // …
    chart('Rent charged and collected', 'charge', 'auto due_on, status', {
      query: 'kind = rent',
      over: 'due_on',
      measure: 'sum amount as rent',
      shape: 'stacked',
      // …
    }),
```

See it in the sample (`examples/apps/lintel/dashboards.ts:22`); [Sample Apps](/docs/examples/) says how to run Lintel. `due_on` is declared `DATE`, so it is a date.

![Lintel's Today over the last 90 days: Rent collected against the prior 90 days with its trend, and rent charged and collected by week, bucketed by the window.](../../../assets/data/dates.webp)

## What you'll see

- A date column grouped by `day`, `week` or `month` (or `auto`, which picks the unit from the window), narrowed by a window (`over`), and offered date presets in filters (`last 7 days`, `next 90 days`).
- Numbers summed in totals and measures, and a yes/no column drawn as a check or a cross.
- Each column's kind in `mistri-schema.d.ts` under `Columns`, so query strings are typed as you write them: `'due_on = last 6 months'` passes, and a date phrase on a column that is not a date is an error at the string.

## When to use it, and when not

- Use the column's own type: declare `DATE`, `TIMESTAMP` or `timestamptz` for dates and `boolean` for flags. The kind comes from the declared type, never from the values stored.
- Use `types` on a resource only on SQLite, for a `TEXT` column of ISO dates you cannot rebuild the table to retype.
- Use a database view with a cast instead on PostgreSQL, which refuses `types` because the column's type already says it.

## Options

The declared type is matched as text, first rule first:

| Kind | The declared type contains | Examples |
| --- | --- | --- |
| boolean | `bool`, or an integer a `CHECK (flag IN (0, 1))` pins | `boolean`, `INTEGER CHECK (auto_renew IN (0, 1))` |
| number | `int`, `serial`, `numeric`, `decimal`, `real`, `double`, `float`, `money` | `bigint`, `numeric(12,2)`, `real` |
| date | `date` or `time` | `DATE`, `TIMESTAMP`, `timestamptz`, `DATETIME` |
| text | `char`, `text`, `uuid`, `json`, `enum`, `clob` | `varchar(80)`, `uuid`, `jsonb` |
| other | anything else, or nothing | `bytea`, `interval`, a PostgreSQL enum (its labels are a [vocabulary](/docs/vocabularies/)) |

On SQLite, `resources: { work_order: { types: { due_on: 'date', closed_at: 'datetime' } } }` makes the App read the column as a date. Its values must be ISO (`2026-09-24`, `2026-09-24 14:30:00`); anything else matches no window and groups as empty.

**Large numbers:** PostgreSQL `bigint`, `numeric` and `money`, and any integer past 2^53 arrive as strings, shown as written and never rounded. For view numeric rollups (`COUNT`, `SUM`, `AVG`) and computed number columns, PostgreSQL `bigint` and `numeric` values are coerced to JS `number` when within the safe integer or finite decimal range (leaving unsafe integers past 2^53 as strings). The generated `Rows` type says `string` (or `number | string`) for them, so a command handler converts on purpose. Every key: [resources reference](/docs/dsl-resources/).

**Cross-dialect timestamps (`string | Date`):** SQLite stores timestamps as ISO-8601 strings, while PostgreSQL's `pg` driver returns `TIMESTAMP` and `timestamptz` columns as JS `Date` instances inside command handlers, jobs, and page loaders. Code that targets both SQLite and PostgreSQL should normalize timestamp values as `string | Date` (for example `value instanceof Date ? value.toISOString() : String(value)` or `value instanceof Date ? value.getTime() : Date.parse(value)`).

**Said from today, or as the day:** plain `DATE` columns (and bare `YYYY-MM-DD` values) always render as absolute dates in App mode and never shift with a zone; only timestamp and datetime values use relative near-day labels ("yesterday", "in 3 days") and the date beyond that. A moment still to come keeps its time however near ("in 2 days, 9:30 AM"); one gone by keeps it for yesterday and today. Past two weeks a moment is the day by its weekday, with the year only when it is another one ("Tue, Nov 17, 9:30 AM"). `format: 'time'` on a moment says its time of day alone, for a list that is all one day. `display: { paid_on: { format: 'date' } }` always says the day, the same on any day and for any reader; `format: 'datetime'` says a moment with its time and zone, in the rule's `timezone` or else `ui.timezone`; on a screen the zone's name is left off for a reader whose own clock is that zone. A [document](/docs/documents/) says every date as the day, whatever its rule. Moments shown together that are all of today say their time alone ("9:30 AM" down a column, a worklist or a related list), since the page already says which day; one of another day and each keeps its day. An authored `format: 'date'` or `'time'` is left as written.

**`now` and `today`, or `ctx.now()`:** in a declaration (an action's `set`, a field's or a machine's `default`, a New form's `auto`) write the words `now` and `today`. They are stamps, not values: the server works them out inside the write, in `ui.timezone`, so a request cannot choose them. In a command handler write `ctx.now()` and `ctx.today()` (`handle({ db, now, today })` takes them off the context): the same clock as a `Date` and a `YYYY-MM-DD` day, for code that computes with them, such as a due date `n` days on. `ctx.timezone` is the zone `today()` counts in, for code that says a moment to a person, as a reminder's text does. `now()` is always the instant, the same for every reader. `today()` and `timezone` take the tenant's zone in a tenant App whose `ui.timezone` names a column, then the App's `ui.timezone`, then UTC, so two tenants at the same instant can have different days. A [page loader](/docs/custom-components/) has the same three. Code the handler or loader calls that is not handed `ctx` reads the same zone with `currentZone()` from `@mistriwork/mistri/commands`: a helper, a command's `lookup`, and a tenant policy's `resolveRows` (where the zone is the profile's `tenant.<column>`, else the App's) all see the running tenant's zone, and outside any of them it is UTC. A channel message (`send('sms', …)`) that names no `timezone` is held through the running tenant's own quiet-hours night where `ui.timezone` names a column of it. A notice title's `{at, date}` argument is said in that zone too; a `DATE` value there stays its own day.

## Common mistakes

- `[not-a-date]`, or `"created_at" is TEXT, so the time window cannot narrow by it` → declare the column a date type, or on SQLite add `types: { created_at: 'date' }`.
- A SQLite `INTEGER` of epoch seconds treated as a number → store ISO text and declare it with `types`, or expose a view that converts it.
- An id shown as `9007199254740992` instead of its real value → it was run through `Number()` in your own code; keep it the string it arrives as.

## Related

- [Dashboards](/docs/dashboards/): windows, `over` and charts by day, week or month.
- [Query language](/docs/query/): the date phrases a query can say.
- [Lists](/docs/lists/): the calendar presentation, which needs a date column.
- [Display rules](/docs/vocabularies/): `format: 'relative'`, money and units.
