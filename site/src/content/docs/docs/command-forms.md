---
title: Command forms and bulk
description: Give a command a page of its own that creates records, open it to the public, or run it over a queue's selection at once.
---

Give a command a page of its own that creates records, open it to the public,
or run it over a queue's selection at once.

```ts title="examples/apps/lintel/views.ts"
report: commandForm(
  'Report a problem',
  'reportIssue',
  [
    step('The problem', ['title', 'category'], { title: 'What’s wrong?', lead: 'Pick the closest kind; the office reads the rest.' }),
    step('Details', ['description', 'urgent'], { title: 'Tell us more' }),
    step('A visit', ['entry_ok', ['visit_on', 'visit_window']], { title: 'How should we visit?', next: 'Review' }),
  ],
  {
    icon: 'warning',
    style: 'intake',
    note: { icon: 'warning', text: 'For a gas smell or a flood, call (303) 555-0100 first, day or night.' },
    submitLabel: 'Send report',
    done: { title: 'Report sent', description: 'The office will be in touch about a visit.' },
  },
),
```

See it in the sample (`examples/apps/lintel/views.ts:235`).
Its command, `reportIssue`, says `targets: 'none'`: it names no record and inserts one.

![Lintel's Report a problem, as a resident: step 1 of 4, what's wrong, the kind of problem as five choices, Continue, and the four steps beside them.](../../../assets/guide/command-form.webp)

## What you'll see

- A room at `/report` that `nav` and `home` may name, shown only to roles granted its command.
- One `step` per page of a stepper (without steps, one page), each asking the command's inputs it names, checked before sending, in fields that stay quiet until touched: a clean outline at rest, one focus ring on the field you are in, a danger edge on the one that is wrong, and "(optional)" beside a field that may be left empty. A form with steps shows "Step 2 of 4" beside a thin progress bar, in either style; a form of one step shows neither. At a desk, a form with steps drawn as a page lists its steps beside it: the ones done are links back, each with what it said in a line.
- One filled action, in the theme's primary-action color (`colors.primary`: the ink in Lumen, the accent in Workshop and Mono, or your own), Back as a quiet word (on a phone, a stepped form's actions rest at the foot of the screen); after submitting, the `done` screen with **Fill in another**.

## When to use it, and when not

- Use a command form when creating a record takes a command: several tables, a number, a check on other rows, or a public visitor.
- Use the resource's own New form (`form` on the resource) instead when a new row is its columns and the role writes the table ([forms](/docs/compose-form/)).
- Use `targets: 'many'` with `bulk: true` on the action when the same command should apply to a queue's whole selection at once.

A command a person runs from a record opens its form over the record: a short one (up to eight inputs) as a centered dialog, a longer one as a side drawer on the right, a full screen on a phone. Nothing is declared for it; the page behind stays where it is. Closing a dirty form asks `"Discard what you typed?"` before discarding edits, field validation errors appear once beside each field rather than duplicated in the footer, and `"Ready to submit."` stays hidden until the form is valid. A flow that creates something about a record, such as a note or a visit, belongs as a command on that record, not as a second New form.

## Options

| Key                                  | What it does                                                                                                                               | Default       | Status |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------- | ------ |
| `steps` (third argument)             | `step(title, inputs)`: each input in exactly one step                                                                                      | one page      | Stable |
| `style`                              | `'intake'` (with steps): one question at a time under a progress bar, a sticky action bar, an editable review, and `note` under the title  | `'stepper'`   | Stable |
| `done`                               | The screen after submitting: `{ title, description }`; `reference: false` and `home: false` leave out the reference and the "Back to" link | a generic one | Stable |
| `submitLabel`, `description`, `icon` | The button's words, the words under the heading, the menu's mark (signed in only)                                                          | none          | Stable |
| `public`                             | Serve it signed out at `/form/<key>`, running a `public: true` command; a signed-out visitor who opens `/<key>` is sent there              | `false`       | Stable |
| `prefillable`                        | Inputs a page's link may fill in                                                                                                           | none          | Stable |
| `given`                              | Inputs the link supplies, never drawn: `given: ['unit']` with `?unit=12`. The command still judges them; a link without one is refused     | none          | Stable |
| `asks`                               | The inputs the form asks, when it does not ask every one: `asks: ['transcript']`. The rest are not drawn and take their default (or wait on their `when`), so a page can send them through the command while this form leaves them out; one required with no default and no `when` is refused (`[command-asks]`). Not on a form saved each step | every input | Stable |
| `resume`, `draft`                    | Save every step into your tables as the visitor goes                                                                                       | none          | Stable |

All keys: [the generated reference](/docs/dsl-views/).

### Signed-in forms

A form is signed in unless it says `public: true`. Its command runs as the
person who submits it, under their roles. In a tenant App the row lands in
the member's tenant, and under a row policy inside the member's rows.

### Public forms

`public: true` serves the form to anyone, running a command registered with
`public: true` (which implies `targets: 'none'`). Lintel lets a signed-out
visitor ask for a viewing this way:

```ts title="examples/apps/lintel/commands/viewing.ts"
export const requestViewing = defineCommand({
  source: lintel,
  target: 'viewing',
  public: true,
  read: ['unit'],
```

See it in the sample (`examples/apps/lintel/commands/viewing.ts:9`).

The server holds a public form to these rules:

- It always runs as a public principal (`actor.kind === 'public'`), even for a signed-in visitor, and a public command cannot be granted to a role.
- A `reference` input picks from a resource `auth.public` opens, by columns the public reads; anything else is refused as `[public-form-picker]`. The handler still reads the chosen row itself.
- Its handler reads the tables in its `read`, whether or not `auth.public` opens them. Under a [row policy](/docs/row-access/), it sees only the rows the policy's `publicForms` entry gives each; a table that entry leaves out reads as empty.
- It is write-only. Its command answers `shape({ reference, message })` and nothing else, and the done screen shows the reference and your fixed words. On a tenant App the handler may pick those words by the tenant's shared profile, among the literals its output declares (`message: literal('Thanks, we will call.', 'Thanks, we will text.')`, chosen by `tenant?.contact`); the platform's triage has no `tenant`. Make the reference random: `publicReference('IGN')` gives `IGN-7K2M-QX4T-9BRD`.
- Its audit keeps which columns were written, not the values.
- Submissions are rate limited per client (five a minute, thirty an hour) and across all clients. Behind a proxy, name it with `--trust-proxy`, on a tenant App's host as on the ordinary one; with a [cache](/docs/services/#the-cache-kind-cache) every instance shares the budget.
- A `field.files` or `field.signature` input sends each file as it is picked to `/api/forms/<key>/files`. The server holds it for the visitor's browser alone and for the form's own command, so the submission takes only that visitor's files. A visitor holds at most ten files and 25 MB, 10 MB a file, one client address sends at most 50 MB a day, and all visitors together hold 256 MB. Sending files has its own budget: twenty a minute and sixty an hour per client, and a limit across all clients. A file is held for an hour, and where the form asks its human check on submit, each file asks it too. ([Files and a signature](/docs/commands/#files-and-a-signature).)
- A body over 512 KB is refused (413), room enough for a text at its longest (65,536 characters), and one that has not finished arriving after ten seconds is dropped (408). The form's submission key makes a retry the same receipt, never a second row.
- The form carries a hidden decoy field a person never sees, that autofill and a screen reader skip. A submission that fills it gets an ordinary-looking answer (a random reference and the first sentence the command's `message` declares). For the same reason a public door says only a sentence the command declares as a `literal`: a `message` the handler builds some other way is left out of the reply, nothing is written, and the command's metrics count it as the outcome `decoy`.
- `auth: { challenge: 'verifyHuman' }` asks a human check before the submission is read, with `challenges` exported from the commands module: on every submission, every saved step of a form saved on each step, and a form under a row policy alike. The form draws the provider's widget and sends its token; a missing or refused token is answered 403 `challenge_failed`. A token counts once, so a refused submission is sent again with a fresh one under the same submission key. The [Turnstile package](/docs/integrations/#a-human-check) is one provider. A tenant App's public forms ask it too, on every tenant's link and mapped host: one check for the App, not one per tenant.
- A request first spends the client's own budget, then passes the human check (and a page's ticket), and only then spends the App-wide one, so a flood without tokens cannot use up the budget a person's submission needs.
- An id that rides in a link, such as a QR code on a unit's door, is `given: ['unit']` with `/form/<key>?unit=12`: the visitor is never shown the value, as `prefillable` would show it in an editable box, and the command still judges it, so a forged or missing one is refused on its input's line.
- It never appears in `nav`; a [landing page](/docs/landing-pages/) or a signed-out `home` rule links to it. In a tenant App, the link's `?via=` address places it with one tenant ([tenant Apps](/docs/tenant-apps/#public-intake)).

Hold nothing scarce on an unverified submission: write a request that staff act on.

### Count wrong tries

A public form that asks a second detail, such as a birth date behind a
visit's link, must stop a visitor guessing it. A refusal rolls back
everything the handler wrote, so count each wrong try in `refuse`'s `keep`:
it writes, in a transaction of its own, only the tables `refused: { writes }`
lists. On a signed-out form a keep inserts only, so a count is rows with a
time, read over a window.

```ts
import { count, defineCommand, field, refuse } from '@mistriwork/mistri/commands';

export const confirmVisit = defineCommand({
  source: clinic,
  target: 'visit',
  public: true,
  read: ['visit'],
  write: ['visit', 'visit_try'],
  refused: { writes: ['visit_try'] },
  input: { visit: field.text(), birth_date: field.date() }, // the form's `given: ['visit']` fills visit from its link
  /* output: shape({ reference, message }) … */
  async handle({ db }, input) {
    const anHourAgo = new Date(Date.now() - 3_600_000).toISOString();
    const { tries } = await db.visit_try
      .where`visit_id = ${input.visit} and tried_at > ${anHourAgo}`
      .aggregate({ tries: count() });
    if (tries >= 5) refuse('Too many tries. Ask the office for a new link.');
    const visit = await db.visit.find({ id: input.visit });
    if (visit?.birth_date !== input.birth_date)
      refuse('That does not match our records.', {
        keep: (db) => db.visit_try.insert({ visit_id: input.visit, tried_at: new Date().toISOString() }),
      });
    /* … confirm the visit and answer its reference */
  },
});
```

The refusal is answered only once the keep has committed, so a visitor who
hangs up still spends a try. A retry under the same submission key runs the
command again and counts again. On a tenant App the keep writes in the place
the link's address names, the tenant's or the platform's triage, never another
tenant's. A try that finds its tenant suspended since is counted in the
platform's triage instead, and the visitor reads the same refusal.

The other shape is a [capability link](/docs/commands/#a-link-to-one-record)
with `confirm`. The door asks the detail before the page draws and keeps the
lockout itself: five wrong tries an hour per link, with no table, no command
and nothing to count.

- Choose `confirm` when the detail only proves that the visitor holds the record, to see it or run its commands.
- Choose a counted `keep` when the check is part of a command's own rules, or when staff must see the tries, clear them, or set the limit and the window.


### The intake style

A form with steps draws each step's `title` as its heading, and its `lead` under it, in either style; the progress bar is named by the step's `label`. `style: 'intake'` draws a form with steps as an application: a progress bar, the step's `title` and `lead` as the heading, and Back and Continue in a bar that stays at the foot of the screen. `step(label, inputs, { title, lead, next, skip })` says the step's words: `next` replaces Continue, and `skip` replaces it while every field on the step is empty. Put fields side by side by naming a row, an array of up to three inputs: `step('Name', [['first_name', 'last_name'], 'date_of_birth'])`. The last step is a review that sums each step up under its name, with a Change that opens that step's fields in place, and sends what it shows (a date in words, a sensitive value as its last four characters, with Change); an optional question left empty is not listed; `review: false` leaves it out. A group's answers are listed there as "Label: value" lines. A reference is listed by its record's name, read again by its key as its picker reads its choices (the same resource, filter and access), with the `subtitle` the resource's display gives its label column as a second part where there is one (`display: { name: { subtitle: 'last4' } }`, which the picker shows under each choice too), so two records of one name are told apart. Where the display gives no subtitle, a picker still tells two choices of one name apart by a second line under each of them, read by the same rule a list's inferred second line uses: a code the catalog proves unique (`order_number`, `sku`), an email, the parent it belongs to by name, or the day it was made. Until the name is read it says so; a record the reader can no longer read is said to be no longer available, never named, and the key is still what is sent and what the server judges. `note: { icon, text }` is one quiet line of reassurance under the title. The form's `description` is said once, under the first step's title. A text, number or amount box that a person leaves holding an answer its own rules take gets a quiet check at its end. A box that is still being typed in, or holds a wrong answer, gets none.

An intake form is a signed-in form too: Lintel's Report a problem is three steps in the App shell, and a headline link with `open: 'modal'` (`{ label: 'Report a problem', to: 'report', open: 'modal' }`) opens it over a unit's record. `npx @mistriwork/mistri new --template intake` starts a public one on the stock block alone, passing `mistri check` with its own browser test.

### Fields for an application

An application asks for amounts, months, a few choices and an identity number. The command's input says so, and the form draws each one to match:

```ts
input: {
  income: field.money({ min: 1, live: { monthly: 'income / 12' } }),
  moved_in: field.month({ label: 'Moved in' }),
  account: field.choice(ACCOUNTS, { as: 'cards' }),
  extras: field.choices(EXTRAS, { as: 'cards', exclusive: ['none'] }),
  monthly: field.money({ min: 150, max: 1000, step: 10, as: 'slider' }),
  texts: field.bool({ optional: true, label: 'Text messages', statement: SMS_CONSENT }),
  make: field.choice({ from: 'vehicle_make', labelColumn: 'name', label: 'Make' }),
  ssn: field.text({ mask: '000-00-0000', sensitive: { keep: 'last4' } }),
  zip: field.text({ mask: '00000', message: 'Enter the 5 digits of your ZIP.' }),
  joint: field.bool({ label: 'Applying with someone?', as: 'buttons' }),
  co_name: field.text({ optional: true, when: 'joint = true' }),
},
rules: [{ must: 'confirm_email = email', message: 'The email addresses do not match.' }],
```

- `live` lines are worked out under a number as it is typed. They are never sent. An amount reads grouped (`2,500`) once it is typed. On a slider (`as: 'slider'`) it reads in the currency, with the two ends under the track.
- `field.money({ minor: true })` is for a ledger that keeps cents. The reader types dollars, at the currency's own places (two in USD, none in JPY, three in KWD; a finer fraction is refused, never rounded), and the handler receives the exact whole number of minor units: `19.99` arrives as `1999`, a number, or a string past 2^53 as an id is. The amount travels as exact decimal text, never a float, and the App API takes it the same way: send `"19.99"` (major units), not `1999`, and `min` and `max` stay in the typed unit. So does every other caller: a page's `run(record, { amount: 19.99 })` and `open`, a `CommandButton`'s `values`, a test's `client.command` and the field's `default` are all the major amount, and only the handler holds `1999`. `currency: 'EUR'` puts one amount in a currency other than the App's `ui.currency`. A slider takes none of this.
- A yes-or-no question reads as two buttons with `as: 'buttons'` on a `field.bool`; `field.choice(OPTIONS, { as: 'cards' })` is one answer as icon cards, `field.choices` several. A choice from a table is cards for a few rows and a listbox past six; `as: 'radios'`, `'select'`, `'cards'` or `'buttons'` says which, whatever the rows number.
- A field can be asked the way a column's format is edited: `field.number({ as: 'rating', outOf: 5 })` as stars (a radio group, the arrows moving the pick), `field.text({ as: 'scan' })` as a box with a Scan button where the browser reads codes with the camera, `field.text({ as: 'color' })` in the system's color picker (kept as `#rrggbb`), and `field.time()` in the browser's time picker (`HH:MM`). The server holds each to its shape: a rating to 1 through `outOf`, a color to `#` and six hex digits, a time to a 24-hour `HH:MM`.
- A text or textarea `max` is at most 65,536 characters (a larger one is refused when the App loads). A text field with no `max` has no limit of its own: a form is held to the 512 KB command body, and a [signed inbound delivery](/docs/events-and-jobs/#a-signed-callback-inbound) to its 256 KiB, so a field that must stay small says so.
- `placeholder` is example text in an empty text, textarea, number or amount box (`field.text({ placeholder: 'e.g. ABC 123' })`), as a resource form's field has one. It is never a value; put what a person needs to know in `help`. A masked box shows its own shape (`___-__-____`) unless `placeholder` says otherwise.
- A `mask` is the field's pattern (`0` a digit, `a` a letter); its `message` is said when an answer does not fill it.
- Several choices `as: 'cards'` are one group to the keyboard: Tab reaches it once, the arrows move between cards, and Space turns one on or off. A card draws its option's `icon`.
- A `statement` is a consent's whole paragraph, up to 2,000 characters, drawn beside its box. The label stays the box's name and the review's. It works on a box that must be checked (`accept: true`) and on one that may be left.
- `when` shows a field only while its condition over the other answers holds. An unanswered field is null, as in SQL: `joint = false` and `joint != true` do not hold until someone answers, so a question that waits on a "No" stays hidden until "No" is pressed. `is empty` reads the null itself. A bare word is read as the kind its field holds: `battery != no` against a choice compares the word `no`, and only a yes-or-no field reads yes and no as true and false. `rules` are said at their field. The server checks each step before Continue, and checks the whole input again on submit.
- A `sensitive` value is drawn masked, with Show. It is never prefilled or put in an address. Only what `keep` says is stored: `last4`, `hash`, or `none`. With `handler`, the handler sees the whole value and nothing stores it.
- A choice `from` a table offers the table's rows. They are read once and kept until one of them changes, never for a set time, for the source and the resource they come from. Every reader shares the copy, except in an App with a row policy, which reads per request; a tenant App keeps one copy per tenant, the rows of the tenant the form's link places ([tenant Apps](/docs/tenant-apps/#public-intake)). The public form's options arrive with the form, under an ETag. The copy only offers: on submit, the chosen key is read by its primary key inside the command's transaction, so a row deleted a moment ago is refused.
- `where` narrows a choice from a table by the form's other answers: `service: field.choice({ from: 'service', labelColumn: 'name', where: 'location = location and active = true' })` offers the active services of the location picked above it. On the left is a column of `from`; on the right, an input's name is its answer, and anything else is a value (text in quotes). Nothing is offered until the answers it reads are given, and a pick that a changed answer no longer allows is cleared. Where the options arrive with the form, each row carries the columns the `where` compares and the page narrows them with no request; where the page reads them, it reads again once per change. On submit the key is read with the `where` bound to the answers sent, so a pairing the form never offered is refused. The load refuses a `where` that reads its own answer back, names no input, or, on a public form, compares a column `auth.public` does not open. A column the table lacks, or an input that shares its name with a column of `from` other than the one it is compared with, holds the form back until it is fixed.
- `inputs: { color: swatch }` draws a field with one of the App's own [input components](/docs/custom-components/#options), on a public form as on a signed-in one, and on a form a storefront places. The visitor's page loads only the components that form draws. The server still reads the value as the field's kind.
- A public page's commands carry their choices from a table too: `page.useCommand('enrol').choices('make')` gives a page's own `<select>` the rows, served under `auth.public` with the App's payload and kept as a form's are.

### Forms saved on every step

A form whose steps each name a command of their own
(`step('Address', 'saveAddress')`) saves a long application into your tables
as the person goes; the form's command is the final submit. `resume` and
`draft` are the same either way, and `after` (up to 90 days) is how long a
draft lasts: past it, the draft is not found. A form is public or signed in, never both.

- `resume: { token, expires, progress, after: '14 days' }` names the root row's columns.
- Later steps write tables that point at the root; the server fills the link in, and a step reads and writes only its own application's rows.
- `draft: { status: 'in_progress' }` keeps drafts out of staff lists; a tab whose query names that value shows them.

**Public (cookie).** The applicant's place is an HttpOnly, `SameSite=Strict` cookie; only its SHA-256 is stored, and it is cleared on submit. Nothing saved is answered back, even with the cookie: after a reload the review reads "Saved — not shown for your privacy". Expired drafts are purged when a new application starts and by an hourly job (`mistri-draft-retention`), unless `abandoned: 'keep'`; the job removes a draft only with the rows of its own steps, and leaves one that any other row still refers to (the log names it). A row-policy App refuses one, and a tenant App serves one without `statusCheck` or `link` ([what each kind of App can do](/docs/row-access/#what-each-kind-of-app-can-do)).

**Signed in (owner).** `owner: 'person_id'` names the root's column that holds the signed-in person. The server fills it from the session on the first step and finds the draft by it on every other, so another account never sees, resumes or submits it (a guessed id is "not found"). Every step and the submit run under the person's own grant and row policy, so a row-policy App may use one; losing the grant refuses the next step and leaves the draft as it is. `check` refuses an `owner` that is not a person-key column of the root or that a step asks. In a tenant App the draft is a root in the member's own tenant, its owner the member's row there, so neither another member nor another tenant's account finds it.

```ts
commandForm('Join the club', 'submitMembership', [step('You', 'startMembership'), step('Tier', 'saveTier')], {
  resume: { token: 'resume_token_hash', expires: 'resume_expires_at', progress: 'resume_progress', after: '14 days' },
  draft: { status: 'in_progress' },
  owner: 'person_id',
});
```

- Opening the form lands straight in the open draft, at the first step today's rules refuse or else the first step not saved, with a quiet **Start over** that discards the draft and its rows.
- **Start over** deletes the draft and the rows of its steps under the person's own grant, and nothing else: it never cascades, and it is refused with a plain message while another row still refers to the draft. A table that references the root and sits beyond the first step's `read` could never be deleted under that grant, so `check` refuses the layout (`draft-referenced`). Keep the draft self-contained, and write what other records need when the form is submitted: the submit creates an outbox row (or the finished record) and a job finalizes it, so nothing outside the draft ever points at the draft itself.
- The review asks the server for a version of the draft's rows, and the submit carries it back. A draft changed elsewhere since is refused as stale, nothing is written, and the page says "Review again".
- Each step and the submit carry an idempotency key, and the page keeps the one in flight across a reload: a step or a submit sent twice writes once and answers the first outcome.

A `statusCheck` lets an applicant ask for a submitted application's state at
`/form/<key>/status`, confirmed by one to three details only they know. Every
wrong answer gets the same reply, and five failures lock the receipt for an hour. `stepUp: { email, show }` emails a six-digit code that
opens more for 15 minutes, through the [email service](/docs/email/); a wrong code counts toward the same lock, on
every instance. `stepUp: { sms: 'mobile', show }` sends it instead on a channel an [integration](/docs/integrations/)
declares, to the number in that column, under the App's (or tenant's) own integration settings. Any channel other than
email sends to a phone column. The server does not start when no integration the App lists provides the channel, or
when the column is not an email address for email or a phone number for another channel, by its name (`email`,
`mobile`) or its `display` format. `link`
adds a submitted application to an account on proven control only (the same
device, a passed status check, or an email verified by code), never on a
matching name.

### Several records at once

Declare `targets: 'many'` on the command and its action may say `bulk: true`:
one request names a queue's selection (up to 200 records) and commits for all
of them or none.

```ts
export const approvePost = defineCommand({
  source: forum,
  target: 'post',
  targets: 'many',
  write: ['thread', 'report'],
  when: 'status = held',
```

The handler loops over `records`. Any refusal refuses the whole request and
names the record it is about. Before submitting, the form lists the records
that no longer match `when`, with **Deselect ineligible**. Public and
event-recording commands cannot target many. For a result per record, use a
fixed [action](/docs/actions/) with `bulk: true`, or a one-record command with
`bulk: 'each'` (which opens its form once when it asks inputs and runs each
record in its own transaction).

## Common mistakes

- `[public-form-reference]`: a public form's command answers no `reference` → `output: shape({ reference: text({ pattern: publicReferencePattern('…') }), message: literal('…') })`.
- "A public command runs from a public form and names no record: drop its targets.", or `[restated]` on `targets: 'none'` beside `public: true` → delete `targets`; `public: true` implies `'none'`.
- A wrong try is never counted, or `[refused-writes]` → write the count in `refuse`'s `keep`, not before `refuse` (the refusal rolls that back), and list its table in both `write` and `refused: { writes }`.
- The form is missing for a role → grant that role the form's command; a signed-in form opens only to roles granted it.

## Related

- [Commands](/docs/commands/): the operation the form runs, its inputs and its receipt.
- [Design a form](/docs/compose-form/): when a step earns its place.
- [Public pages](/docs/landing-pages/): the landing that links to a public form.
- [Email](/docs/email/): the codes and links a status check sends.
