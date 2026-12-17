---
title: Preview a batch of customer notices
description: Check consent, repeated recipients and projected sending limits for queued customer email without claiming or sending it.
---

Use `mistri mail preview` to inspect the [contact email](/docs/email/#mail-to-an-address-a-record-holds) queued by an App’s `notify.send` rules. The report excludes account notifications, password resets and other channels.

## Inspect one queue

After a write commits, run this against the App’s integrations store while the delivery worker is stopped. Use the App ID from its declaration.

```sh
mistri mail preview desk --store ./desk.db
mistri mail preview desk --store ./desk.db --tenant north --json
```

For PostgreSQL, set `MISTRI_MAIL_STORE` to the database URL and omit `--store`. The preview reads up to 32 due contact emails in one scope by default. Use `--limit 128` for a larger sample, up to 256. The JSON fields `at` (Unix milliseconds), `totals` (counts by decision) and `hasMore` describe this reading. The preview applies the limits in queue order across the entire sample. Omitting `--tenant` selects only the non-tenant scope. It never leases or sends mail. A live worker can still deliver while you inspect the queue.

## Read the report

Suppose three orders shipped. The first and third belong to the same buyer. The second buyer opted out. A report might read like this.

```text
Preview only · 3 due · 2 recipients · 2 eligible · 1 suppressed
#1 · attempt 1 · eligible if delivered now
#2 · attempt 1 · recipient unsubscribed
#3 · attempt 1 · eligible if delivered now · same recipient as #1
```

Use `--json` for the decision codes.

| Decision | What it means |
| --- | --- |
| `eligible` | The notice passes the current checks. Delivery can still fail. |
| `opted_out` | The recipient unsubscribed. An opt-out takes precedence over recorded consent. |
| `no_consent` | Neither the queued rule nor the channel records consent. |
| `unproven` | A public submission did not prove control of the address. |
| `address_limit` | Five messages to this address in 24 hours would already use the allowance. |
| `tenant_limit` | This App has a limit of 500 messages per hour in this scope. |

## What can change before delivery

The report uses positions instead of addresses, message keys and bodies. `repeatOf: 2` means the same recipient appeared at position 2. Two distinct events can both deserve delivery. The projection counts each eligible message against the remaining limits and assumes those sends succeed. `hasMore` indicates a longer queue. Each delivery attempt checks opt-outs and limits again, including retries.
