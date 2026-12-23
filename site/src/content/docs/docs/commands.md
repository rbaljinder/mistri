---
title: Commands
description: Make a named server operation that checks the record, writes several tables in one transaction and answers a retry from its receipt.
---

Make a named server operation that checks the record, writes several tables in
one transaction and answers a retry from its receipt.

```ts title="examples/apps/lintel/commands/maintenance.ts"
export const scheduleVisit = defineCommand({
  // …
  input: {
    technician: field.reference('staff', { by: 'id', labelColumn: 'name', query: 'role = technician and active = true' }),
    visit_on: field.date(),
  },
  output: said,
  // …
  async handle({ db, record, now }, input) {
    // …
    if (input.visit_on < day(now)) refuse('A visit is booked for today or a day still to come.', { field: 'visit_on' });
    // …
    return { message: `Booked ${technician.name} for ${input.visit_on}.` };
  },
});
```

See it in the sample (`examples/apps/lintel/commands/maintenance.ts:107`).
The App names it as a machine verb (`scheduleVisit: 'scheduled'`) or in an action, `reply: action('Message the resident', { command: 'replyToResident' })`,
and never imports the module. The module is `commands.ts` beside `app.ts` (or
`--commands <file>`); its default export lists every command by id:
`export default defineCommands({ scheduleVisit, … })`.

![A Lintel repair, Smoke alarm chirping, with Schedule visit open: a technician picker and a visit date, Cancel and Schedule visit.](../../../assets/guide/commands.webp)

## What you'll see

- A **Schedule visit** button where the repair's machine lists the verb, opening a form built from its `input`: a technician picker and a date.
- A refusal in the reader's words beside the form (`refuse('A visit is booked for today…')`), with nothing written.
- On success the message the handler returned; the repair and the note on its conversation changed together, or neither did.

## When to use it, and when not

- Use a command when the change depends on current state, on who is acting, or on several writes that must agree, or when callers will retry it.
- Use a fixed [action](/docs/actions/) instead when the change is fixed values that any writer of the record may set.
- Use a [command form](/docs/command-forms/) for a command that creates records from a page of its own, and `targets: 'many'` for a queue's selection.

## Options

| Key                           | What it does                                                                                                                                                                                                                                                                                                                                                                          | Default   | Status |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------ |
| `source`, `target`            | The source it runs on, in one transaction, and the table of the record it acts on                                                                                                                                                                                                                                                                                                     | required  | Stable |
| `targets`                     | `'one'`, `'many'` (a selection) or `'none'` (a form's command, which inserts into `target`)                                                                                                                                                                                                                                                                                           | `'one'`   | Stable |
| `read`, `write`               | The tables it touches beyond the target; any other is a type error and refused at runtime                                                                                                                                                                                                                                                                                             | none      | Stable |
| `when`                        | A query-language condition on the target, checked in the transaction; it also places the button. It may read the target's rollups and computed columns (`'fulfillment_status = pending'`), and a balance built from a sum of its rows' computed column (`'balance > 0'`), read in the same transaction; it compares two values as a list does (`'qty < reorder_at'`, `'paid < owed'`) | none      | Stable |
| `input`                       | The fields its form asks, parsed by the same reader on the server                                                                                                                                                                                                                                                                                                                     | none      | Stable |
| `output`                      | The [shape](#output-shapes) of what `handle` returns; leave it out when it returns nothing                                                                                                                                                                                                                                                                                            | none      | Stable |
| `track`                       | What it keeps for a retry: `'none'`, `'receipts'` or `'audit'` ([below](#what-a-command-keeps))                                                                                                                                                                                                                                                                                       | by caller | Stable |
| `snapshot`                    | `true`: every read in the handler sees one moment, so a total and its rows agree while others write ([below](#sums-groups-and-pages))                                                                                                                                                                                                                                                 | off       | Stable |
| `lookup`, `effects`, `events` | Read another source first, post a webhook after commit, record [events](/docs/events-and-jobs/)                                                                                                                                                                                                                                                                                       | none      | Stable |
| `approval`                    | `'ai'`: a call no person made (a job, a decision, a workflow) waits as a [proposal](#when-an-ai-calls-it) a person approves                                                                                                                                                                                                                                                           | none      | Stable |

Commands run only on the server. `mistri check` writes
`mistri-commands.d.ts`, so a command name that does not exist, or one placed
on the wrong table, fails the typecheck, and `when` is checked against the
target's columns. The other keys (`validate`, `initial`, `audit`, `realm`,
`enabledBy`) are typed and documented in `@mistriwork/mistri/commands`.

## Inputs

Each input is required unless it says `optional: true`, and is labeled from
its key (`due_on` is "Due on") unless it says otherwise.

| Helper                                                     | Takes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `field.text()`, `field.textarea()`                         | `min`/`max` characters (`max` up to 65,536), `pattern` and its `message`, `case: 'upper' \| 'lower'`; `field.text({ as: 'scan' })` beside a Scan button where the browser reads codes with the camera, `field.text({ as: 'color' })` a `#rrggbb` color in the system's picker                                                                                                                                                                                                                                                                                                                                           |
| `field.email()`, `field.phone()`, `field.url()`            | text with that format                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `field.member()`                                           | a member of the tenant's team, as their account id (a `string`): the form offers the team's names (the narrow read [`useTeam()`](/docs/custom-components/#the-tenants-team) gives anyone on the team), and the server refuses, at the field, an id that is not an active member of the tenant the command runs in, whatever door sent it. A tenant App's signed-in input only, never in a group, and not where `auth.tenancy.team` is `false` (`[command-member]`)                                                                                                                                                      |
| `field.richText()`                                         | formatted text, stored as cleaned HTML; `min` characters of text and `max` of HTML (65,536 unsaid); `mentions: { from, by, labelColumn?, groups? }` (`groups` lets an @ name a team, and `groups.through` names the membership table); `images` (a file resource that keeps a picture as an attachment). The API and agents may send Markdown.                                                                                                                                                                                                                                                                          |
| `field.number()`, `field.int()`, `field.money()`, `field.date()` | `min`, `max`, `below`/`above` a sibling; `field.int()` is shorthand for `field.number({ integer: true })`; numbers also take `step` or `as: 'rating'` with `outOf` (3–10, 5 unsaid): stars, a whole number from 1; money also `minor` (the handler gets exact minor units) and `currency` |
| `field.datetime()`                                         | a date and a time of day, typed in the App's `ui.timezone`; the handler receives the UTC instant (`2026-10-12T13:30:00.000Z`), and the API or an agent sends ISO 8601 with its `Z` or offset (a time with none is refused). `min`, `max` (instants), `below`/`above` a sibling                                                                                                                                                                                                                                                                                                                                          |
| `field.time()`                                             | a time of day, `HH:MM` on a 24-hour clock, in the browser's time picker; `min`, `max` (times), `below`/`above` a sibling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `field.bool()`                                             | `accept: true` for a box that must be checked (consent, terms)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `field.choice(values)` / `field.choice({ options, … })`    | values (said as words: `wont_fix` is "Wont fix") or `{ value, label }`, passed as the first argument or inside `{ options, ... }` (same for `field.choices`); radios up to four, a listbox past that                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `field.choice({ from, labelColumn, by, sort })`            | one of a table's rows by its key (`by`, `id` unless said), shown by `labelColumn`, in that column's order unless `sort: { column, direction }` says one; `label` is the field's own title. `field.choices` takes the same. Read as the form opens and again as it is sent                                                                                                                                                                                                                                                                                                                                               |
| `field.reference(table, { by, labelColumn, query, tree })` | a picker that is also enforced server-side: `query` narrows what the form offers and is re-checked in the command's own transaction (rolling back with `invalid_input` if the handler tries to commit a row outside `query`, while still letting the handler throw its own domain refusal first). On a public form, it reads a resource `auth.public` opens, by columns the public reads (`[public-form-picker]`). `record.<column>` in `query` is the target's own value: `query: 'sales_order_id = record.id'` offers and accepts only this order's lines. `tree: 'parent_id'` names the table's own parent column: the picker opens on the rows with no parent, reads a branch as it opens, searches every level and says each match and the choice with its path |
| `field.group(fields, { repeat: { min, max } })`            | a section, or rows people add and remove (`max` is at most 50, and 10 on a public form)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `field.lines(from, { show, copy, query, min, max })`       | a record's lines as a lines grid: each line a row of `from` asking the columns in `show` (all required), money worked out beside it and summed as the subtotal. `copy: { unit_price: 'variant_id.price' }` shows a column filled from the referenced record, never sent; `query` narrows a reference's picker as in `field.reference`. The handler receives typed rows (`{ variant_id: number; quantity: number }[]`) and writes them, so `from` is in `write`; a refused line names its cell (`refuse(msg, { field: 'lines[1].quantity' })`). Never on a public form or in a group; it says `description`, not `help`. |
| `field.defined(from, { whose })`                           | questions kept as rows of `from` (columns `key`, `label`, `type`, and optionally `options`, `required`, `help`, `position`), asked as one section and answered as an object by key. `whose` is the column naming the target, so each record asks its own questions and those naming none. The server judges the answers against the rows it reads in the command's transaction; `from` is in `read`. Never on a public form or in a group.                                                                                                                                                                              |
| `field.files(from, { min, max, accept })`                  | files a person picks, drops or pastes, each sent as it is picked and held for the command (below); `from` is a file resource, in `write`. `min` (1 unsaid) to `max` (10 unsaid, 20 at most); `accept: 'image/*'` or a list of media types. The handler receives `{ name, type, size, data }[]` and stores each with `db.<from>.insertFile(file, values)`. In a group, each row's own (below).                                                                                                                                                                                                                           |
| `field.signature(from)`                                    | a signature drawn on a pad (or typed), held as a PNG like a file; the handler receives one `{ name, type, size, data }` to store with `insertFile`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

Every field takes `help` and a `default` it opens at: a literal, `today`
(a date), `now` (a datetime), `me` (a text field, the reader's email) or
`{ record: 'on_hand' }`, the target's own column, so a stock count opens at
what the shelf holds: `field.number({ default: { record: 'on_hand' } })`.
`{ record }` follows up to two references (`{ record: 'customer_id.default_rate' }`),
each to a table the command reads (`[command-when-path]`), read as the person
reads it, so a row they cannot see opens the field empty. In a tenant App,
`{ tenant: 'country' }` is a column of the tenant's profile listed in
`auth.tenancy.shared`. `me`, `{ record }` and `{ tenant }` fill a field of the
input itself; `{ record }` needs a command that targets one record, and a value
worked out from several is `initial()`'s. A pick another input makes can fill
it too, with `{ answer: 'choice.column' }` ([below](#a-choice-fills-other-inputs)).

A field with a literal `default` is not required of a caller: an input that
leaves it out takes the default, at every door (a row's button, a page's
`run(record, input)`, a test's `client.command`, a job, the App API, a public
form), so giving a command its first field with `field.bool({ default: false })`
breaks no caller that sends nothing. Only left out: a box a person emptied on
the form is still asked for, and `optional: true` beside a default keeps "left
empty is absent". A default the form works out (`today`, `now`, `me`,
`{ record }`, `{ tenant }`, `{ answer }`) is the form's to fill, so a caller
without the form still sends that field; so does one for a field whose `when`
reads the record.

A money field with `minor: true` hands the handler cents, and nothing else
does: `min`, `max` and `default` are in the currency's major unit
(`max: 50_000` is $50,000.00), and every caller gives the major amount as the
form does, `run(record, { amount: 255 })` or `'255.00'` for $255.00. A caller
that sends 25500 has said $25,500.00.

A field with `when` is asked only while its condition holds over the draft:
a bare name is another answer (`nickname: field.text({ when: 'joint = true' })`),
and on a command that targets one record `record.<column>` is that record's
value (`reason: field.text({ when: 'record.open_parts > 0' })`), through up to
two references as for a default (`when: 'record.customer_id.tax_exempt = false'`);
in a tenant App `tenant.<column>` is a shared profile column
(`vat_number: field.text({ when: "tenant.country = 'DE'" })`), on a public form
too: there it is the profile of the tenant its link's `?via=` or mapped host
places, and a form that places none (the platform's triage) does not ask the
field. A `field.choices` answer is a list, asked with `has`:
`when: 'services has cleaning'`, or `has (cleaning, repairs)` for any of them
(`check` refuses `has` on any other field, and a list compared with `=`). The browser is told
only whether those parts hold, never the values behind them. The form
draws it while the condition holds and then requires it; the server refuses
it sent while the condition does not hold, and requires it while it does.
Only a top-level field takes `when`. A top-level choice's option takes one too,
over the tenant alone (`{ value: 'gst', label: 'GST', when: "tenant.country = 'IN'" }`):
the form is served without the options the tenant's profile does not hold, and a
withheld value sent is refused as no choice. A draft field or `record.` there is a
load error naming the option. A command's `rules`
(`[{ must: 'confirm_email = email', message: 'The addresses differ.' }]`) are
checked at each step and again by the run, and may ask a list with `has` too.

### A choice fills other inputs

Picking a preset can put its usual values into the inputs beside it, for the
person to change. The input says where it starts from, as every starting value
is said, with `default: { answer: '<choice>.<name>' }`:

```ts
input: {
  treatment: field.choice({ from: 'treatment_type', labelColumn: 'name' }),
  minutes: field.number({ default: { answer: 'treatment.usual_minutes' } }),
  fee: field.money({ optional: true, default: { answer: 'treatment.usual_fee' } }),
  plan: field.choice([
    { value: 'basic', label: 'Basic', values: { seats: 5 } },
    { value: 'team', label: 'Team', values: { seats: 25 } },
  ]),
  seats: field.number({ default: { answer: 'plan.seats' } }),
},
```

`<name>` is a column of the table a `field.choice({ from })` reads, or a key of
the `values` a written option carries (scalars only). A pick fills each input
that has not been edited, filled by an earlier pick or not; one the person has
typed in is never written over. A form that opens with a pick already made
fills only what is still empty, and clearing the choice clears nothing. A row
that holds nothing in the column fills nothing. The choice is another input of
the same input, group or line (a line's choice fills that line only), and no
input filled this way is another's source. The load refuses a source that is
not such a choice, a column the table lacks, a key no option carries and a
sensitive input. The form reads the column with the choice's rows, as the
person reads them; on a public form a column `auth.public` does not open is a
load error (`[public-form-picker]`), since a visitor is served it with the rows.
What is sent is checked as typed.

### Files and a signature

```ts
input: {
  vehicle_id: field.reference('vehicle', { by: 'id', labelColumn: 'plate' }),
  photos: field.files('repair_photo', { max: 5, accept: 'image/*' }),
  signature: field.signature('signature_file'),
},
write: ['repair', 'repair_photo', 'signature_file'],
async handler({ input, db }) {
  const repair = await db.repair.insert({ vehicle_id: input.vehicle_id });
  for (const photo of input.photos) await db.repair_photo.insertFile(photo, { repair_id: repair.id });
  await db.signature_file.insertFile(input.signature, { repair_id: repair.id });
},
```

A form cannot carry a file in its input, so each one is sent as it is picked
(`POST /api/commands/files`, or a public form's `/api/forms/<key>/files`)
and held for the person who sent it, this command and this field. The server
holds it under the grant that runs the command, to the resource's `maxBytes`
(413) and `accept` (415). It answers an id, and the input sends the ids.
The body of that request is `{ command, field, file: { name, type, data } }`, `data` the
file's bytes in base64, with the App's selector in the query (`?app=<id>`) on a
server that serves several; the answer is `{ id, name, type, size }`. A public
form's door takes the same body, naming no `command`. In a test,
`client.holdFile(command, field, file)` (from `@mistriwork/mistri/testing`) sends it as the
form does and answers a result: `{ ok: true, value: { id } }`, and the input names
`[held.value.id]`. The command takes the files in its own transaction:

- An id is random and used once. Another person, another command, another
  field or a second run cannot take it.
- A refused or rolled-back command takes none, and its rows are not written.
  The files stay held for the person to send again.
- A file the handler does not store with `insertFile` refuses the run
  (`invalid_result`).
- A held file expires after a day (a public form's after an hour), and the
  retention job removes it.

A file field may sit in a group, and in a repeating group each row has its own:
a file and the inputs that go with it.

```ts
input: {
  attachments: field.group(
    { file: field.files('attachment', { max: 1 }), label: field.text({ max: 80 }) },
    { repeat: { min: 1, max: 10 } },
  ),
},
write: ['attachment'],
async handler({ input, db }) {
  for (const row of input.attachments) await db.attachment.insertFile(row.file[0], { label: row.label });
},
```

A row's file is held for the field's path, rows named by `[]`:
`{ command, field: 'attachments[].file', file }`, and the row names its ids
(`{ attachments: [{ file: [id], label: 'Floor plan' }] }`). The hold is the field's whatever row it lands in, so
adding, removing or reordering rows loses none, and a file held for another
field or path is refused at the row that names it (`attachments[1].file`). Each
row's field keeps its own `min`, `max` and `accept`; the count and size a
person may hold at once are across the whole submission. A signature stays a
field of the input itself.

A public form holds files only for a field its command declares, and only for the
visitor's own browser, by a cookie the first file sets. Ten files and 25 MB
for each visitor, 50 MB a day from one client address, 10 MB a file and 256 MB
across every visitor, within the form's own rate limit. A file nobody submits
is kept an hour. Where the form asks its human check on submit, it asks it of
each file too (the `x-mistri-challenge` header). Under a row policy a `publicForms` form holds them too,
in the form's fixed destination, never one the request names. In a tenant App
the file is held in the place its address names, and counted there: a form
takes it for a submission placed in that tenant (or in the platform's triage)
and for no other, and one tenant's visitors never spend another's share. A form
saved on every step takes no files, and neither does a placed form under a row
policy; signed-in commands take `field.files` and `field.signature` in plain, row-policy,
and tenant Apps (staged in the command journal per signed-in actor, and in a tenant App
held in the member's tenant for that account alone)
([what each kind of App can do](/docs/row-access/#what-each-kind-of-app-can-do)).

A refusal names its field by path
(`vehicles[1].stock`) and never echoes the value. Limits: 32 fields in one
declaration, 128 in all, groups two deep, 50 rows a repeat or a lines field (a `repeat.max` above 50 fails to load; a longer list is sent in batches).

## The handler

`handle(context, input)` runs in one transaction on its source. Before it
runs, a missing target is `not_found`, one at another revision
`stale_record`, and one failing `when` `ineligible_state`, said as the part
that failed in the App's words for its column (`Balance is $108.99; needs ≤
$0.00`), with the value only to a person who may read that column. A role
without the grant is told so: `Your role has no grant for "Refund".` A handler may
remove its own target (Unrelate, Remove): the row is judged against the
reader's rows as it is removed, and is not looked for after.

A command that only adds child rows to its target (a note, a comment, an
attachment) can say so: `appendOnly: true`, with the tables in `write`. It is
then not refused as `stale_record` for a change it never touched; the check
waits for its first write to the target, and is decided from the revision the
command read, so a trigger or digest column its own insert moved cannot refuse
it. A record other people keep editing still takes a note, and the same command
renaming the record is refused if it moved. Every command that does not declare
it is refused before the handler, as above. A form that prefilled values from
the record (`initial`) and a verb of a machine keep the check before the handler
either way. Because the refusal can come after the handler has started, a
`fetch` or `decide()` in a declared command's `lookup` or handler has already
run when the stale refusal is raised; keep those free of effects or leave the
declaration off.

| Context                                                                   | What                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `record`, `records`                                                       | The target as this transaction reads it; every target, in request order, for `targets: 'many'`                                                                                                                                                                                                                                                                             |
| `db.<table>`                                                              | The footprint, typed from `Rows`: `get`, `find`, `where(…).orderBy().limit()`, `segment(name)`, `count(where)` on the table itself (a query counts with `aggregate({ n: count() })`), [sums, groups and pages](#sums-groups-and-pages), `insert`, `update(row, changes)` (passing a `row` that lacks a column named in `changes` returns 400 `invalid_input`), `claim(row, { where, set })` (atomic compare-and-swap update returning the updated row or `null` when `where` no longer holds), `remove(row)`, [`insertMany(rows)` and `updateWhere(where, changes)`](#many-rows-at-once); on a file resource, `insertFile({ name, type, data }, values)` and `readFile(row)` |
| `files`                                                                   | The files a delivery brought, `[{ name, type, size, data }]`: a tenant's received mail, an inbound endpoint's `files`                                                                                                                                                                                                                                                      |
| `actor`                                                                   | The verified principal: `id`, `roles`, and for an account `email` and `name` (each absent where the sign-in store has none); `kind` is `'public'` or `'service'` for a public form or a job                                                                                                                                                                                                                               |
| `tenant` | In a tenant App, the tenant profile columns `auth.tenancy.shared` lists, read once for the request: `ctx.tenant.plan`, `ctx.tenant.country` (null where the row has none). Absent off a tenant App |
| `tenantId` | In a tenant App, the current tenant's id (`string`), available in both `lookup` and `handle` contexts (absent off a tenant App or on a platform command) |
| `door`                                                                    | Where the request came in: `'ui'` (a screen or a form), `'api'` (the App API), `'mcp'` (App MCP), `'job'` or `'workflow'`. The host says it, never the request                                                                                                                                                                                                             |
| `now()`, `today()`, `timezone`, `nextNumber(name, { per, start, after })` | The server clock; the day it falls on in `timezone` (`YYYY-MM-DD`); that zone, `ui.timezone` or in a tenant App the running tenant's own (`UTC` without one); the next number of a sequence, taken in this transaction. `after` is the highest number rows already hold (a seed's): the number taken is past it                                                            |

A `where` is an object (`{ status: 'available' }`), the query language, or a
tagged template whose values are always quoted:
``db.vehicle.where`make = ${input.make}` ``. The object form takes the page-side operators too: `{ day: { gte: from, lte: to }, name: { contains: 'a' } }` (`gt`, `gte`, `lt`, `lte`, `contains`, `startsWith`, `endsWith`, `not`).
More than 1,000 rows without
`.limit` is refused. Ids past 2^53 arrive as strings; never pass one through
`Number()`.
`get(key)` refuses `not_found` for a key that does not exist and for a row the
reader may not see (another tenant's, or outside a row scope) alike, in the same
words; a handler that answers a wrong key with its own refusal should read with
`where` or `find`, which return nothing for both, so every caller gets one answer.
A handler's `where` reads that table's own columns, and `any`/`no` over a child table the command declares in `read` or `write` (``db.invoice.where`any line where qty > 5` ``); a child it does not declare is refused, and so is a reference path in the language (the object form takes one, below). [Where the query language works](/docs/query/#where-the-query-language-works) lists what each place reads.
To filter by another table's columns, test a column against that table's rows in the object form: `db.invoice.where({ customer_id: { in: { from: 'customer', where: { region: 'west' } } } })` reads `customer_id IN (SELECT id FROM customer WHERE region = 'west')`, and a path through the reference says the same from the row's side: `db.invoice.where({ 'customer_id.region': 'west' })`. A path crosses one reference, and two paths through one reference are judged on the same row. It works in `where`, `find`, `count` and `updateWhere`, in a handler, a policy and a loader. `from` must be a table the command declares in `read` or `write`, and that table must have a key of one column, which is what the subquery selects. Its rows are read as a direct read of that table is, under the same tenant, row policy and grant, so a customer the reader cannot see matches no invoice. Its `where` names that table's own columns, one level deep: an `in` inside it is refused by name. A lookup and an API resource refuse it.

A handler's or a loader's `where` also names the table's [computed columns](/docs/dsl-resources/#computed-columns), in either form: `db.task.where('is_overdue = true')`, `db.task.count({ days_open: { gt: 30 } })`. It compares what a list shows, with `today` and `now` the read's, and is held to the reader's grant on every column the expression reads. It works in `where`, `find`, `count`, the sums and `updateWhere`. A computed column that reads through a reference, a rollup or `me` is refused by name, and so are a sort by one, one compared with another column, and one inside `any`. A `when` in the object form refuses one, as it refuses a path.

`db.<table>.segment(name)` reads one of the resource's [segments](/docs/query/#where-the-query-language-works) by its name, so a rule said once on the resource (`segments: { open: 'status = open' }`) is not said again in a handler: `await db.ticket.segment('open').where({ owner }).orderBy('due_on').limit(20)`. It is the segment's conditions written out as the language writes them, through the same transaction, grants and row scope as any other read here, and it chains with `.where(…)` (both must hold), `.orderBy`, `.limit`, sums and pages. A segment is read as a `where` is: it may name the table's own columns, other segments and `any`/`no` over a declared child, and one that names a rollup, a computed column, a reference path or `me` is refused at the call, naming the segment. A name the resource does not have is refused with the names it has, and a table the handler does not declare has no handle to ask. A page's [loader](/docs/custom-components/#free-form-pages) reads a segment the same way, so a board's list and a dashboard's figure over it are one rule.

`insert` and `update` take `{ words }` as a last argument: values the write's
notifications say (`{words.code}` in a [notify title](/docs/email/#a-writes-own-words)) and the
database never holds, such as a one-time code: `await db.sign_in.insert({ person_email }, { words: { code } })`.
A write that does not give a word a rule says stands, and that rule sends no
notice for it: an import or a plain edit of the same table has no code to say.

### Many rows at once

`db.<table>.insertMany(rows)` adds rows and returns them in the order given;
`db.<table>.updateWhere(where, changes)` changes every row the `where` matches
and returns them. Each row meets the checks one `insert` or `update` would meet:
the footprint, the constants and stamps, the scopes and ownership, the policy,
one audit change per row, and the effects. The rows are written in one statement
on SQLite and PostgreSQL (one per set of columns the rows name). In a tenant App or under a row scope, PostgreSQL writes
them in one statement too; SQLite there, and a draft anywhere, write them one at a time, with the same outcome.

```ts
await db.bin.insertMany(lines.map((line) => ({ shelf_id: record.id, sku: line.sku, qty: line.qty })));
await db.bin.updateWhere({ shelf_id: record.id }, { qty: 0, counted_by: { auto: 'me' } });
```

`updateWhere` reads the rows, then updates each one guarded by what it read, so
a row another writer changed in between refuses the command `stale_record`. A
`where` here takes no sort and no limit. Either call takes at most 1,000 rows
(more with [`maxChanges`](#how-many-rows-a-command-may-change)); a
row the database refuses keeps none of them. Rows of one `insertMany` cannot
point at each other: insert the parent first.

### How many rows a command may change

A command may change 4,096 rows of one target, and one `insertMany` or
`updateWhere` call takes 1,000. A batch command that needs more declares its own
ceiling, a whole number from 1 to 16,384:

```ts
defineCommand({ target: 'shelf', write: ['bin'], maxChanges: 8000, handle: … });
```

It sets both limits for that command: the most changes the audit keeps for one
target, and the most rows one call takes. The 4 MiB the audit keeps for one
target stays whatever the number says, and a command over either is refused with
the number and, when it has not declared one, `maxChanges`. `mistri check`
refuses a `maxChanges` outside 1 to 16,384 when the App loads. Work past the
ceiling is a row per item and a timer that runs a command on each:
[work larger than one command](/docs/events-and-jobs/#work-larger-than-one-command).

Bytes go into a row only through `insertFile`, under the file resource's
rules: its name, type and size columns are filled, and a file over its
`maxBytes` (at most 10 MB in a tenant App) is refused. The audit keeps the
file's name, type and size, never its bytes.

`readFile(row)` hands a stored file back as `{ name, type, size, data }`, from
the database or the bucket alike: a row read through `db.<table>`, or its key.
It reads through the command's own transaction, so a row the person's grants,
row policy or tenant keep from them is `not_found`, as is a row naming an
object outside this App, tenant and resource. A file over the resource's
`maxBytes` is refused, and one command reads at most 50 MB of files; page the
rest across commands or move them to a job.

```ts
const photo = await db.repair_photo.get({ id: input.photo });
const file = await db.repair_photo.readFile(photo);
await db.claim_attachment.insertFile(file, { claim_id: claim.id });
```

`moveFile(row, to, values)` moves a row's file to `to`, another file resource
the command writes, as a new row with `values` its other columns, and removes
the old row, in the same transaction. The file is read as `readFile` reads it
and counts toward the same 50 MB; the new row is held to `to`'s rules, and a
file over its `maxBytes` is refused. In a bucket the new row gets its own
object under `to`, and the old object is deleted once the command commits.
Copying is `readFile` and then `insertFile`.

```ts
await db.attachment.moveFile(input.attachment, 'archive', { case_id: input.case });
```

A new row may start in its
machine's first state or one the machine lists in `entry`; a reference it
sets must point at a table the command reads.

`refuse(code, detail?)` says no and keeps nothing the handler wrote:
`refuse('forbidden')`, `refuse('invalid_input', 'borrower')`. A sentence
instead of a code is `ineligible_state` in the reader's words (one line, at
most 300 characters) — except on a machine transition command, where a
handler's own `refuse('sentence')` answers `command_refused` (HTTP 422) while
machine state and `when` precondition failures answer `ineligible_state`
(HTTP 409). A sentence about one answer names its input, and the
form says it beside that field and stays open to change it:
`refuse('Only $12.00 is left to refund.', { field: 'amount' })` (a row of a
list is `lines[0].quantity`). On the App API, problem responses keep the
platform's fixed `title` and omit handler wording by default; pass
`{ api: true }` to include the refusal sentence in the RFC 9457 `detail` field.

A refusal that must still leave something behind (a failed attempt counted, a
lockout set) says so with `keep`, writing only the tables the command lists
in `refused: { writes }`: they are inserted or updated in a fresh transaction
once the handler's own writes are rolled back, and the refusal is answered
after that commits. A refusal keeps no receipt, so a retry with the same
idempotency key runs the command, and its `keep`, again: an attempt is
counted once more, never skipped. A public command counts wrong tries with
refuse keep too: on a tenant App's signed-out form the keep writes in the place
the address names, inserts only, so list every table it may write there.

```ts
defineCommand({
  /* … */ write: ['attempt'],
  refused: { writes: ['attempt'] },
  handle: async ({ db, record }, input) => {
    if (!matches(record, input.code)) refuse('That code is not right.', { keep: (db) => db.attempt.insert({ account_id: record.id }) });
  },
});
```

The handler reads its footprint whole, as the App's own server code: a
column a role's `fields` or the resource's `hidden` withholds is still in
`record` and `db`, and a resource's `hidden` columns are in what its `lookup`
reads too when a signed-in member runs it: `hidden` keeps a column from
people, not from the App's own server code, so a handler should not echo a
hidden value into its `output`. A visitor's lookup (a public form's) still reads
none. What reaches the person stays narrowed, so keep a withheld value out of
`output` yourself.

### Sums, groups and pages

```ts
import { count, sum, max, period } from '@mistriwork/mistri/commands';

const owed = await db.invoice.where({ status: 'open' }).sum('amount'); // '18340.50'
const months = await db.invoice.where`status = ${'open'}`
  .groupBy('customer_id', period.month('issued_on'))
  .aggregate({ invoices: count(), total: sum('amount'), largest: max('amount') })
  .orderBy('total', 'desc')
  .limit(20);
// [{ customer_id: 7, issued_on: '2026-10', invoices: 3, total: '1210.00', largest: '900.00' }, …]
```

- `sum` and `avg` over a decimal or an integer are exact decimal strings, with
  the column's places (`avg` two more, rounded half to even); over a float
  column (`REAL`, `double precision`) they are numbers, since a float has no
  exact digits to say. `count` is a number; `min` and `max` keep the column's
  type. Over no rows a sum is `'0.00'`, an average `null`. SQLite adds a
  decimal exactly while each value times 10^places stays below 2^53; past that
  the command is refused with `invalid_result`, never answered wrong.
- Keys and measures name the table's own columns, any one the command may
  read (`_tag` and `región` too), or a 1-hop foreign-key path
  (`'customer_id.region'`), up to three keys; none may be named `__proto__`,
  `constructor` or `prototype`. A period is `hour`, `day`, `week`, `month`,
  `quarter`, `year` or `weekday`, over a date column, or on SQLite a `TEXT`
  column the resource declares a date ([types](/docs/dates-and-types/)).
  `orderBy` accepts the same 1-hop foreign-key paths (`'customer_id.name'`).
- `page({ after, size })` reads up to 1,000 rows in key order (or the query's
  order, the key appended) and answers `{ rows, next }`. `next` is plain data:
  keep it in a job, a workflow step or a URL and pass it back as `after`. The
  next page is read under whoever asks for it.
- `iterate({ size })` walks every row a page at a time, in one command, and
  stops between pages when the command is cancelled. It never yields a row
  past its bound.
- Bounds are refused, never cut: more than 1,000 groups without `.limit`, more
  than 100,000 rows in one `iterate`. Past that, page across commands: one
  workflow step per page, each handed the last one's `next`, resumes where it
  stopped after a restart, and a mark taken first (`max('id')`) keeps rows
  added meanwhile out of the run.

A request that cannot succeed as written (an unknown path, a text column
summed, a bound passed) is `invalid_result`, marked as the author's mistake,
and jobs do not retry it.

Sums, groups and pages read exactly what `where` and `count` read in the same command: the
footprint, the row policy, the tenant, and `elevate`. A group whose only rows
are hidden is not there. A page loader's `db` and a row policy's `db` sum,
group and page the same way, in a tenant App too.

On PostgreSQL each statement sees what had committed when it ran. `snapshot:
true` opens the command's transaction `REPEATABLE READ` instead, so every
read sees one moment; a row another writer changed after it and the command
then writes is refused as `stale_record`, which jobs and workflows retry.
SQLite's writer already reads one moment: there `snapshot` changes nothing,
and `mistri check` says so. Every statement on PostgreSQL stops at 30 seconds
(the session's `statement_timeout`); SQLite runs a statement to its end, so a
sum over a very large SQLite table holds the server as a dashboard over it
does.

### Projection, batching, includes and CTEs

Use column projection, batch lookups, declarative includes, and scoped SQL CTEs on `ctx.db` and `ctx.cte` instead of N+1 loops inside handlers or page loaders:

```ts
// Project only needed columns
const titles = await db.listing.where({ status: 'live' }).select('id', 'title', 'price_cents').orderBy('seller_id.name');
const seller = await db.seller.get(sellerId, { select: ['id', 'name', 'city'] });

// Batch lookups (single query; zero queries on empty input)
const sellersById = await db.seller.getMany(sellerIds, { select: ['id', 'name'] });
const bidsByListing = await db.bid.by('listing_id', listingIds, { select: ['id', 'amount_cents'], orderBy: ['amount_cents', 'desc'], limit: 5 });

// Declarative parent + bounded child hydration (zero N+1, same transaction)
const items = await db.listing
  .where({ status: 'live' })
  .select('id', 'title', 'seller_id')
  .include({
    seller_id: ['id', 'name', 'city'],
    bids: { by: 'listing_id', select: ['id', 'amount_cents'], orderBy: ['amount_cents', 'desc'], limit: 3 },
  });

// Scoped SQL CTE (WITH ... AS (...) SELECT ...) in one parameterized statement
const scorecard = await ctx.cte(
  {
    live_stats: db.listing
      .where({ status: 'live' })
      .groupBy('seller_id')
      .aggregate({ live_count: count(), total_value: sum('price_cents') }),
  },
  (q) =>
    db.seller
      .join(q.live_stats, { on: ['id', 'seller_id'], kind: 'left' })
      .select('seller.id', 'seller.name', 'live_stats.live_count', 'live_stats.total_value')
      .orderBy('live_stats.total_value', 'desc')
      .limit(20),
);
```

- `.select(...)` and `{ select }` push column projection down to SQL so wide columns are never fetched.
- `getMany(keys, { select })` returns a `Map<Key, Row>` and `by(fkColumn, keys, { select, orderBy, limit })` returns a `Map<Key, Row[]>`; both skip the database entirely when `keys` is empty.
- `.include(...)` (and `{ include }` on `get`/`find`) hydrates parent FK objects (or `null`) and bounded reverse-FK child arrays in batched queries inside the same transaction, under the command's footprint, field grants, row policy, and tenant scope.
- `ctx.cte(steps, (q) => ...)` compiles chained CTE steps and the outer join into a single parameterized SQL `WITH ... AS (...) SELECT ...` statement on both SQLite and PostgreSQL. Every base table and column is checked against the command or loader's footprint, column grants, row policy, and tenant isolation.

### Output shapes

`output: shape({ applicationId: text({ max: 200 }), reviewDueOn: date(), message: literal('Lead converted.') })`.
The helpers from `@mistriwork/mistri/commands` are `text`, `int`, `number`, `id`,
`bool`, `date`, `literal`, `list`, `shape`, `optional`, `nullable` and
`oneOf`; `ShapeOf<typeof s>` is the type. The shape is checked before commit
and is what the receipt stores.

### One open loan: let the database guard it

A read-before-insert check cannot hold "one open loan per item" alone:
a racing request or another writer skips it. Add the final guard in the
database (Lintel's ledger does the same for a month's rent,
`UNIQUE (lease_id, kind, period)`):

```sql
CREATE UNIQUE INDEX one_open_loan_per_item
  ON equipment_loan(equipment_id) WHERE returned_on IS NULL;
```

The losing request is refused (the handler's words where it saw the open
loan, `duplicate_record` where the index caught the race) and changes nothing.
Where the conflicting row may be hidden (a tenant or row-policy App) the
answer is `temporarily_unavailable`.

### Starting values, other sources, webhooks

- `initial({ record, db })` returns the form's starting values, read at the revision the form submits. Each field is validated independently and undeclared or invalid field values are dropped with a server warning so the form still opens with its valid prefills instead of failing 500 `invalid_result` (only returning a non-object or array throws `invalid_result`). A command with `targets: 'none'` gets no `record`: its form opens at what `initial({ db })` reads.
- A granted command with `targets: 'none'` that no form runs (Mark all read) is a button: `useCommand('markAllRead').run({}, {})` sends it with an empty key.
- `run` resolves with `{ status: 'applied', output }`, `output` being what the handler returned, so a component acts on what it made (opens the ticket by `output.id`) instead of looking it up; otherwise `{ status: 'refused', message }`, or `{ status: 'closed' }` when its form closed with nothing sent. `open` (the command's own form over the page) resolves when the form closes, with how its last submission ended: `applied` with the same `output`, `refused` with the server's words, `unknown` (an answer that never came; its `check()` asks again under the same key), or `closed` only when nothing was sent. A form left behind by a changed session lets go the same way.
- A command on a record that only a component runs (a playbook's tick) is still the resource's action, in no menu: `checkStep: action('Mark a step done', { command: 'checkStep', header: false })`. `useCommand('checkStep')` runs it under the same grant, revision check and audit.
- `given: ['step']` on that action names the inputs its page supplies, `useCommand('checkStep').open(record, { step })`: the form does not draw `step` and sends what the page gave. A required one with no default needs `header: false` and no `bulk`, since only a page can fill it.
- A command a free-form page lists in `commands` is offered by that declaration, with no action beside it and nothing added to a menu; the grant still decides who may run it. A section's component (not a page) still reaches a record's command through an action.
- `label: 'Book an appointment'` on `defineCommand` is the title of the command's dialog and its buttons; without it they say the command's key as words (`book` is "Book"). It is text of 1 to 120 characters.
- A public command's `output` may carry `message` only as `literal('…')`; that sentence is what the public page's outcome and a public form's done screen say in place of the platform's thank-you (at most 280 characters), beside the receipt's reference. On a public door only declared literal messages reach the visitor: a `message` the handler returns that its `output` does not declare is left out. On a tenant App, a submission placed with a tenant hands the handler that tenant's shared profile as `tenant`, so it may pick among the sentences its output declares: `message: literal('We will call you.', 'We will text you.')` and `return { reference, message: tenant?.contact === 'sms' ? 'We will text you.' : 'We will call you.' }`. The platform's triage has no `tenant`.
- A helper a handler passes its `db` to is typed with `CommandDb<typeof source, Reads, Writes>` from `@mistriwork/mistri/commands`: `function post(db: CommandDb<typeof ledger, 'account', 'entry'>, …)` reads `account` and writes `entry` with the handler's own `insert`, `update` and `remove`, and a table it was not given is a type error. Leave `Writes` out for a helper that only reads; a handler whose command reads and writes at least those tables hands its `db` over as it is.
- `lookup({ sources, record }, input)` runs before the transaction opens and hands its JSON to the handler as `lookup`; a failure is `temporarily_unavailable`. It reads the other sources (a database or an HTTP connection) its `sources` names, `{ valuations: ['estimate'] }`. A lookup that reads none, one that works from its input or the record alone, declares no `sources`; `sources` without a `lookup` is refused. Its tables offer `get`, `find` and `where` only: there is no `insert`, `update` or `remove`, in the type or at run time, so a write belongs in the handler. What it reads of a resource that audits reads is recorded under the command, as the handler's reads are. In a [tenant App](/docs/tenant-apps/#a-commands-lookup) it reads global tables and its own tenant's, as the person running it could read them, and `tenant` is the id of the tenant it runs in. A lookup is not run for a record the command already refuses as it stands: one in a state its machine verb does not leave, or one a plain `when` on its own columns fails. The command is refused in its usual words and nothing goes out. A `when` that names `me` holds it back too: the person is read first, as the lookup reads, and only for such a command; a record that becomes theirs between that read and the transaction is refused as stale, since its lookup never ran. A `when` over a rollup or another table's column is judged in the transaction alone.
- A lookup reads a file its own form attached with `files.read(id)`, by the id a `field.files` or `field.signature` input holds: `{ name, type, size, data }`, before the transaction opens, so a parser or a scanner can run on it outside the writer. It reads only a file held for this submission, the person's own or, on a public form, the visitor's; another person's, a used-up one or an id the input does not name at such a field is `invalid_input`. Reading leaves the file held, and the handler files it as before. A command reads at most 50 MB of files in all: its lookup's reads and its handler's `readFile` share the one bound. A file a record already keeps is read with `sources.<source>.<table>.readFile(row)`, by the row or its key, through the lookup's own reads: a row the person cannot read is `not_found`, a file column their role does not read is refused as the handler's `readFile` refuses it, the read is audited under the command, and its bytes count into the same 50 MB. Check advises `[lookup-files-unattached]` on a lookup that reads files for a command with no file field.
- `effects: { notify: post('dealer-hooks', output => ({ id: output.applicationId })) }` posts to a `"kind": "webhook"` connection after commit, with retries; nothing is sent on rollback. A body is at most 262,144 bytes of JSON, and a string in it may be as long as that; the posts of one command carry at most 1,048,576 between them. Over either, the command is refused and rolls back, and the refusal names it: `Command "syncCrm": post "crm" body is 312,450 bytes; one post carries at most 262,144.` or `Command "syncCrm": its 6 posts carry 1,204,330 bytes; one command carries at most 1,048,576.` A domain event keeps its 16 KiB payload and 1,024-byte strings, and `output` its 16 KiB. `{ envelope: false, headers }` sends your own body shape; a delivery whose headers name one the request owns, the connection's `auth.header` among them, is rejected for an operator, not sent. On a tenant App each delivery carries its tenant.
- A post's body may be built from rows: its projection may be `async` and gets the command's `db` as its second argument, `post<Output, CommandDb<typeof source, 'order' | 'line'>>('crm', async (output, { db }) => ({ lines: await db.line.where({ order_id: output.id }) }))`. It runs inside the command's transaction, before commit, and reads only what the command's `read` names, through `get`, `find`, `where`, `count` and `segment`: a write through it, or a read of a table outside `read`, refuses the command by name. Name both types on `post`, as above: a call written inside `defineCommand` is typed before the command around it, so without them `output` and `db` are `unknown`. The body is stored with the receipt and sent as stored; a delivery that resumes after a restart never runs the projection again.
- An effect's answer is its status alone, by design: the body a webhook returns is never read and reaches no transaction, so a post cannot hand a result back to the command that made it. A system that has something to say calls a command; a call whose answer the command needs is a `lookup`, made before its transaction; one that must follow the commit (a submission) is an event and a job whose service command records the answer.
- `effects: { text: send('sms', output => ({ to: output.phone, text: 'Shipped.', consent: true })) }` sends on an [integration's](/docs/integrations/) channel after commit. A projection that returns `null` (or nothing) sends no message: `output => (output.phone ? { to: output.phone, … } : null)`. It is one message or none, never a list. When `send` names a `reference`, a later command cancels any message still held for quiet hours on that channel in the same tenant with `withdraw('sms', output => output.id)` (or `null` to withdraw nothing).

### How it ends

While editing, closing a dirty command form asks `"Discard what you typed?"` before discarding changes, field validation errors appear once beside each field rather than duplicated in the footer, and `"Ready to submit."` stays hidden until the form is valid. A command's form, and a public form, end in one outcome view: **Done** with the handler's `message` (and a link to the record when the person is not already on it), **Not done** with the refusal's own words and the next step by its code (a public form's, worded for a submission: it changed no record to refresh; a refusal naming a field on an earlier step opens that step, beside the field), or **Result not confirmed** when the answer was lost, with a check that reads the receipt before anything is sent twice. A handler that has accepted the work but not finished it says so beside its message: `return { message: 'Sent to a manager.', pending: 'approval' }` reads **Awaiting approval**, `pending: 'queued'` **Queued** (declare it in `output` with `pending: literal('approval')` where the command has a shape). The words are yours; the title, the dot in the state's tone and the next step are the platform's.

A handler that hands back an address — a link it minted, a sign-up page, an export — shows it where the command ends: the done state draws the address and a **Copy** button, and the notice of a command run on one click carries the address with a Copy beside it. A string that is an `http(s)` address, at the top of the output or one level inside it, is read this way; the rest of the output is still the handler's own.

```ts
async handle({ link }) { return { message: 'Invitation ready.', url: await link('invite') }; },
```

## Who may run it

The server runs a command only for a role granted it:
`staff: { read: true, write: false, commands: ['checkoutEquipment', 'returnEquipment'] }`.
The `target` and every table in `write` need `access: 'write'` on the
resource, and the connection `"writable": true`, checked by every route and tool that writes. The
role still gets no Save, New or Delete on them: the command is the only way
they change. A table a role also edits in place needs a `fields` rule saying
which columns, or a [machine](/docs/actions/#a-records-states-machine).
`check` reports every such conflict in one run, with the grant rules it shares
with [roles](/docs/roles/#columns-fields): a role's `create` needs `write`,
`fields` only narrows an existing read or write, any role writing a table a
command writes must narrow it (`[command-and-edit]`), and a target's `version`
is never in a `fields` write list.

`check` saying `unresolved reference resource or label column` on a
`field.reference` input usually means the table is missing from `read`.

A role granted a command must read every table in its `read`, unless the
command reads one under its own authority:
`read: ['rate_card'], elevate: { read: ['rate_card'] }`. The handler reads it
whole; the caller sees only the declared `output`, never the rows. An
elevation never makes a command an [App API](/docs/app-api/) operation for a
role that cannot read the table, and `mistri check --design` lists every one. A [page's loader](/docs/custom-components/#free-form-pages) takes the same `elevate`, for a read that needs one table above its reader and writes nothing. A table the command only adds to may be elevated too, to read that log's earlier lines (`write: ['visit_note'], elevate: { read: ['visit_note'] }`): the role still cannot change or remove what is there.

`elevate: { read: [...] }` lifts **table-level** role grants (and with
`bypassScope: true`, lifts API token key scope back to the member's tenant row
policy), while always enforcing the caller's authored row policy. To count
tenant-wide available stock and reserve one unit safely for a requester whose
row policy otherwise shows only their own assigned items, allow unassigned
in-stock pool rows in the row policy (for example
`or: [{ assigned_to_id: me.id }, { is_loaner: true, status: 'in_stock', assigned_to_id: null }]`)
and claim one unit inside one command transaction with a conditional update:

```ts
const candidate = await db.asset
  .where({
    is_loaner: true,
    status: 'in_stock',
    assigned_to_id: null,
    stockroom_id: { in: { from: 'stockroom', where: { active: true } } },
  })
  .orderBy('id', 'asc')
  .first();
if (!candidate) return ctx.refuse('no_stock', 'No loaner is currently available.');
const claimed = await db.asset.updateWhere(
  { id: candidate.id, status: 'in_stock', assigned_to_id: null },
  { status: 'reserved', assigned_to_id: ctx.actor.id },
);
if (claimed !== 1) return ctx.refuse('conflict', 'That unit was just claimed; retry.');
```

A table in `write` beside the target is not a read grant, and needs none: a
role that cannot read it may still run the command, which may only add rows
there (a log line, a hand-off for another team). A handler that reads, counts,
changes or removes those rows for that role is refused, naming them, and
nothing it wrote lands.

## When an AI calls it

`approval: 'ai'` makes a call no person made wait for one: a job's command, a
decision's answer and a workflow's step become a **proposal**, with its maker,
reason and evidence, instead of a write.

```ts
export const sendAppeal = defineCommand({
  // …
  approval: 'ai',
  input: { letter: field.textarea() },
  // …
});
```

Anyone granted the command may approve it, which runs it as them, under their
own grant, or dismiss it; a proposal is decided once and expires after 14 days.
An approver who corrects the input first approves with theirs, and the fields
they changed are theirs, not the maker's. A job's proposal carries the record
it ran on (its `on` event's row, when it has one) as evidence and the job's name
as its reason. A workflow's step waits until it is
decided. A person who runs the command
runs it as always. A value a job or a decision writes without a proposal is
marked on its field until a person confirms it or edits the field, and a
confirmation is written to the record's history.

A person sees what waits for them at **For review** (`/<app>/review`, or
`/review` for a single App): its key sits beside the bell with a count, only
while something waits. Proposals are grouped by command, each with the AI mark,
its record, the reason and its age, and Approve or Dismiss; a command that
declares `bulk` also gets Approve all and Dismiss all. Change… opens the
command's form filled with the proposal, the evidence beside it, and its
Approve runs what the person corrected. Under them, Unconfirmed lists the
fields a job, a decision or an approved proposal wrote, each with Confirm. A
record with a proposal says so under its title, and an unconfirmed field
carries the mark and Confirm in place. Each reader sees only the commands they
are granted. The receipt names the approver and the proposal the AI made.

The queue is also an API for a component or a script that signs in as the person: `POST /api/commands/proposals` lists
what they may decide, and `POST /api/commands/proposals/approve` (with `input` to approve a correction),
`/api/commands/proposals/dismiss` and `/api/commands/provenance/confirm` act on one. Each runs under the caller's own
grant; a decided proposal answers 409 and an expired one 410. Nothing is declared beyond `approval: 'ai'`.

The mark's word is the App's: `ai: { label: 'Assist' }` (24 characters at
most) renames it on every surface. A component or page that shows what a model
made draws the same mark, so the word stays in one place:

```tsx
import { AiBadge } from '@mistriwork/mistri/ui';

<p><AiBadge /> Suggested reply</p>
```

A record's history says who made a change as well as who did it: "Proposed by
AI · approved by" the approver for an approved proposal, and "Made by AI" or
"Made by job" with its name for a maker's own run, each with the mark.

`mistri check` advises three things here, none of which fails it: the word AI
spelled in a label, a title or a page's text rather than drawn as `<AiBadge />`
([`ai-text-bare`](/docs/check-codes/#ai-text-bare)); a command the assistant may
run, or that a suggest-only decision answers through, without `approval: 'ai'`
([`ai-command-unreviewed`](/docs/check-codes/#ai-command-unreviewed)); and a
free-form page that is only one `<CommandForm>`, which is better a command
started from the record or list, opening as the drawer
([`page-single-form`](/docs/check-codes/#page-single-form)).

## A link to one record

A capability link hands one record to someone who signs in to nothing: they see the columns it shows and run the commands it names, on that record only.

```ts
// resources.application
links: { status: { show: ['applicant', 'status'], commands: ['withdraw'], expires: '30 days' } },

// a command on the record mints one; the URL is said only in this answer and in an effect's mail
invite: defineCommand({ source: 'main', target: 'application', output: shape({ link: text() }),
  async handle({ link }) { return { link: await link('status') }; } }),
```

A public command may mint one too, on the one record it has just inserted, and answer it as `link: text()` beside its `reference`: the visitor reads it in that first answer only (a replay of the same submission leaves it out), and a submission the door turned away as a bot gets a link-shaped URL that opens nothing. Asked before the insert, or after two, `link` refuses.

`revokeLinks('status')` in a handler closes the record's links of that name, every one when it names none; removing the record closes them all in the same transaction. A record removed outside a command, by SQL or a cascade, closes its links when one is next opened: the door finds no row and answers as for an unknown link. `mistri check` advises `link-cascade` and `link-key-reuse` where that can happen. A link needs `MISTRI_FORM_KEY`; `uses`, `confirm` and `stepUp` limit who gets in ([reference](/docs/dsl-resources/)). `stepUp: 'email'` emails a one-time code to the record's email column; `stepUp: { sms: 'mobile' }` sends it on a channel an [integration](/docs/integrations/) declares, to a phone column. The server does not start with a channel no listed integration provides, or a column that is not an email address or a phone number for its channel.

`related` shows, under the record, read-only lists of the rows that point at it: `related: { note: { by: 'application_id', show: ['body', 'created'], sort: '-created', most: 10 } }`, keyed by the child resource. It is one hop only, at most four lists of at most 50 rows each (`most`), with no paging, search or links onward, and each is read by its foreign key alone, never from the request; a list with no rows is left out. A link that declares `related` must also ask `confirm` or `stepUp`, and in a tenant App each list holds that tenant's rows only. Both parent reads and `related` child reads on resources with `audit.reads` are audited under route `link` with actor `link:<id>`, failing closed with 503 if the audit row cannot be written. A file child's `object` and `hash` columns, like its bytes, cannot be shown.

A link's command runs as any command does, so its `lookup` may call the [integrations](/docs/integrations/) it declares, under its tenant's own keys; each call is keyed by the run, and a replay of the same run calls nothing. The anonymous public door still runs no integration of its own.

### A customer accepts a quote

A customer moves a record with a link that names the machine's verb as a command, and no role is granted that command.

```ts
// resources.quote: the machine's verb is the command; the link names it, no role's `commands` does
machine: machine('status', { draft: { on: { send: 'sent' } }, sent: { on: { accept: 'accepted' } }, accepted: { final: true } }),
links: { offer: { show: ['number', 'total', 'status'], commands: ['accept'], expires: '14 days' } },
```

The machine judges the move as it does for staff: from `sent` the link moves the quote to `accepted`, from `draft` it is refused as not eligible. Staff accept for a customer with a different command, `acceptOnBehalf`, granted to a role and also a verb from `sent`, so the receipt's actor (`link:<id>` or a person) tells the two apart. A public form's command reaches no record but the visitor's own draft: a multistep form's submit may move that draft along the machine (from `draft` to `new`), and nothing else. To let an outsider move any other record, mint a link. A command only a link runs is no fault for `mistri check`, and the App API leaves it out unless `api.commands` names it, which asks a role to hold it.

A person who may edit the record ends its links from its page: **Revoke links** in the record's More menu asks how many still open when its dialog opens, says so when none do, and closes them all. It is offered, from the first paint, on a record of a resource that declares links, to a role that edits the resource in place (one that only creates rows, or only runs commands, ends none). Where the record keeps [history](/docs/dsl-pages/), the revoke is noted there as the person who did it, with no field changed; declaring links does not turn history on, and `mistri check` advises `link-history` where a page could revoke links with nowhere to say who did. A row-policy App ends a record's links in its commands only. In a tenant App each tenant's links are its own: a member revokes them on their own tenant's records, and a link opens only in the tenant it was minted in.

## A link to a public view

`ctx.publicLink(view)` names a view a signed-out visitor opens: a public form, a public page, or a list over a table `auth.public.read` opens (not by key alone). It answers at once, with no `await`, and asks for no form key.

```ts
invite: defineCommand({ source: 'main', target: 'dealer', output: shape({ apply: text() }),
  effects: { notify: post('dealer-hooks', (result) => ({ apply: result.apply })) },
  async handle({ publicLink }) { return { apply: publicLink('apply') }; } }),
```

The receipt, the outbox and a replay keep `mistri-public:apply.<seal>`, never an address. The seal is the App's own, so only a reference a command made is ever said as a URL: a visitor who types `mistri-public:apply` into a field gets their words back as they typed them, in an answer and in mail alike. It becomes a URL where a capability link does: in the command's answer and in a delivered effect, which read the address as it stands then. An App says its own address (`/shop/vehicles`, `/shop/form/apply` under the server's public URL); a tenant App says the tenant's host and its current intake or public address as `?via=` ([tenant Apps](/docs/tenant-apps/#public-reads)). Where no address is known (MCP, a test with no server) an answer keeps the reference, and an effect that carries one is rejected rather than sent. An App MCP answer over stdio always keeps the raw reference, for public links and capability links alike. A view a visitor cannot open, or one the App does not have, is refused at the call, naming it.

## Import a file through a command

`import: true` makes each row of a CSV file a new record, checked as the New form checks it. Where a resource's writes
are its commands', name one: each row runs it, on the record `match` finds or, for a command that creates
(`targets: 'none'`), on a new one. `group` makes consecutive rows that agree on those columns one command, its
repeated group filled one entry per row:

```ts
import: { command: 'placeOrder', group: ['number'] }
```

```csv
Number,Customer,SKU,Quantity
SO-1,Acme,A-1,2
SO-1,Acme,A-2,1
SO-2,Birch,A-1,4
```

That file places two orders, the first with two lines. A row of a run that says another customer than its first row
is refused, naming the row; so is a run longer than the group's `repeat.max`. Rows are never reordered. A reference
cell is read by its record's address key first, then its name.

Check runs each command in a transaction that is always rolled back: it says what each would create, update or
refuse, and how many rows it would write to each table, and keeps no receipt, history or effect. A command that calls
a provider is checked without running. Import then runs the same inputs, each its own transaction; `skipRefused`
leaves the refused ones out.

## Load and run

Commands run on SQLite and PostgreSQL and keep a journal in the business
database: one row per command, its receipt and audit together. Startup checks it and never creates it;
with the server stopped, one command applies the migrations, creates the journal, the event store when
a command records events, and every other store the App uses (`--jobs <file>`
adds its jobs'), then checks the App:

```sh
npx @mistriwork/mistri migrate up --app .
```

`mistri check` names a store the database still lacks (`store-pending`, exit 8) with this command as its fix.

From a script, `migrateSqliteCommandJournal(path)` or
`migratePostgresCommandJournal(url)` from `@mistriwork/mistri/maintenance` does the same
for the journal. On PostgreSQL, `provisionStores({ postgres: url }, { only: ['schema-epoch'] })`
(run once, as a role that may create event triggers) makes each command check
one row instead of a digest of the catalog, a few milliseconds less a command;
`mistri check` (`schema-epoch-missing`) and the server's start say when a
database has not got it. Handler changes need a restart.

A caller hears only the refusal's code. The reason is printed where the server
runs (`because: The "payment" row id 12 is outside the principal's rows`), and
shown on the page only to the App's `admin` when served from its directory on
loopback.

## What a command keeps

| `track`    | Kept                                           | A request sent again after its answer was lost                          |
| ---------- | ---------------------------------------------- | ----------------------------------------------------------------------- |
| `none`     | nothing                                        | runs against the record as it is now, usually refused as `stale_record` |
| `receipts` | a receipt per request                          | replays the first answer; the handler does not run again                |
| `audit`    | the receipt and every change, before and after | as `receipts`, and the audit keeps the changes (`audit.redact` applies) |

The audit keeps up to 4,096 changes for one target (up to 16,384 with [`maxChanges`](#how-many-rows-a-command-may-change)) and at most 4 MiB across them: the first 256 sit in the receipt and the rest in continuation parts written in the same transaction, read back in order. A command that makes more refuses with both numbers, and keeps nothing.

Without `track`, an action clicked in the browser keeps nothing, a signed-in
form or a request with an `Idempotency-Key` keeps a receipt, and the App API,
MCP and jobs always keep one. Public forms, imports, tenant Apps and commands
that record events keep a receipt and a full audit. A declared `track` never
goes below what the caller needs. `defineApp({ track: 'audit' })` sets it for
every command.

Where a receipt is kept, the same idempotency key with the same input replays
it (`replayed: true`); with anything else it is `idempotency_conflict`. The
`idempotencyKey` every request body carries does not ask for one: a browser
action's `/api/commands/execute` without `track` keeps nothing, so the same
body sent twice runs twice, and the second is usually `stale_record`. To be
answered from the receipt on a retry, send the key as an `Idempotency-Key`
header too, or declare `track: 'receipts'`. An `unknown` outcome means
completion is uncertain: keep the request and its key, and ask its status;
never retry under a new key. There is no Undo and there are no Save hooks: a
Save followed by a command is two operations.

`authority.lock` records each command's contract (target, targets, input,
output). Once the App API or MCP publishes the command, a job runs it, or its
receipts are kept, `mistri check` names a contract change as breaking, and
`mistri check --bump <command>` moves it to the next version.

## When the outcome is uncertain

A command ends one of three ways, and a caller that lost the answer needs to
tell them apart:

| Ends    | What it means                                                                                                            | Says                                                                     |
| ------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Applied | The transaction committed                                                                                                | `status: 'applied'`, the handler's `output`, a receipt id and `replayed` |
| Refused | Nothing changed                                                                                                          | A `code` and `outcome: 'not_applied'`                                    |
| Unknown | The server cannot say whether it committed (a COMMIT sent and never acknowledged, a status lookup that finds no receipt) | A `code` and `outcome: 'unknown'`                                        |

A refusal is always safe to answer and retry as a new request. An unknown one
is not: never send the command again under a new key.

- **The key.** Every request carries `idempotencyKey` (the body of `/api/commands/execute`; the `Idempotency-Key` header on the [App API](/docs/app-api/)). Where a receipt is kept, the same key and the same input answer the first run's receipt with `replayed: true` and run nothing. The same key with other input, or another command version, is `idempotency_conflict`. A receipt belongs to the actor who ran it: another account's request under the same key is a new request.
- **Where a receipt is kept.** The App API, MCP, jobs and workflows always keep one. A signed-in form's submission keeps one, because a reload sends it again. A browser action keeps one only with `track` declared or an `Idempotency-Key` header ([what a command keeps](#what-a-command-keeps)). A public form, an import and a tenant's command keep one and a full audit.
- **Asking what happened.** `POST /api/commands/status` takes the same envelope and reads the receipt without running the handler. A receipt found is the answer, `replayed: true`. None found is `not_found` with `outcome: 'unknown'`, never "not applied": a receipt that was never written and one that belongs to another actor look the same. After the caller's grant to the command was revoked, the lookup answers `forbidden` (also `outcome: 'unknown'`), never the old receipt.
- **How long.** A receipt lives as long as `retention.commands`, by default 730 days, then a daily job forgets it; a receipt whose command recorded events is kept while its events are. `retention: { commands: 'forever' }` keeps them all. Once a receipt is gone nothing remembers its key, so a script that retries must retry within the window.
- **In a component.** `useCommand(id).run(key, input, options)` sends once under one key per run and resolves `applied` (with `output`), `refused` (the server's words), `closed` (its form was closed with nothing sent) or `unknown` (the answer never came). `unknown` carries `check()`, which sends the same run again under the same key, so the run applies at most once. `open(key, input, options)` shows the command's own form and resolves with how its last submission ended, the same four ways. A run that has to survive a reload takes `{ attempt }`, a UUID the component made once and kept; the same attempt sent again is the same run. Show **Result not confirmed** for `unknown`, never "failed".

_Proved by:_ `test/business-command-execution.test.ts` (replay without a second run, `idempotency_conflict`, status never says "not applied", receipts owned by the actor, replay surviving a restart), `test/retention.test.ts` (an old receipt goes; one with events, and a recent one, stay), `packages/mistri/src/client/components/sdk/commands.test.tsx` (`unknown` and `check` under the same key; an `attempt` is the key).

## Common mistakes

- `[outside-ceiling]`: the command's target or a `write` table has no `access: 'write'` → add it to the resource; a target is always written. `[command-unreadable]`: the footprint reads a table the role does not read, so its button never shows → grant the role that table.
- `[command-and-edit]`: a role edits in place a table a command writes → say which columns it edits in a `fields` rule, or give the table a machine.
- `[command-reference-unread]`: a command writes a reference column to a table it does not read, answering `invalid_result` (500) on a plain App or `forbidden` (403) on a tenant App, and the terminal leads with `Command "…" writes job.bench_id, which references "bench", and does not read "bench"` → add that table to the command's `read`. Only a reference the write sets is judged; one a row already holds is not. A handler that returns a value without declaring `output` answers `invalid_result` (500) too (an omitted `output` means it returns nothing, and `mistri check` cannot see a return value): the terminal says `returned a value but declares no output` → declare `output: shape({ … })`, or return nothing.
- A form says the record changed (`stale_record`) → it moved since the form opened; reopen it. A record's `version` column, where there is one, is the revision.

## Related

- [Actions](/docs/actions/): the button that runs a command, and fixed changes that need none.
- [Command forms and bulk](/docs/command-forms/): a command that creates records, public forms, a queue's selection.
- [Events, jobs and workflows](/docs/events-and-jobs/): what runs after a command commits.
- [The DSL in one App](/docs/dsl-tour/): a full working command, step by step.
- [App API](/docs/app-api/): commands for programs, with receipts and `Idempotency-Key`.
