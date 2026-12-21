---
title: Tenant Apps
description: Serve several organizations from one App, each member seeing only their own organization's rows, with the platform that runs them above.
---

Serve several organizations from one App, each member seeing only their own
organization's rows, with the platform that runs them above.

```sh
mistri check --app ./leads --policy ./leads/server/tenant-policy.ts --commands ./leads/commands.ts
```

Each dealer is a tenant; the lender above them is the platform:

```ts
auth: {
  providers: ['email'],
  // A sign-in grants nothing until a membership does: the dealer's owner
  // invites its people, the platform's operators grant its own.
  rows: 'tenant',
  tenancy: { label: 'Dealer', profile: 'dealer', platform: { label: 'Lender' } },
  roles: {
    owner: { label: 'Owner', realm: 'tenant', read: dealerReads, commands: financing },
    // …
    automation: { label: 'Automation', realm: 'platform', read: ['loan_application', 'decision_alert'], commands: ['flagLateDecision'] },
  },
},
```

<!-- no sample: no shipped example is a tenant App. no picture: a tenant's pages look like any App's. -->

## What you'll see

- After sign-in, a chooser of the tenants the person is a member of; their roles come from that membership, not the account. A person with one membership goes straight in, unless the address names another tenant. A link that names a tenant of theirs (`?tenant=north`) enters it directly, and a reload in the same tab re-enters the tenant it was in; a link to a tenant that is not theirs keeps the chooser.
- Every list, record and form inside the chosen tenant: the server gives a new row the tenant's ownership column, and no reply carries it. The bar's bell holds that tenant's notices.
- Platform staff in a realm of their own, and a short, audited, read-only support visit into one tenant when the policy allows it.

## When to use it, and when not

- Use a tenant App when each customer is an organization with its own members, roles, invitations and administration, sharing one database and one App.
- Use a [row policy](/docs/row-access/) instead when one organization's people see different rows, without separate memberships.
- Use separate Apps, or a [suite](/docs/suites/), when the organizations share nothing at all.

## Options

| Part                    | What it does                                                                                                | Status |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- | ------ |
| `auth.rows: 'tenant'`   | Scopes every row by tenant membership                                                                       | Stable |
| `auth.tenancy`          | `label` (what a tenant is called), `profile` (its one-row table), `platform` (the realm above), `team` (`false`: members do not read who else is a member; left out, they read each other's names through [`useTeam()`](/docs/custom-components/#the-tenants-team)) | Stable |
| A role's `realm`        | `'tenant'` or `'platform'`; every role says one once a platform is declared                                 | Stable |
| A resource's `owner`    | `'tenant'` (each tenant's own), `'global'` (read by all, never written), `'platform'` (no tenant reads it)  | Stable |
| `defineAppTenantPolicy` | The server-only policy: ownership columns, rows, administration, invitations, support, intake, public reads | Stable |

Tenant Apps run on SQLite and PostgreSQL. The server loads the policy with
`--policy`, and a database holds one tenant App:

```sh
mistri check --app ./leads --policy ./leads/server/tenant-policy.ts --commands ./leads/commands.ts
mistri --config tenant.json --app ./leads --policy ./leads/server/tenant-policy.ts --commands ./leads/commands.ts
```

### The policy and its store

`defineAppTenantPolicy` from `@mistriwork/mistri/policy` says which column owns each
table, which rows a member and the platform read, who may administer
memberships and issue invitations, and who may enter a tenant for support. Its
`ownership` must agree with each resource's `owner`, or the App does not start.
Open the first tenants and give the first operator a membership with
`mistri tenant init` and `mistri tenant grant`
([A tenant App in production](/docs/build-and-deploy/#a-tenant-app)), or from a
script with `putTenant` and `grantTenantMembership` from `@mistriwork/mistri/maintenance`.

A whole policy; each part past the first six is optional, and
`mistri check --policy` names a part that is wrong:

```ts
import { defineAppTenantPolicy } from '@mistriwork/mistri/policy';

const DAY = 24 * 60 * 60 * 1000;
const dealerRows = { lead: true, listing: true, rate_card: true } as const;
// The operator who creates and suspends dealers: an existing account, by id.
const operator = process.env.LENDER_OPERATOR_ID ?? 'operator-account-id';

export default defineAppTenantPolicy({
  kind: 'tenant',
  appId: 'leads', // the App's id
  storeId: 'leads-tenants',
  ownership: {
    dealer: { kind: 'platform' }, // the profile table: one row per tenant
    decision_alert: { kind: 'platform' },
    rate_card: { kind: 'global', access: 'read-only' },
    lead: { kind: 'tenant', column: 'dealer_id' },
    listing: { kind: 'tenant', column: 'dealer_id' },
  },
  // A member reads a row only where both answer for its table; the server adds the tenant to each.
  resolveMembershipRows: () => dealerRows,
  resolveRows: (member) => (member.roles.includes('owner') ? dealerRows : { ...dealerRows, rate_card: false }),
  resolvePlatformRows: () => ({ ...dealerRows, dealer: true, decision_alert: true }),
  // Without it, a member's Delete of a tenant row is refused.
  authorizeDeletedRecord: (member, image) => image.table === 'lead',
  // With --commands: one per registered command, naming the rows its result points at.
  resultReferences: { submitLead: (result) => [{ table: 'lead', key: { id: (result as { id: string }).id } }] },
  administration: {
    id: 'leads-administration',
    version: '1',
    maxMembershipLifetimeMs: 366 * DAY,
    operators: [
      { accountId: operator, tenants: ['north', 'south'], operations: ['createTenant', 'setTenantStatus'], roles: [] },
      { accountId: operator, tenants: ['north', 'south'], operations: ['grantMembership', 'revokeMembership'], roles: ['owner'] },
    ],
    // A tenant's owner manages its own staff and sandboxes, never an owner.
    delegates: [{ role: 'owner', operations: ['grantMembership', 'revokeMembership', 'cloneTenant', 'importTenant'], roles: ['staff'] }],
  },
  invitations: {
    id: 'leads-invitations',
    version: '1',
    maxMembershipLifetimeMs: 366 * DAY,
    maxRedemptionLifetimeMs: 7 * DAY,
    maxPendingPerTenant: 50,
    // The operator invites each dealer's first owner; the owner invites its staff.
    operators: [{ accountId: operator, tenants: ['north', 'south'], operations: ['issueInvitation'], roles: ['owner'] }],
    delegates: [{ role: 'owner', operations: ['issueInvitation', 'revokeInvitation', 'reissueInvitation'], roles: ['staff'] }],
  },
  support: { id: 'leads-support', version: '1', grants: [{ platformRole: 'automation', tenants: 'all', dealerRoles: ['staff'] }] },
  intake: { address: 'intake_address' },
  public: { address: 'public_address', pathPrefix: 'p' },
  resolvePublicRows: () => ({ listing: { groups: [[{ column: 'status', op: '=', value: 'published' }]] } }),
  assistant: { tokensPerTenantPerDay: 200_000, retentionDays: 30 },
  decisions: { callsPerTenantPerDay: 2_000, retentionDays: 180 },
  quotas: {
    maxSeats: 50,
    maxStorageBytes: 5 * 1024 * 1024 * 1024,
    apiRequestsPerMinute: 600,
    resolve: () => undefined,
  },
  selfServe: {
    enabled: true,
    founderRoles: ['owner'],
    maxTenantsPerAccount: 5,
    authorize: () => true,
    onCreated: () => undefined,
  },
});
```

### Policy reference

| Key                                      | Type                                                                                                                                                     | Default                                     | Limit                                                                                                                                |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `kind`                                   | `'tenant'`                                                                                                                                               | required                                    |                                                                                                                                      |
| `appId`                                  | the App's `id`                                                                                                                                           | required                                    | 256 characters                                                                                                                       |
| `storeId`                                | text naming the tenant store                                                                                                                             | required                                    | 256 characters                                                                                                                       |
| `ownership`                              | per table: `{ kind: 'tenant', column }`, `{ kind: 'global', access: 'read-only' }` or `{ kind: 'platform' }`                                             | required                                    | 1 to 256 tables, at least one `'tenant'`                                                                                             |
| `resolveMembershipRows`                  | `(member) => RowScope`                                                                                                                                   | required                                    |                                                                                                                                      |
| `resolveRows`                            | `(member, { tenant, db }) => RowScope`, for the roles a request acts under (`db` is a lazy, read-only, tenant-scoped `PolicyDb` excluding platform tables) | required                                    |                                                                                                                                      |
| `resolvePlatformRows`                    | `(member) => RowScope`                                                                                                                                   | none                                        | required once a table is `'platform'`                                                                                                |
| `authorizeDeletedRecord`                 | `(member, image) => boolean`                                                                                                                             | none: a member deletes no tenant row        |                                                                                                                                      |
| `resultReferences`                       | per command id, `(result) => [{ table, key }]`                                                                                                           | none                                        | one per command under `--commands`; 4096                                                                                             |
| `administration.id`, `.version`          | text                                                                                                                                                     | required                                    | 256 characters                                                                                                                       |
| `administration.maxMembershipLifetimeMs` | milliseconds                                                                                                                                             | required                                    | 1 to 366 days                                                                                                                        |
| `administration.operators`               | `[{ accountId or platformRole, tenants, operations, roles }]`; role rules union                                                                          | required                                    | 256 rules, each `'all'` or 1 to 256 tenants (`'all'` reaches every tenant, audited like a listed one); empty only beside `delegates` |
| `administration.delegates`               | `[{ role, operations, roles }]`                                                                                                                          | none                                        | each operation in one rule                                                                                                           |
| `invitations.id`, `.version`             | text                                                                                                                                                     | required                                    | 256 bytes                                                                                                                            |
| `invitations.maxMembershipLifetimeMs`    | milliseconds                                                                                                                                             | required                                    | 1 to 366 days                                                                                                                        |
| `invitations.maxRedemptionLifetimeMs`    | milliseconds                                                                                                                                             | required                                    | 1 to 7 days                                                                                                                          |
| `invitations.maxPendingPerTenant`        | count                                                                                                                                                    | required                                    | 1 to 10000                                                                                                                           |
| `invitations.operators`                  | `[{ accountId, tenants, operations, roles }]`                                                                                                            | required                                    | 256 rules, each `'all'` or 1 to 256 tenants (`'all'` reaches every tenant, audited like a listed one); empty only beside `delegates` |
| `invitations.delegates`                  | `[{ role, operations, roles }]`                                                                                                                          | none                                        | each operation in one rule                                                                                                           |
| `support.id`, `.version`                 | text                                                                                                                                                     | required                                    | 256 bytes                                                                                                                            |
| `support.grants`                         | `[{ platformRole, tenants: 'all' or [ids], dealerRoles }]`                                                                                               | required                                    | 1 to 256, one per platform role; 1024 tenants; 256 roles                                                                             |
| `intake.address`                         | a text column of the profile table                                                                                                                       | none: no public form or public command page | needs a `'platform'` table                                                                                                           |
| `public.address`                         | a text column of the profile table                                                                                                                       | none: no public reads                       | needs a `'platform'` table; comes with `resolvePublicRows`                                                                           |
| `public.pathPrefix`                      | optional URL segment (e.g. `'p'`) for clean `/<prefix>/<slug>/<view>` public URLs                                                                        | none: uses `?via=` or mapped host           | 1 to 64 letters/digits/`-`/`_`, non-reserved segment                                                                                 |
| `resolvePublicRows`                      | `(visitor) => RowScope`                                                                                                                                  | none                                        | comes with `public`                                                                                                                  |
| `assistant.tokensPerTenantPerDay`        | tokens                                                                                                                                                   | the App's own caps                          | 1 to 1000000000                                                                                                                      |
| `assistant.retentionDays`                | days                                                                                                                                                     | 90                                          | 1 to 3650                                                                                                                            |
| `decisions.callsPerTenantPerDay`         | model calls                                                                                                                                              | no cap                                      | 1 to 100000000                                                                                                                       |
| `decisions.retentionDays`                | days                                                                                                                                                     | 365                                         | 1 to 3650                                                                                                                            |
| `quotas.maxSeats`                        | seats                                                                                                                                                    | no cap                                      | 1 to 1000000                                                                                                                         |
| `quotas.maxStorageBytes`                 | bytes                                                                                                                                                    | no cap                                      | 1 to 9007199254740991                                                                                                                |
| `quotas.apiRequestsPerMinute`            | requests per minute                                                                                                                                      | no cap                                      | 1 to 1000000                                                                                                                         |
| `quotas.resolve`                         | `(tenantId) => TenantQuotaLimits \| undefined`                                                                                                           | none                                        |                                                                                                                                      |
| `selfServe.enabled`                      | `true`                                                                                                                                                   | required                                    |                                                                                                                                      |
| `selfServe.founderRoles`                 | `[role]`                                                                                                                                                 | required                                    | 1 to 16 unique role names                                                                                                            |
| `selfServe.maxTenantsPerAccount`         | count                                                                                                                                                    | 5                                           | 1 to 100                                                                                                                             |
| `selfServe.authorize`                    | `(input) => boolean`                                                                                                                                     | none                                        |                                                                                                                                      |
| `selfServe.onCreated`                    | `(event) => void`                                                                                                                                        | none                                        |                                                                                                                                      |

Administration operations: `createTenant`, `setTenantStatus`,
`grantMembership`, `replaceMembership`, `revokeMembership`,
`setTenantAssistant`, `cloneTenant` and `importTenant`; a delegate takes any
but the first two, and `importTenant` is a delegate's alone. Invitation
operations: `issueInvitation`, `revokeInvitation` and `reissueInvitation`.
A rule's `roles` is the ceiling of what it grants, and no two `accountId` rules
grant one account the same operation on the same tenant. An administration rule
names exactly one of `accountId` or `platformRole`: a `platformRole` rule admits
every account whose active platform membership holds that platform-realm role, so
a new operator is a platform membership, not a policy edit. Role rules may overlap;
the rules matching one account, tenant and operation give their roles together.
A rule with `tenants: 'all'` acts on any tenant named to it, and by design never
lists the tenant table: Manage tenants offers only the tenants a rule names, so an
operator who holds `'all'` alone sees none there and acts on a tenant by its id
through the administration door, or is given a rule that names the ones to list.

A role's `write` on a tenant table gives it Save and New there; Delete needs
`authorizeDeletedRecord` as well; `mistri check` warns
(`tenant-delete-unauthorized`) where a role writes a tenant table and the policy
has none, except a table the role only appends to (`create`), which offers no
Delete. For a row that holds file bytes, the image `authorizeDeletedRecord`
judges holds every column but those bytes, and deleting such a row has no Undo.
A role's `commands` runs a record's command only where an action or
form offers it (`action('Record payment', { command: 'recordPayment' })` on the
resource), as in any App; `mistri check` warns (`command-unoffered`) of a
command that names a record and that nothing offers.

### Provision the stores

Startup never creates a tenant App's stores. With the server stopped, make them
with the flags you start it with:

```sh
mistri migrate stores up --app ./leads --policy ./leads/server/tenant-policy.ts --config tenant.json
```

This makes the tenant store, the administration, invitation and support audit
journals the policy declares, and the command journal, event store, sandbox
store and record history where the App uses them; one already there is left
alone. With `support`, set `MISTRI_AUDIT_KEY` first: the audit store is set up
under that key, and `mistri check` verifies it against the same key. When a
store is absent, check and a start name it and print this command. In code,
`provisionStores` from `@mistriwork/mistri/maintenance` does the same, one store at a time
(`only: ['tenant-store']` with `app: { tenant: binding }`).

`mistri dev --app ./leads --policy ./leads/server/tenant-policy.ts --commands ./leads/commands.ts`
prints a sign-in per role: each account is a member of every tenant of the
profile table, up to the first 100 by its key, or of the platform realm for a
platform role. In tests,
`host.tenant(id, { roles })` makes a member the same way
([Test an App](/docs/testing-apps/#tenant-apps)).

A resource with `audit: { reads: true }` adds the read audit store to the same
command, and a start without it is refused. Each row carries the tenant whose
rows were read and is written through that tenant's fenced writer before the
rows leave; a row that cannot be written is the tenant unavailable (503), not
a denial. A member's reads name the account, its membership and the roles it
read under; a support visit's name the operator and the visit. A tenant
reads only its own rows: `mistri audit reads --tenant north --since 7d`
([read audit](/docs/dsl-resources/#read-audit)).

### Keys in a tenant App

Two rules hold for every tenant-owned table, and check refuses a table that
breaks one, naming the table and the fix:

- Its primary key includes the ownership column (`primary key (tenant_id, id)`),
  or it is a single opaque text id declared `id text not null primary key`
  (a `uuid` also serves on PostgreSQL). Write the `not null`: a nullable key is
  refused. An `integer` or `serial` id counts across every tenant, so it needs
  the first form.
- Every unique index includes the ownership column (`unique (tenant_id, code)`),
  so uniqueness holds within one tenant.

### Upgrading the stores

Startup never migrates a tenant App's stores: it refuses one behind its layout
and prints the command that moves it forward. Stop the server, [back up the
business database](/docs/build-and-deploy/#back-up-and-restore), then:

```sh
mistri migrate stores status --app ./app --config server.json
mistri migrate stores up     --app ./app --config server.json
```

`--app` upgrades the stores the database holds, all tenants at once, each
step in one transaction; it creates none unless `--policy` is given. There are
no down steps: to go back, restore the backup and run the previous mistri.

### The platform realm

A platform role reads what `resolvePlatformRows` grants. It edits the
platform's own `access: 'write'` resources with Save, New and Delete by naming
them in `write` (`write: ['dealer', 'rate_card']`), and changes a tenant's rows
only through commands registered with `realm: 'platform'`. The profile's key
and address columns are read-only, its rows are never made by New, and Delete
is offered only where no key refers to the table. Every root nav group and
platform view says its `realm`. The tenant chooser, the bar and the consoles
call each tenant by its `profile` row's record name.

A platform command writes the platform's rows and updates a tenant's. To insert
or remove a tenant's rows it names the one tenant it acts in, by an input field:

```ts
seedDesk: defineCommand({
  realm: 'platform',
  tenant: 'customer_id',
  source: 'business',
  target: 'desk_setting',
  targets: 'none',
  // desk_setting.tenant_id references customer: a write proves the rows it points at are readable.
  read: ['customer'],
  input: { customer_id: { label: 'Customer', type: 'text' } },
  async handle({ db }) {
    await db.desk_setting.insert({ id: 'default', timezone: 'UTC' });
  },
}),
```

The resource it writes says `access: 'write'`, a platform role grants it
(`commands: ['seedDesk']`), and a form runs it from the platform realm
(`commandForm('Seed a desk', 'seedDesk', { realm: 'platform' })`). Its
footprint reads every table the inserted row points at, the ownership column's
parent included; `mistri check` names one it is missing. That tenant must be
active. Rows are written as a member's command writes them, the owner placed
for it, and no other tenant's row is in reach. The receipt is the platform
member's; every audit row names the tenant.

### Opening a tenant

`useOpenTenant` from `@mistriwork/ui` sets up a customer in one call: the App's platform command writes its profile, then the administration door creates the tenant and invites its first member, all under one request key.

```tsx
const opening = useOpenTenant('createDealerProfile');
await opening.open({
  key: requestKey, // kept for the whole attempt, reused on retry
  input: { name: 'East Motors' },
  tenant: { tenantId: 'east' },
  invitation: { email: 'owner@east.test', roles: ['dealer_admin'], redeemUntil, validUntil },
});
```

Each step is authorized as it is alone: the command by its grant, `createTenant` by an administration operator rule, `issueInvitation` by an invitation operator rule. Either policy's rule may name a `platformRole` instead of an `accountId`, so a platform role's holder needs no rule naming its account. The profile step is **not atomic** with the other two. A retry with the same key completes the operation and creates nothing twice; the same key with other details is refused with 409 (`tenant_open_key_conflict`).

### What members read

A tenant's members hold no grant on the platform-owned profile, yet a setting on
it (the country, the plan, the zone) often decides what they see. List those
columns in `auth.tenancy.shared` and read them as `tenant.<column>`:

```ts
auth: { rows: 'tenant', tenancy: { profile: 'customer', shared: ['country', 'timezone'] } },
views: { taxes: { type: 'list', table: 'tax_rate', query: 'tax_rate country = tenant.country' } },
```

The request reads the tenant's row once, and the same values reach a view's
query, `resolveRows(member, { tenant })` and a command handler's `tenant`
(`handle({ db, tenant })`); `ui.timezone: { column: 'tenant.timezone' }` counts
the tenant's days in its own zone. A tenant without a row reads nulls, and
`country = tenant.country` then matches nothing. A `when` may test the tenant
alone — `when: "tenant.plan = 'pro'"` on a record page's section or list, an
action or a machine's step — and the server judges an action's for the tenant
pressing it. At most 16 plain columns —
text, a number, a flag or a date, never the key — and no other profile column
becomes readable. A reference shares its stored value: a plan kept as a pointer
to a vocabulary table reads as the plan's id (`plan_id = tenant.plan_id`). One
that points at the profile itself is another tenant's key and is refused. The platform realm reads across tenants, so
`tenant.` is refused there (`tenant-shared-platform`), and a public intake
handler has no `tenant`. A table with its own `tenant` column keeps reading it.

A menu entry or group can be offered by the same profile: `when` reads a
shared flag or a column of a fixed vocabulary, and the menu leaves it out for
the tenants it does not fit. A hidden menu entry is not access control: the room
still opens at its address to whoever holds its grant.

```ts
nav: [navGroup('boarding', 'Boarding', ['kennels', 'stays'], { when: 'tenant.boarding = true' })],
```

### Who `me` is

`auth.me: { from: 'person', column: 'account_id' }` names the people table
and the column holding each person's **account id**. In a tenant, `me` is the
row in the current tenant whose column is their account: a person has one row
per membership, and entering another tenant makes `me` that tenant's row. A
column named for an email (`email`, `work_mail`) is refused when the App loads:
it would match no account, and every mention and notice would reach nobody. It
is resolved on every request from the admitted session. A membership without a
row matches nothing (`assignee = me` is an empty list, not an error), and a
support visit is no one. Beside a text column, `me` is still the session's
email; `{me.name}` in a heading is the account's display name.
`team_id in (me.team_member.team_id)` reads that row's memberships in the same
tenant.

The platform's own staff are not a tenant's people. Name their table in
`auth.tenancy.platform.me`, in the same shape: `platform: { label: 'Provider',
me: { from: 'staff', column: 'account_id' } }`. On a platform lease `me` is
the staff row whose column is the account, so a provider's queue can offer
`mine: 'owner_id = me'` over a column that points at `staff`. The table must
be `owner: 'platform'`. Each realm resolves its own: on a tenant lease `me` is
never a staff row, on a platform lease never a tenant's person, and staff
without a row match nothing. Without the mapping, a platform lease's `me` is
the session's email, and a staff reference beside it is refused.

A notice rule's `to` that reaches the people table, and an @mention, name
people by that same account id. Each is told at their account's email in the
record's tenant inbox, and only while they hold an active membership of that
tenant, so a notice never crosses tenants. `mistri check` warns when the `me`
column looks like an email, since every such recipient would be dropped.

### Fixed actions without write

A role can run a fixed action in a tenant without being able to edit the table.
Grant the action by id instead of `write`; the member's writer admits exactly
that update, on the member's own tenant's rows, and nothing else:

```ts
auth: {
  rows: 'tenant',
  me: { from: 'person', column: 'account_id' },
  roles: {
    clerk: { read: true, actions: { invoice: ['send'] } },
    lead: { read: true, write: ['invoice'] },
  },
},
resources: {
  invoice: {
    owner: 'tenant',
    access: 'write',
    machine: machine('state', {
      draft: { on: { send: { to: 'sent', set: { sent_by: me }, when: 'amount > 0' } } },
      sent: { final: true },
    }, { since: 'sent_at' }),
  },
},
```

A clerk's `send` moves a draft to `sent`, stamping `sent_by` with the clerk's
own row of the tenant's people table and `sent_at` with the server's clock. The
clerk cannot change the title, the amount or the owner column, and another
tenant's invoice is not found. When `amount > 0` is false the update is refused
`403`. The button is drawn for the clerk and not for a role without the grant,
and the move is in the record's history like any other write. A platform
member's or a support visit's writes get no fixed actions: it is a member's verb.

### A command's lookup

A tenant command's `lookup` may read `owner: 'global'` tables and its own
tenant's `owner: 'tenant'` tables, read only, as the person running it could
read them: their role's row filter and column rule apply, and another tenant's
rows are never there. A resource's `hidden` columns are there, as they are in
`record` and the handler's `db`: hidden keeps a column from people, not from
the App's own server code, so a vendor's reference kept from every reader can
still go out in the call. A file it reads with `readFile` is the file of a row
it can read, in its own tenant; a link's lookup reads its own row's file alone. A public form's lookup reads none. A consent check reads the tenant's consent table before
the model is called:

```ts
sources: { business: ['consent'] },
async lookup({ sources }, input) {
  const consent = await sources.business.consent.find({ subject: input.subject });
  return { consented: Boolean(consent?.granted) };
},
```

A table the person's role cannot read fails the command, not the session, in
words that name the table and the command. Platform-owned tables are never read
in a tenant's context, and a `realm: 'platform'` command looks up global tables
only. A tenant job's lookup reads the same, as its service.

A lookup also knows its tenant: `tenant` is the id of the tenant the command
runs in, the person's own, the one a public form's link placed it in, or the one
a job runs for. A command that names no record (`targets: 'none'`) has it too,
so slow work for that tenant (an outside service keyed by it) happens in
`lookup`, before the transaction, rather than holding the writer in the
handler. A `realm: 'platform'` command's lookup has none: one acting in a tenant
reads it from the input field its `tenant` names.

A public command's lookup on the signed-out intake reads what a visitor of the
placed tenant may see: the `auth.public` grant, its `fields`, and the rows
`resolvePublicRows` chooses, in that tenant only, never under the command's own
read list. A submission the platform triages (an address that places nobody)
finds nothing, and answers as a placed one does, so a public command's answer
must not carry lookup data back to the applicant: a placed submission would
show rows and a triaged one none, and the applicant could tell a valid intake
address from an unknown one. `mistri check` refuses such a
lookup when the App declares no `auth.public`, when it reads a table the grant
does not open or opens only by a record's key (`byKey`), reads a source other
than the App's own, or calls an integration.

### Public intake

A tenant App's [public form](/docs/command-forms/#public-forms) lands in
exactly one tenant. The policy names the profile column holding each tenant's
intake address (`intake: { address: 'intake_address' }`), and the tenant
publishes `/form/<key>?via=<address>`. On the tenant's own mapped host the
form needs no address: the host places it with the address that tenant holds,
and an address there is refused (`400`). One rule places a form's read, its
submission and every saved step. An unknown address, no address on the shared
host, a tenant that holds no address, or a suspended tenant lands with the
platform for triage. An address is 22 to 128 URL-safe characters (letters, digits, `-` and `_`); a shorter or odder value is no address, and its submission lands in triage too. `mistri tenant init` refuses an `intake.address` column that cannot hold one (`varchar(20)`), `mistri check` says so as `[tenant-intake-address]`, and under `mistri dev` the server logs one line when a submission lands in triage because no tenant matched its address, naming the shape problem and never the address. Placed with a tenant, the form's
command inserts and may update that tenant's rows of the tables it declares
under `write`; it never removes one, and triage only inserts. A handler that
calls `db.<table>.remove(…)` is refused with "A public command may not remove
rows": mark the row instead, and remove it from a signed-in command. A form saved on
every step keeps its draft in the tenant where its first step landed.

Where the App lets tenants name themselves (`branding.allow: ['name']`), a public
form reached through a tenant's intake address (`?via=`) wears that tenant's saved
name, as one on its mapped host does. The sign-in page and every other page wear
it only when the host names the tenant; an address that places nobody leaves the
App's own name. Worn, the name is the page's throughout, beside the tenant's logo
and tab icon: the bar, the tab's title and the page's own words (`Sign in · North Clinic`).

Where the App names a human check (`auth.challenge`), every tenant's public
forms ask it, on the shared host and on a mapped one, in the order an ordinary
App's do: the visitor's own budget, then the check, then the App-wide budget.
The check is the App's, one for every tenant; its secret stays in the server.
Behind a proxy, the tenant host believes the proxies `--trust-proxy` names on
these doors as on its sign-in and its API, so each visitor keeps a rate limit
of their own and the check is told the visitor's address; without it every
visitor shares the proxy's ([build and deploy](/docs/build-and-deploy/#a-tenant-app)).

A field that is a choice from a table (`field.choice({ from })`) offers the
rows of the tenant the request places, by the same rule as its submission.
The rows are read as
that tenant's visitor reads them, so the table must be opened under
`auth.public` and chosen by `resolvePublicRows`, and they arrive with the form.
An address that places nobody is offered none. Each tenant's rows are kept
apart until one of them changes, and a change in one tenant drops that
tenant's copy alone; a submission still reads its chosen key in the tenant it
lands in, so another tenant's key is refused at its field.

A [public page](/docs/custom-components/) that runs public commands
(`definePage({ public: true, commands })`) is taken by the same intake: the
[public address](#public-reads) its visitor reads it under (`?via=`) places
each run with that tenant's intake address, as the tenant's mapped host does,
with the same ticket, origin, budgets and human check as on an ordinary App, and
the same triage for an address that places nobody. `mistri check` and the
start refuse, in words naming the page, what intake cannot take: a command that is not
public, belongs to a realm, writes another source or a table that is neither
a tenant's nor the platform's, runs a lookup a visitor's grant cannot carry, or emits
events or effects; and a field that chooses from a table (give it fixed
options). Without `intake.address` such a page is refused as a public form is.

### Public reads

A visitor may browse one tenant's public rows (`auth.public`) by that tenant's
public address, `?via=<address>` on every page, on a clean path prefix when the
policy opts into `public: { address, pathPrefix: 'p' }` (`/<prefix>/<slug>/<view>`),
or on the tenant's mapped host. Standalone tenant Apps can also declare
`tenantDomain` or `hosts` in `mistri.json` (or `hosts` in `createHandler(...)`)
for subdomain and custom-domain routing without needing `mistri suite`.
The policy names the profile column that holds it (`public: { address:
'public_address' }`) and chooses the rows (`resolvePublicRows(visitor)`); the
server adds the tenant, so a visitor reads that tenant's rows and global ones,
never another tenant's or the platform's. `auth.public.read` may not name a
platform-owned resource. An unknown address or a suspended tenant is the
ordinary not-found. Visitors run no command but a public page's (above).

A tenant reads its own addresses from `/api/app` (`addresses: { intake, public
}`), and a custom component turns them into a link with
`useNavigate().publicLink(view)`.

A command does the same with `ctx.publicLink(view)` ([commands](/docs/commands/#a-link-to-a-public-view)).
Its receipt keeps the view's name, and the URL is made when the answer is sent
or the effect delivered: the tenant's mapped host, else the shared one, and
`?via=` with the address the tenant holds at that moment (its intake address
for a public form, its public address for a page or list), so an address rotated
after the command ran is never sent. A tenant that holds no such address gets the
reference back in an answer, and its effect is not delivered.

### A program working for a tenant

A tenant's administrator can hand a program one of the App's service roles
(`api.service.roles`) in a tenant service token
([App API](/docs/app-api/#a-tenant-service-token)). The program reads and runs
commands as that role in that tenant alone. The App's row policies are not
consulted for it, as for a tenant job: they take a member's evidence, which a
service does not have, so a table the role may read is read whole, within the
tenant, and a table it is not granted is refused. Grant a service role only the
tables it should see in full. Its writes are the service's in a record's
history (`service:<role>`). Suspending or deleting the tenant, or taking the
role out of `api.service`, ends the token's authority on its next request.

### What a tenant keeps

Where a feature is served, refused, or kept per tenant, in one table. The
refusal quoted is the one the server gives; the file is where it lives.

| Feature                                                          | In a tenant App                                                                                                                    | Where it is decided                 | Try it                                                 |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------ |
| Record history, `activity()` feeds, notifications and their mail | Per tenant: the tenant whose record it is                                                                                          | `tenant/tenantInbox.ts`             | `mistri check --routes --app .`                        |
| Command effects: `post(...)` and `send(...)`                     | Served; each delivery runs as the tenant it was written for                                                                        | `tenant/tenantFeatureEffects.ts`    | `mistri migrate status --app . --commands commands.ts` |
| Hand-written `defineInbound`                                     | Served at `/api/inbound/<name>/<tenant>`, HMAC-verified and deduplicated per tenant, running a tenant command as the declared principal | `tenant/tenantJobs.ts`              | `mistri check --app . --jobs jobs.mjs`                 |
| An [integration's](/docs/integrations/) webhooks                 | Served at `/api/inbound/<name>/<tenant>`, verified with that tenant's secret                                                       | `tenant/tenantIntegrations.ts`      | `mistri check --app . --jobs jobs.mjs`                 |
| An integration's secrets                                         | Per tenant, sealed under `MISTRI_SECRETS_KEY`                                                                                      | `tenant/tenantIntegrations.ts`      | `mistri check --app . --jobs jobs.mjs`                 |
| Mail in and out (`mail: { receive, send, links }`)               | Served through the jobs module; each message in the tenant its address names ([tenant mail](/docs/tenant-mail/))                   | `tenant/tenantJobs.ts`              | `mistri check --app . --jobs jobs.mjs`                 |
| Jobs at times, timers, workflows, flows from rows                | Per tenant: `realm: 'tenant'` runs once per active tenant, `'platform'` once                                                       | `tenant/tenantJobs.ts`              | `mistri check --app . --jobs jobs.mjs`                 |
| The [App API](/docs/app-api/)'s event feed (`GET /$events`)      | Refused, [`api-event-unsupported`](/docs/check-codes/#api-event-unsupported): "A tenant App delivers its events through webhooks." | `api/apiEventFeed.ts`               | `mistri check --app .`                                 |
| The App API's generic writes                                     | Not served in a tenant App; commands only ([what each kind of App can do](/docs/row-access/#what-each-kind-of-app-can-do))         | `api/apiGenericWrites.ts`           | `mistri check --app .`                                 |
| The App's MCP (`--app-mcp`)                                      | Served; each token binds one membership                                                                                            | `tenant/tenantAuthenticatedHttp.ts` | `mistri --app . --policy policy.mjs --app-mcp`         |
| Custom App routes (`routes/*.route.ts`, `defineRoute`, `defineWebhook`) | Read-only `auth: 'public'` `GET`/`HEAD` routes are served inside tenant and public-grant fencing; authenticated routes, mutating methods, and `defineWebhook` remain refused at validation (`[route-file]`) | `app/appRoutes.ts`                  | `mistri check --app .`                                 |
| Scoped App middleware (`middleware.ts`, `defineMiddleware`)      | Not served on tenant Apps                                                                                                          | `http/customRouteDispatch.ts`       | `mistri check --app .`                                 |

CSV import (the owner injected; a file cannot name a tenant), custom
components and signed-in forms work inside the tenant whose rows they touch. A
machine's timers run in their row's tenant, and startup refuses one on a
global table; flows from rows start only their own tenant's flows. The
[App API](/docs/app-api/) binds each token to one membership. A tenant link
adds a hint after the App's own parameters (`/leads?tab=open&tenant=north`);
the hint is not authority, and `mistri check --routes` prints each realm's
addresses. A natural key may be unique within the tenant,
`UNIQUE (tenant_id, number)`; another tenant's record address opens the
ordinary not-found.

### Who read a tenant's records

When a resource has `audit: { reads: true }`, a tenant's admins (`auth.tenancy.readAudit`
when named, else the roles that edit its domains, else its branding) see
Settings → Reads and `useReadAudit()`: who opened or listed
the organization's audited records, newest first, 50 at a time with Show older.
Filter by person (click a name), resource, record and a day range; a record's
id matches where it was opened and every list that returned it. The rows are the
signed-in tenant's alone, whatever the request names; another member gets 403,
and the platform realm and a support visit get 404. The operator reads every
tenant's with [`mistri audit reads`](/docs/cli/#reading-the-read-audit).

### Sandboxes

Mark a tenant-owned resource `clone: 'config'` (copied, and imported back) or
`clone: 'sample'` (copied when asked), and a tenant's owner can make a
sandbox of their tenant in Manage tenants, try changes there, and approve
importing them back. Any conflict refuses the whole import. A sandbox shows a
Sandbox chip beside its name, and
`mistri tenant clock <sandbox> --ahead 3d` runs its timers ahead of real
time; a live tenant has no such clock. Provision the store once with
`provisionStores(<the database>, { app: { definition } })` from `@mistriwork/mistri/maintenance`, which makes every store the App declares (`only: ['tenant-sandboxes']` names it alone, and is refused for an App that marks no `clone`).

### Server loader ownership guarantees

Every read through a tenant-scoped loader's `db` handle — `select`, `iterate`,
`count`, `aggregate`, references and CTEs — runs inside a single
`REPEATABLE READ` snapshot bound to the caller's active tenant lease. The
runtime intersects every tenant-owned query with the active tenant's ownership
predicate (and under the [PostgreSQL row-security backstop](/docs/databases/),
the database enforces `mistri_tenant` on `mistri.tenant` in parallel).

- **Managed owner columns stay private.** Selecting a server-managed tenant
  owner column explicitly fails with `invalid_result` by design; loaders rely
  on the scoped handle rather than projecting raw owner identifiers.
- **Global and platform resources.** `global` (`read-only`) tables are shared
  across tenants. `platform` tables are excluded from tenant scope and yield no
  rows to tenant readers.
- **Empty results vs. unavailable scope.** A legitimate empty data set returns
  `[]` or `0` with HTTP 200. An expired, missing or mismatched tenant lease
  fails closed with HTTP 403 (`tenant_context_unavailable` or `loader_refused`)
  so callers never mistake an authorization failure for zero records.

### Workforce identity and membership safeguards

- **Subject isolation on email reuse.** OIDC, SAML and SCIM link accounts by
  verified issuer and stable subject (`sub`, `NameID` or `externalId`). When a
  replacement identity inherits a previous person's email address at the same
  provider or issuer, linking is refused (`subject_mismatch` or SCIM `409`)
  both before and after the original user signs in again.
- **Suspension preserved on repeat enrollment.** A repeated SCIM `POST /Users`
  for a deactivated or deleted account keeps suspension active and leaves
  previously retired sessions and tokens revoked until an explicit `PATCH` or
  `PUT` reactivation arrives.
- **Recent sign-in for membership changes.** Granting, replacing or revoking a
  tenant membership (`grantMembership`, `replaceMembership`, `revokeMembership`)
  requires recent authentication (`auth_time` within five minutes). Stale or
  missing authentication timestamps are refused without changing membership
  rows.

## Common mistakes

- The App does not start: the policy's `ownership` and a resource's `owner` disagree → make them say the same column and kind.
- `[claim-in-tenant-app]`: a role has `claims` → grant the membership in the tenant store instead.
- `TenantStoreOfAnotherApp` → a database holds one tenant App; give the second App a database of its own.
- A role's `actions` grant is refused → grant the command the action runs, or `write` on the resource.

## Related

- [Row access](/docs/row-access/): rows scoped within one organization.
- [Roles and field access](/docs/roles/): the grants each membership's role carries.
- `docs/tenant-apps.md`: the full startup contract.
- [Sign in with your identity provider](/docs/identity-providers/): a tenant's own provider.
- [Give a tenant its own domain](/docs/tenant-domains/): a tenant's own address.
