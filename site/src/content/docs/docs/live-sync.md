---
title: Live sync
description: Open pages follow what other people change, in place and quietly, without a reload and without ever changing a form under the person typing in it.
---

Open pages follow what other people change, in place and quietly, without a
reload and without ever changing a form under the person typing in it.

An App asks for it with one key, and is off without it:

```ts title="examples/apps/lintel/app.ts"
live: true,
// The records are Lintel's own; the carrier's tracking API is a second source, read-only, whose tables are named `carrier.…`.
sources: { lintel: { connection: 'lintel', default: true }, carrier: { connection: 'carrier' } },
resources,
```

See it in the sample (`examples/apps/lintel/app.ts:55`).

Provision the change store and every write the App serves (a Save, a
command, a job, an agent's) tells the pages that may read it:

```sh
mistri migrate stores up --db "$DATABASE_URL"
```

A table whose writes nobody needs to see as they happen (a log, a hot counter)
stays out with `live: false` on its resource: its writes are not filed, and a
page over it refreshes as before.

<figure class="tw-diagram">
  <svg viewBox="0 0 680 110" role="img" aria-label="Live sync dataflow from committed write to authorized SSE notice and scoped re-read">
    <rect x="8" y="20" width="150" height="70" rx="8" fill="none" stroke="var(--tw-line)" stroke-width="1.5" />
    <text x="83" y="49" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">Committed Write</text>
    <text x="83" y="69" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="11">Save · Command · Job</text>
    <line x1="158" y1="55" x2="188" y2="55" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <rect x="188" y="20" width="164" height="70" rx="8" fill="none" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <text x="270" y="49" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">Change Store / Bus</text>
    <text x="270" y="69" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="11">PG LISTEN · Redis · Local</text>
    <line x1="352" y1="55" x2="382" y2="55" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <rect x="382" y="20" width="136" height="70" rx="8" fill="none" stroke="var(--tw-line)" stroke-width="1.5" />
    <text x="450" y="49" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">SSE Notice</text>
    <text x="450" y="69" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="11">IDs only · policy-checked</text>
    <line x1="518" y1="55" x2="544" y2="55" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <rect x="544" y="20" width="128" height="70" rx="8" fill="none" stroke="var(--tw-line)" stroke-width="1.5" />
    <text x="608" y="49" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">Scoped Re-read</text>
    <text x="608" y="69" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="11">Never clobbers edits</text>
  </svg>
  <figcaption>Live sync broadcasts policy-filtered change notices only—pages re-fetch through their normal authorized read path.</figcaption>
</figure>

## What you'll see

- **A list, a count, a dashboard tile** is read again where it stands. A
  changed row is tinted for a moment, with no message.
- **A record being viewed** is read again, and the head says
  *Updated by Ana just now* (*Updated just now* where the history does not name
  a person the reader may see).
- **A record being edited** is never changed under the person. A notice says
  *Ana changed this ticket*, with **Review changes**, which lays their change
  beside the person's own, and **Keep editing**.
- **A list the person is working in** (a row selected, a menu open, the pointer
  over the rows, scrolled or paged on) holds still behind *3 updates · Show*,
  and shows them on click or two seconds after the person stops.
- **A hidden tab** lets its stream go after 30 seconds and reads once when it
  is shown again.
- **A page just opened** is told of what changed while it was opening, so a
  save made between its first read and its stream is drawn too.
- **A page under a stream of changes** lets the read already out finish and
  reads once more after it, never more, so a busy table cannot keep a page
  from drawing.

## What the stream carries

The stream carries which records changed, filtered by the reader's own grants
(a table or column they cannot read, a row outside their policy, are never
mentioned; in a tenant App, nothing of another tenant), and never a value
([what each kind of App can do](/docs/row-access/#what-each-kind-of-app-can-do)). The page asks again through the same reads it
always used, so every rule those reads have still applies.

A dashboard takes no `refresh`. Under live sync it follows changes,
and re-reads what depends on the time (`last 30 days`, `today`) each minute,
as it does every read of a table that stays out with `live: false`; without
it, it re-reads all its reads each minute while the tab is visible.
`--no-live` turns live sync off for every App, even one that asks; a
database without the store serves as before. Changes made outside mistri
are not seen yet. Behind a load balancer with a [cache service](/docs/services/#the-cache-kind-cache),
committed changes wake other pods over Valkey Pub/Sub immediately (including
behind PgBouncer in transaction pooling mode). Each signed-in account may hold
up to 8 open live streams per process by default; set
`MISTRI_LIVE_MAX_STREAMS_PER_ACCOUNT` (1 to 2000) to raise or lower the cap.

## Collaborative presence & soft field locks

When multiple teammates open the same record, board card, or Sheet cell, Mistri's presence heartbeat (`/api/live/presence`) tracks each collaborator's `surface` (`record`, `board`, `sheet`, `draft`) and focused `activeField`:

- **Live presence & field-lock indicators:** The record header shows who is viewing or editing the record, and active fields surface soft lock badges (`RecordFieldLock`, `useActiveEditorField`, `useFieldLocks`) showing which teammate currently has focus on a field.
- **Non-clobbering remote merge:** When another collaborator saves while you are editing, `mergeRemoteRecordUpdate` silently refreshes untouched fields to the latest server values while preserving your dirty or currently focused field intact, surfacing a `RemoteMergeBanner` only for fields that genuinely collided.

<!-- no picture: a live refresh draws what the page already draws; the difference is that nobody asked for it. -->

## Common mistakes

- The startup log says live sync is off for want of the store → run
  `mistri migrate stores up` against the App's database once.
- A page does not follow a change made in `psql` or another program → only
  writes the App serves are filed; read the page again.
- A busy log table floods every open page → give its resource `live: false`.

## Related

- [Events and jobs](/docs/events-and-jobs/): a job's writes are filed like a person's.
- [Dashboards](/docs/dashboards/): what a tile reads again, and when.
- [Change your schema](/docs/change-your-schema/): the stores `migrate stores` keeps.
- [Row access](/docs/row-access/): the policy that filters what the stream mentions.
