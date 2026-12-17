---
title: Actions
description: Put a one-click change on a record, such as a status, a stamp or a move along the record's states, as a button.
---

Put a one-click change on a record, such as a status, a stamp or a move along
the record's states, as a button.

```ts title="examples/apps/tick/app.ts"
actions: {
  complete: action('Complete', { set: { completed: true }, when: 'completed = false' }),
  reopen: action('Reopen', { set: { completed: false }, when: 'completed = true' }),
},
```

See it in the sample (`examples/apps/tick/app.ts:42`).

![A Tick task's head: its name, with Complete and More beside it.](../../../assets/guide/actions.webp)

## What you'll see

- A button for each action whose `when` holds: an open task offers **Complete**, a finished one **Reopen**.
- One click writes the `set` columns through the ordinary update, so the history and notifications see an ordinary edit.
- With `confirm: true` (or `confirm: { title?, body?, yes? }`) the button asks first; with `reason: '<column>'` it asks why and writes the note with the change.

## When to use it, and when not

- Use a fixed action when the change is fixed values (a status, a flag, a stamp) and whoever writes the record may make it.
- Use a [machine](#a-records-states-machine) instead when a status may move only along the paths you allow, through every door.
- Use a [command](/docs/commands/) when the change depends on other rows, on who acts, or on several writes that must agree when it runs.
  A fixed action's `when` reads stored columns; one that reads a computed
  column or a rollup is refused when the App loads, since a command's `when` reads those.

## Options

| Key | What it does | Default | Status |
| --- | --- | --- | --- |
| `set` | The columns written, with constants or stamps | required | Stable |
| `when` | A query-language condition on the record; the button shows where it holds | always | Stable |
| `confirm` | Ask before writing: `true` or `{ title?, body?, yes? }` (max 120 / 400 / 60 characters) | `false` | Stable |
| `submitLabel` | The words on the dialog's submit (a form, a confirmation, a reason), when the label reads right on the record but not as an instruction: a noun there, a verb phrase here | the label | Stable |
| `reason` | A column for a required note, written with the change; not with `bulk` | none | Stable |
| `bulk` | Offer it on a queue's selection, written record by record | `false` | Stable |
| `header` | `false` keeps it out of the record's action bar and menu; still granted, and run from a queue, a board or `useCommand` | `true` | Stable |
| `command` | Run a [command](/docs/commands/) instead; it takes no `set` or `reason`. One that asks nothing runs on one click, or asks first with `confirm: true` or `{ title?, body?, yes? }`; one with inputs asks them in its form | none | Stable |
| `given` | A command action's inputs its page supplies, `given: ['step']` with `useCommand('checkStep').open(record, { step })`: its form does not draw them and sends what the page gave. A required one with no default needs `header: false` and no `bulk` (`[action-given]`) | none | Stable |
| `asks` | The command inputs this action's form asks, when it does not ask every one: `asks: ['transcript']`. The rest are not drawn: a page sends them through the command (`useCommand('startNote').run(record, { transcript, template })`), or they take their default, or wait on their `when`. One the command requires with no default and no `when` is refused (`[command-asks]`) | every input | Stable |

All keys: [the generated reference](/docs/dsl-resources/).

### A command's button, where it applies

A command action's button is offered where the command's own `when` holds. Its
`when` narrows that further, in the query language with paths, as a section's
does:

```ts
renew: action('Renew support', { command: 'renewSupport', when: 'account.tier = enterprise' }),
```

The action's `when` decides only where the button is drawn, and where a
queue's selection offers it. Put a rule the command must keep in its
`defineCommand`, which the server judges on every run.

### Stamps: the moment, the day and the person

`now`, `today` and `me` from `@mistriwork/mistri/app` are stamps the server works out
inside the write, so a request cannot choose them. `computed.date('today + 14 days')`
(also `.number`, `.boolean`) is a constant expression over `today`, `now`,
`me`, numbers and date spans.

```ts
const approveSheet = action('Approve timesheet', {
  set: { status: 'approved', approved_by: me, approved_at: now },
  when: 'status = submitted',
  bulk: true,
```

`now` on a `DATE` column is the day in `ui.timezone` (UTC without one), and
on a timestamp with no zone (`timestamp`, `DATETIME`) the wall clock there too;
a timestamp with a zone (`timestamptz`) gets the UTC instant. A machine's
`since`, a `Date` a command writes and a New form's `now` follow the same rule.
`me` is the signed-in account's email, so it needs `auth`. Where anyone may
sign up, an action that stamps `me` is refused until the address is confirmed.
A reference stamped with `me` needs the account's row of the `auth.me` table.
A stamp a column cannot hold, or an expression that does not parse, stops the
App at startup and `mistri check` names it. A tenant App writes stamps too,
finding `me` among the people of the member's own tenant. Keep stamped columns
out of every role's `fields` write list.

### Who may click it

A fixed action is a generic update: it needs the role to write the resource,
and its `when` decides only whether the button is drawn. To let a role make
exactly these changes and no others, grant the actions by id instead of
`write`, as a payroll App would for approvals:

```ts
auth: { roles: { admin: { actions: { timesheet: ['approve'] } }, payroll_manager: { actions: { timesheet: ['approve'] } } } },
```

The server then admits that role's update only as exactly one granted action:
its `set`, its stamps and its reason, with its `when` judged on the stored row.
Any other update is refused `403` with the code `forbidden`. The resource needs
`access: 'write'`. Under a row policy it acts only on the principal's rows, and
in a [tenant App](/docs/tenant-apps/#fixed-actions-without-write) only on the
member's own tenant.

### Preview an approval (Preview)

A manager should be able to approve a pending claim without editing its amount. In a signed-in App, start with an inline `claim` resource with `access: 'write'`, a `status` column and a `requester` column holding an account email. Choose an existing `manager` role with read access and no general writes.

```sh
npx @mistriwork/mistri add approvals --resource claim --role manager --requester requester --to requester --dry-run
```

Review the action, role grant and inbox rule together. The action changes `pending` to `approved`. The grant lets a manager perform that specific action. Check who inherits this role and who else has general write access. Use a [command](/docs/commands/) for approvals that require several writes or checks across records.

The optional `--to` adds a notice for a change to `approved`. The recipient needs access to the record. The writer never receives their own notice. A retry against the approved record creates no second notice. A rollback removes the change and its notice together. This rule uses the inbox only.

For a resource that already has a transition, preview just the inbox rule.

```sh
npx @mistriwork/mistri add notifications --resource claim --to requester --dry-run
```

Replace `--dry-run` with `--apply <review>` and keep the other arguments. All offsets in the JSON edits refer to the original file.

If you previously generated a role-only approval, run the preview again with `--requester requester`. For the standard action and grant, the CLI proposes adding `and requester != me` to the condition. It preserves your tests, grants and notices. Include `--to` only if it matches the existing inbox rule. Custom actions, conflicting rules, inherited grants, machines and imported resources need manual review.

Before applying the change, verify that the requester column holds a trusted, immutable, canonical email for every claim. Test that a manager cannot approve their own claim and can approve another person's claim.

Verify the columns with `mistri check` on the trusted project. Check `mistri migrate stores status` and provision a missing inbox with `mistri migrate stores up` on the intended database. Test a manager, an ordinary reader, a retry and a failed commit on disposable data.

For an inline App with a plain read-only role named `reader` and a separate reviewer, the approval preview includes `tests/approval.test.ts`. Give it a disposable SQLite fixture with just one pending record. When using `--to`, set that column to `reader@example.test` and provision an empty inbox. Run `node --test tests/approval.test.ts`. The test works on a copy and verifies that the reader cannot approve, the reviewer can approve once, and the notice goes to the reader alone.

### Start with a working approval queue

Run `mistri new --template approvals Expenses` in a trusted directory. Inspect `expenses/app.json` and `expenses/tests/approval.test.ts`, then run `npm install`, `npm test` and `npm run dev` inside `expenses` with Node 24. The generated migration, sample claim and empty inbox are ready to use. The test approves a copy of the claim. The CLI refuses to overwrite an existing project. Both demo roles can see all claims, so restrict access before bringing in real data.

### Try an expense approval locally

Use an empty directory in a trusted project with Node 24 and `@mistriwork/mistri` installed. Here `mistri` means the local CLI (`npx mistri`). No mail service is needed. Use `--requester requester` to require a reviewer other than the person who filed the claim. The server compares the stored email with the signed-in account on each decision, even if the requester also holds the manager role. Store a canonical, non-null email from a trusted source and keep it immutable. For editable addresses or general write grants, use a command that checks a stable account ID. The independent `--to` option selects the inbox recipient. Omitting `--requester` keeps the role-only rule.

Save this as `app.json`.

```json
{
  "name": "Expense claims",
  "id": "claims",
  "connection": "claims",
  "auth": {
    "providers": ["email"],
    "roles": { "admin": { "read": true }, "manager": { "read": true }, "reader": { "read": true } }
  },
  "resources": { "claim": { "access": "write" } },
  "views": { "claims": { "kind": "list", "from": "claim" } },
  "home": "claims",
  "nav": ["claims"]
}
```

Point `mistri.json` at a disposable SQLite file.

```json
{ "connections": [{ "name": "claims", "url": "claims.db", "writable": true }] }
```

Save the fixture as `seed.mjs`.

```js
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('claims.db');
db.exec("CREATE TABLE IF NOT EXISTS claim(id INTEGER PRIMARY KEY, status TEXT NOT NULL, requester TEXT NOT NULL)");
db.exec("INSERT OR IGNORE INTO claim VALUES(1, 'pending', 'reader@example.test')");
db.close();
```

```sh
node seed.mjs
mistri plan "approval and inbox notifications" --app . --json
mistri add approvals --app . --resource claim --role manager --requester requester --to requester --dry-run --json
```

Inspect the action, manager grant, recipient and generated test. If they match your intent, replace `REVIEW` with the preview's `review` value.

```sh
mistri add approvals --app . --resource claim --role manager --requester requester --to requester --apply REVIEW --json
mistri migrate stores up --app . --config mistri.json
node --test tests/approval.test.ts
```

Open `tests/approval.test.ts` and follow the calls to `/api/inbox`. Both accounts start with an empty inbox. The reader gets a 403 when attempting approval. After the manager approves and retries, the reader sees one notice and the manager sees none. Run the test again to check the same result on a fresh copy. Reapplying the reviewed change reports `existing` and preserves the files.

One action handles this decision. For a reminder after two days that should stop when an approval event arrives, use a [workflow](/docs/workflows/).

### A record's states: machine

```ts title="examples/apps/lintel/resources.ts"
machine: machine('status', {
  draft: { on: { signLease: 'active' } },
  active: { on: { giveNotice: 'notice' } },
  notice: { on: { endLease: 'ended' } },
  ended: { final: true },
}),
```

See it in the sample (`examples/apps/lintel/resources.ts:135`) (each verb is a command here; a fixed verb says `{ to, label, set }`).

A new record starts in the first state. Each verb is a button where the state
lists it, the page's summary draws the road as a stepper, and a board has a
lane per state. The server takes a change of the column only along an edge,
from every door: Save, a list's cell, an import, the [App API](/docs/app-api/),
MCP, a fixed verb and a command. A verb is a fixed move (`to`, with `label`, `set`,
`reason`, `when`, `confirm`, `bulk`) or a command by name, which takes `to`,
`label`, `when`, `bulk` and `confirm`: a command that asks nothing runs on one
click, or asks first with `confirm: true` or `{ title?, body?, yes? }` (max
120 / 400 / 60 characters;
`readyForPickup: { on: { handOver: { to: 'collected', confirm: true } } }`). A
machine verb whose destinations are all `final: true` states automatically marks
the action `final: true` and shows `"This change is final and cannot be undone."`
when `confirm: true` has no custom `body`. A verb's
destination binds the command's own record: its handler may move any other row
of the table along any edge of the graph in the same transaction, so accepting
one proposal declines the rest with
`db.plan.update(other, { status: 'declined' })` where `proposed` lists a verb
to `declined`, and a write that is no edge is refused whole. `since` names a
timestamp the server stamps on every move, and a state's
`after: { '3 days': 'expireApplication' }` runs that command through the
[jobs](/docs/events-and-jobs/) once a record has stayed that long.
A timer at an instant is the resource's, not a state's:
`at: { due_at: { command: 'warnBreach', when: "status = 'open'" } }` beside
`machine` runs it once the time in that column has passed while the record
matches `when`; a new time arms it again. `by: { automation:
'escalated' }` is a move no verb makes and no button offers: only a command
running as that service role (`service: true`) takes it.

`final: { freeze: true }` is a final state that also freezes the record. Once a
row is there, no write changes it, by any role, on any door: Save, a list's
cell, an import, the App API, MCP and every command, the machine's own
included, because nothing leaves a final state. The server refuses it in plain
words naming the state (`This record is in the "Closed" state, which is final
and freezes it: nothing can change it now.`), the record's page draws read-only, and the
OpenAPI document says so on its commands.

```ts
closed: { final: { freeze: true } },
```

Name the sets of states people talk about with `groups`, and ask them as
`is open` is asked, in a query, a segment, a tab, a nav count or a board, whose
lanes shrink to the group:

```ts
machine: machine('status', { … }, { groups: { onBench: ['checked_in', 'in_repair', 'waiting_parts'] } }),
segments: { bench: 'status is onBench' },
```

An edge tells people through the resource's `notify`, as any write does. A rule
on the column the machine moves hears every edge that lands where `when` says,
whichever door took it; `on: { action: 'finish' }` hears one verb by name:

```ts title="examples/apps/lintel/resources.ts"
{
  on: { changes: 'status' },
  when: 'status = completed',
  send: { channel: 'email', to: 'resident_id.email', consent: 'resident_id.email_ok' },
  title: 'Your repair is done: {title}',
},
```

See it in the sample (`examples/apps/lintel/resources.ts:280`).

A verb that names another record's command moves this record with it: cancel
an order, and its pending payment is voided and its pending parcel cancelled in
the same transaction, with no handler code:

```ts
payment: { machine: machine('status', { pending: { on: { markPaid: 'paid', cancelOrder: 'voided' } }, … }) },
```

Each row that points at the order moves along the edge; a row already final
stays; a row in a state that does not list the command refuses the whole
command. The command writes the table, its rows reach the record by one
reference, and the verb goes to one state, with no `when`. Such a verb is not a
button on the payment: it runs where its command is offered. A record that does
not point at the command's (a purchase order, named by its line's
`receiveLine`) is the handler's to move; its verb says where it may go.

Someone who signs in to nothing moves a record along a verb through a link that
names the command; see [a customer accepts a quote](/docs/commands/#a-customer-accepts-a-quote).

## Common mistakes

- `[machine-dead-end]` or `[machine-unreachable]` → give the state a verb that leaves it or leads to it, or mark it `final: true`.
- `[machine-verb-unrunnable]` → grant the verb's command to a role, or let a role write the table; `[machine-command-outside]`, a command that writes the machine's column and is not a verb → name it under the states it leaves.
- `[machine-freeze-timer]`: a timer at an instant runs a command on a record that may be frozen → add a `when` that leaves the frozen states out.
- `[unknown-action]` in a header, a queue or a role's `actions` → use one of the ids the resource declares.

## Related

- [Commands](/docs/commands/): a change that checks other rows, or must agree when it runs.
- [Command forms and bulk](/docs/command-forms/): one request over a queue's whole selection.
- [Roles and field access](/docs/roles/): who writes a resource, and who runs which action.
- [Design a record page](/docs/compose-record-page/): where the header's buttons go.
