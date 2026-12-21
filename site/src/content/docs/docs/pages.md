---
title: Record pages
description: Show one record with everything around it, its head, figures, child lists as tabs and a side panel, on one page per table.
keywords: [record page, detail page, page, sections, related list, header, aside, history, tabs, profile]
---

Show one record with everything around it, its head, figures, child lists as tabs and a side panel, on one page per table.

```ts title="examples/apps/lintel/pages/lease.ts"
export default page(
  'lease',
  [
    header({
      status: 'status',
      facts: ['start_on', 'end_on', 'rent', 'deposit'],
      // …
    }),
    // …
    card('Home', 'unit_id', ['property_id', 'bedrooms', 'sqft']),
    // …
    history(),
  ],
  { listTabs: true },
) satisfies Page;
```

See it in the sample (`examples/apps/lintel/pages/lease.ts:9`) (abridged: the full page adds the figures with a note under each, the charges and payments as related lists and the resident's card). A file in `pages/` whose default export is a page is that page, keyed by its name (`pages/lease.ts` is `lease`), with no list in `app.ts`; `mistri check` lists each page it found by its file. A `pages/` module with no default export is one the pages import.

![A Lintel lease: the home's name and the lease's status, its dates, rent and deposit, Give notice and Add charge, the status stepper, the balance due beside what was charged and paid, its charges, and the home and the resident beside them.](../../../assets/guide/pages.webp)

## What you'll see

- The head: the status as a toned chip beside the name, the start, end, rent and deposit under it, and the record's actions, the forward one filled and `destructive` ones apart; the lease's machine draws its stepper over the figures.
- Related lists below the figures: one tab strip, as this page asks with `listTabs: true`, each tab saying how many rows it holds, the open tab in the address (`/leases/1/charges`), and a closed tab never fetched; without it they stack, each saying its count beside its heading. The lease's own Add charge stands in the charges' head (`actions: ['addCharge']`), where a charge is read.
- The aside & showcase PDP/VDP mode: the parent as a card, `current()` for the one child that matters now, and an inline-editable `properties` rail — or, with `layout: 'showcase'` / `ui.shell.layout: 'storefront'`, an orientation-aware `Gallery` (portrait `3/4` left rail vs landscape `4/3` strip) beside a sticky buy-box with compare-at pricing ([Storefront & commerce](/docs/storefront/)).

![Storefront PDP detail view with orientation-aware 3/4 vertical thumbnail rail, sticky buy-box with compare-at price and Reserve CTA, and two-column hairline specification table.](../../../assets/guide/storefront-pdp-light.webp)

## When to use it, and when not

- Use a page for any table people open one row of; a table with no page opens on this same anatomy, drawn from the schema, and the scaffold writes one.
- Use an [overview page](/docs/compose-overview/) (`aside: false`, a summary of five, a chart) for a person or a company read as a profile.
- Use a [list](/docs/lists/) with `open: 'drawer'` instead when a glance is enough, and a [dashboard](/docs/dashboards/) for figures across many records.

## The aside and the layout

A page that declares no `region: 'aside'` section gets one: the record's remaining readable fields, those no section already shows, as a `properties` rail titled by the resource's `noun` ("Bike"). Nothing remaining draws none; `page('bike', [...], { aside: false })` leaves it out, and `mistri check --defaults` says per page which fields it draws or why none. Write your own aside to say it differently. A page whose record is a thread, a thing for sale or something read says so with `layout` in its options, or is given it from its sections when it names none ([design a record page](/docs/compose-record-page/) says how), and the regions move to suit it: `'conversation'` keeps one `timeline` last in the main column at a reading measure with the record and any related list beside it (Lintel's repairs, `examples/apps/lintel/pages/maintenance_request.ts:37`); `'showcase'` puts a `gallery` first with a panel of one to three aside sections (the price) beside it, so a phone reads the price after the photos (its homes and buildings, and [Storefront PDP/VDP](/docs/storefront/)); `'article'` is one column at `--page-measure` (70ch) with no aside (Tick's task). What a layout cannot place is refused with its fix ([`layout-conversation`](/docs/check-codes/#layout-conversation) and the rest); [design a record page](/docs/compose-record-page/) says which to pick.

## Options

| Section | What it draws | Status |
| --- | --- | --- |
| `header({ status, facts, primary, destructive, actions })` | The head: a status chip, up to twelve facts (the first six in the line, the rest in a More under it), the verbs in order; `actions: [...]` names the ones drawn and the rest wait in More | Stable |
| `fields(show, { presentation, editable, notes })` | The record's own values: `summary` (the main column's default), `properties` (the aside's), `facts`, `table`; `editable: true` changes a property in place through the action that sets it; a summary's `notes: { balance: 'Charges still open' }` says a line under a figure, what it counts | Stable |
| `card`, `headline`, `current` | Aside boxes: referenced record card (`card('Sold by', 'dealer_id', …)`), large price/figure with optional compare-at `was` and CTAs (`headline`), or single top related row (`current`) | Stable |
| `related(title, from, whose \| { same, near }, opts)` | Rows pointing at or sharing keys with the record (`{ same: ['account_id'] }`, `near: { price: 0.25 }`; own record omitted): `show`, `query`, `sort`, `create`, `totals`, `empty`, `group`, `rowActions`, `presentation: cards(…)` | Stable |
| `metric`, `chart`, `breakdown`, `timeline`, `history()`, `embed`, `note`, `custom` | Dashboard figures (`whose`, `format: 'percent'`, `unit`), multi-table `timeline` (with `newest: 'last'`, pinned `composer` + `templates`, `tone`/`compact`/`side`, and `reactions`), `history()`, embedded list, guidance, or [your component](/docs/custom-components/) | Stable |

`card()`, `current()` and `history()` stand in the aside (`region: 'main'` moves them below). Every section takes `region`, `width`, `tab`, and `when` (`when: 'status = converted'` or reference path). A `related` `create` prefills parent keys, `defaults`, and `prefill` from the record. `history()` uses the record-history store (`mistri migrate stores up --app <dir>` or `provisionStores(db, { only: ['record-history'] })`). Full API: [pages reference](/docs/dsl-pages/).

## Common mistakes

- `[unknown-action]` for `header({ primary: 'renew' })` → name an action the resource keys (`actions: { renew: action(…) }`); a `string` variable does not compile, write the id.
- `[not-a-reference]` on `related(…, 'task', 'owner_id')` → `whose` is the child's foreign key to this table; [relationships](/docs/relationships/) lists them.
- `aside-summary` or `aside-columns` from `mistri shot` → four figures and four short columns fit beside an aside; show fewer, or `shell: { placement: 'top' }`.
- `excludeSelf` is refused → siblings are `related(title, table, { same: [column] })`.

## Related

- [Design a record page](/docs/compose-record-page/): the one skeleton, and why each part sits where it does.
- [Actions](/docs/actions/): the verbs the head draws, and the machine behind the stepper.
- [Relationships](/docs/relationships/): what `whose` and `about` follow.
