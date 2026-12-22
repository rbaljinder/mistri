# Brief: <App name>

Status: draft | approved by <name> on <date>

## What I heard

- **Purpose:** <one sentence>
- **People and roles:** <who, and what each may do>
- **Tenancy:** one organization | many, each seeing only their own rows
- **Domain:** <the things, their relations and life cycles, in the person's words>
- **Rules and journeys:** <what is refused; the two or three journeys that must work>
- **Data:** new | existing (<where>), SQLite | PostgreSQL, imports <none | what>, sample data <believable | none>
- **Outside world:** <public pages or forms, email, integrations, API, reports; or none>
- **Look and feel:** <built-in look, reference, density, brand color, logo, dark mode, phone>
- **Locale:** <language, currency, dates>

Assumed, not asked (strike what is wrong): <list, or none>

## What I will build

**What Mistri already handles**

- <request> → <existing App configuration or built-in and the guide checked>. <Specific work left for this App, if any.>

**Schema** (one line per thing: fields, references, states)

- <thing>: <fields>; belongs to <thing>; states <a → b → c>

**Screens** (the nav, in order — at most 16 entries across 3–4 groups; create forms stay on list actions / command palette, not in the sidebar)

1. <Signature home / cockpit: hero or KPI strip, live signals, waiting work>
2. <List: 4–7 columns, tabs, search>
3. <Record page: what is on it, what it links to>

**Commands** (each with what it refuses)

- <Name> on <thing>, where <condition>: <what it changes>. Refuses: <rule in the reader's words>.

**Roles and access**

| Role | Reads | Writes | Runs |
| --- | --- | --- | --- |
| <role> | <things or all> | <things or none> | <commands> |

**Brand & theme direction:** <built-in preset (`signal`, `graphite`, `porcelain`, `storefront`, `parlor`, `lumen`, …) or `defineTheme`, brand `accent` hex or palette, custom SVG `ui.logo` mark, density, and the signature home screen's focal visual>

**Not in this build:** <what the person asked about that waits, and why>

## Machine block

`npx @mistriwork/mistri new --brief BRIEF.md ./app` reads this block and nothing else of the document.

```json mistri-brief
{
  "app": { "name": "<App name>", "theme": "lumen", "logo": "calendar" },
  "entities": {
    "client": { "name": "text!", "email": "email unique", "phone": "phone" },
    "booking": {
      "client": "ref client!",
      "scheduled_at": "datetime!",
      "status": "choice requested|confirmed|done =requested"
    }
  },
  "roles": {
    "staff": { "label": "Staff", "read": true, "write": ["booking"], "commands": [] },
    "admin": { "label": "Admin", "read": true, "write": true, "commands": ["confirmBooking"] }
  },
  "commands": [
    {
      "id": "confirmBooking",
      "on": "booking",
      "label": "Confirm",
      "when": "status = requested",
      "set": { "status": "confirmed" },
      "refuse": ["<a rule, in the reader's words>"]
    }
  ]
}
```
