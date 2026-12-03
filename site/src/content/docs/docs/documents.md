---
title: Documents
description: Put a record on paper, an invoice, a packing slip or a payslip, printed by the browser and saved as a PDF from its print dialog.
keywords: [document, documents, invoice, packing slip, payslip, quote, print, pdf, paper, letter, a4, letterhead]
---

Put a record on paper, an invoice, a packing slip or a payslip, printed by the browser and saved as a PDF from its print dialog.

```ts
invoice: document(
  'sales_order',
  [
    fields(['customer_id', 'customer_id.email'], { title: 'Billed to', presentation: 'facts', width: 'third' }),
    fields(['ship_name', 'ship_address', 'ship_city', 'ship_state', 'ship_zip'], { title: 'Ship to', presentation: 'facts', width: 'third' }),
    fields(['placed_at', 'shipping_method', 'financial_status', 'note'], { presentation: 'properties', width: 'third' }),
    related('Items', 'order_line', 'sales_order_id', { show: ['sku', 'description', 'quantity', 'unit_price_amount', 'line_amount'], sort: 'line_no' }),
    note('Thank you for shopping with us.', { variant: 'quiet', width: 'half' }),
    fields(['subtotal_amount', 'discount_amount', 'shipping_amount', 'tax_amount', 'total_amount'], { presentation: 'table', width: 'half' }),
  ],
  { label: 'Invoice', number: 'id', description: 'Alder Goods Co.\n214 Alder Street, Portland, OR 97204' },
),
```
<!-- no sample: no shipped App declares a document -->

A document is a page in `pages`, keyed like any other. It is offered as a verb in its record's **More** menu, and it lives at the record's address followed by its key: `/shop/orders/1696/invoice`. It never appears in the menu, and a record never opens on it.

## What it takes

| Key | What it says |
| --- | --- |
| `label` | The document's name. It is the verb on the record and the sheet's heading. |
| `number` | The field whose value is the document's number. A reference path works (`pay_run_id.reference`). If it is left out, the record's name is used. |
| `size` | `'a4'` or `'letter'`. If it is left out, the size follows the App's locale: Letter in North America and the Philippines, A4 elsewhere. |
| `description` | The sender's lines under the letterhead's name, such as an address or a registration number. Line breaks are kept. |

The letterhead is the App's own mark and name. A tenant's uploaded logo replaces the mark.

## Sections on paper

A document draws three kinds of section: `fields`, related lists (as lines, or over a file resource as pictures) and notes. They are placed side by side with `width` and the offsets, on the same twelve columns a page uses.

- **Fields** take the shape their `presentation` names:
  - a summary (the default) is label over value;
  - `properties` sets the caption beside the value;
  - `facts` is an address, one value per line, with `city`, `region` (or state) and `postal` (or ZIP/postcode) fields joined on one line — grouped per dot-prefix when dot-prefixed paths are listed together (so `customer_id.city`, `customer_id.region` and `customer_id.postal` join without crossing into another prefix);
  - `table` is the totals: a zero is left out, and the last row, the sum owed, sits under a rule;
  - `headline` shows one figure large, such as the amount due or the net pay.
  - in a summary or `properties`, long text (an order's note, a review's summary) sits under its caption across the
    section's width, as a paragraph.
- **A related list** is every line of the record, up to 500, found by `whose` or, as on a page, by a match (`{ same: ['sales_order_id'] }`, the lines that share the record's order). It is drawn as a table whose header repeats on each sheet, with figures right-aligned in tabular numerals and money to the cent. Its `totals` are said once, under the last line.
- **A related list of pictures** is a related list over a [file resource](/docs/file-storage/) with `presentation: 'gallery'`: `related('Photos', 'visit_photo', 'visit_id', { presentation: 'gallery' })`. The pictures are drawn in a grid, each whole in its frame (never cropped) with its text columns as its words, and each is read as the reader reads it: under their grants, and in a tenant App on their lease, so the sheet shows a reader no picture the record's own page would not. A sheet reads the first 24 pictures unless `limit` says otherwise, and says when there are more. There is no lightbox, upload or rename on paper.
- **A note** holds the terms, a thank-you or how to pay. `variant: 'quiet'` sets it as small print.

A value on paper is said as the App dresses it, with three exceptions. A date is its day ("Sep 4, 2026"), never "yesterday" or "13 days ago", and a moment is its day, time and zone, so the sheet says the same words on any day and for any reader. A status is its plain word. Money is shown to the cent. The sheet is ink on white in every look and in dark mode, and a [custom value component](/docs/custom-components/) drawn on it inherits paper's inks. Printed, it is the sheet alone: no navigation, bar or skip link. Multi-page prints include `@page` running headers on pages 2 and onward — the document title and number on the top left and a `page / pages` counter on the top right — omitted on page 1.

Paper refuses whatever operates a screen: the aside, tabs, actions, row actions, editing or cards. `mistri check` names each one under the [`document`](/docs/check-codes/) code.

## Who sees it

A document is read the way the record's own page is read. It uses the same grants, the same field grants, the same row scope and, in a tenant App, the same tenant. A reader who cannot read the record gets nothing. In a tenant App, a member asking for another tenant's record is told it is not found, exactly as on the record's page. Nothing is rendered on the server: **Print / Save as PDF** opens the browser's print dialog.

## Related

- [Record pages](/docs/pages/): the sections a document reuses.
- [Roles](/docs/roles/): the grants a document is read under.
- [Check codes](/docs/check-codes/): the `document` code that names what paper refuses.
