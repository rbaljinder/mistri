---
title: Installable PWAs
description: Install an App with ui.pwa and opt in to scoped offline reads and queued writes.
---

Set `ui.pwa` to `true` for an installable App with an offline fallback page. This setting keeps record data and writes online.

```ts
ui: { pwa: true }
```

## What an opted-in App serves

Nothing is written to disk and nothing joins the first-paint bundle. The
server generates, per App, from its name and its look's grounds:

| Address | What it is |
| --- | --- |
| `/{app}/manifest.webmanifest` | The name, the start URL and scope (the App's home), the look's light ground as `background_color` and `theme_color`, and two PNG icons (`192x192` and `512x512`, `any maskable`). |
| `/{app}/sw.js` | The service worker, with the App's offline page in it. |
| `/{app}/pwa/register.js` | The page's registration, run on load. |
| `/{app}/pwa/offline.js` | The offline queue runtime, served only when `offline.queue` is enabled. |
| `/{app}/pwa/icon-192.png`, `/{app}/pwa/icon-512.png` | The painted icons: the look's dark ground as a rounded square on its light ground, with a light disc. |

An opted-in App's pages carry the manifest link and the registration
script in the head. An App that did not opt in serves none of this: its
manifest and worker addresses answer 404, never the shell page, so a
browser never mistakes a page for a manifest.

The icons are painted, not the App's logo: a logo is a wide mark for a
bar, not a square for a home screen, and no square mark is declared. The
mark is geometric so it is recognizably the App's look without pretending
to be its brand.

## What the worker does

- **Navigations are network-first.** A page load goes to the network, and
  only a failed fetch falls back to the offline page. A navigation is
  never cached: a shell page carries its reader's first paint, and a cached
  one could show one reader's page to the next.
- **Same-scope static files are cache-first.** A file fetched once is
  served from the cache next time. (An App mounted under its id keeps its
  hashed client assets outside the worker's scope, where the server's
  year-long immutable cache already covers them.)
- **API caching is off by default.** With `offline.reads`, the worker can
  cache selected GET responses for the active scope. It skips POST requests,
  authentication, session and token endpoints.
- **Updates retire the old shell.** A new worker takes over at once and
  drops the previous cache, so a theme change — which rewrites the worker
  itself — retires the old icons and offline page with it.

Registration never breaks the page: when the browser has no worker support
or registration fails, the registration script fails silently.

## Mounts

A worker's scope is its script's directory. An App mounted under its id
owns exactly its own addresses. An App mounted at the root owns the whole
base path, so a reader who installed it and then opens a sibling App on
the same origin while offline sees this App's offline page for that
sibling's failed navigation — network-first, so only when the network is
already down, and no App data is involved either way.

## Use data while disconnected

An already open App can keep working through a network interruption. Enable
reads, queued writes or both. A fresh navigation still needs a connection to
load the App.

```ts
ui: {
  pwa: {
    offline: {
      reads: true,
      queue: true,
      queueMaxAgeMs: 3_600_000, // expire pending writes after one hour
    },
  },
}
```

| Option | What happens when the connection drops |
| --- | --- |
| `reads` | A failed fetch can reuse a matching successful GET for rows, records, views, dashboards, App metadata or references. The worker tries the network first. An HTTP refusal still reaches the reader. |
| `queue` | An eligible write — record updates (`/api/update`), inserts (`/api/insert`), confirmed deletes, and business commands (`/api/commands/execute`, `/api/run`) — waits on the device when disconnected. Eligible one-click commands pre-cache their target revision while online so clicking them offline queues immediately with the command's idempotency key; commands marked `offline: 'reject'` stay online-only. |

The read cache defaults to 200 responses per scope for up to 24 hours.
Use `maxEntries` and `maxAgeMs` to change those limits. Sign-out clears
offline data. Consider what data may be stored on a shared device before
enabling either option.

When the browser comes back online, the queue retries pending writes in
order with their idempotency keys and expected record revisions.
Conflicts (such as `stale_record`) are set aside for review so you can
retry or discard after checking the current record.
A new record is named with a key each time it is saved, and the server keeps a
receipt of that key in the record's own transaction. A record that was saved,
but whose answer was lost, is sent again and answered from the receipt: there
is one record. The receipts need their store, `insert-receipts`, on each
database the App adds records to: `mistri migrate stores up --app <dir>` makes
it. Without it nothing is refused, and such a record is saved twice. A receipt
is kept for thirty days. A new record with a file attached is not queued.

Queued writes have no age limit by default. Set `queueMaxAgeMs` to prevent
old changes from replaying after a long interruption.

## See also

- [Status & roadmap](/docs/status/): stable and preview features.
- [The App DSL: ui](/docs/dsl-ui/): the `ui.pwa` key.
