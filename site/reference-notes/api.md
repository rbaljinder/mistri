```ts
import { expose } from '@mistriwork/mistri/app';

api: {
  version: 1,
  roles: ['operator'],
  integers: 'decimal-string',
  requestsPerMinute: 120,
  explorer: true,
  resources: { item: expose(['id', 'name'], { filters: ['name'], sorts: ['id'] }) },
  views: ['open-items'],
  commands: ['change'],
},
```

Declaring `api` opens the App's HTTP API routes automatically on single-App
startup, on loopback unless `network: true` is also declared and the server
listens beyond loopback. `version`, `roles`, `integers` (`'decimal-string'` or
`'number'`) and `requestsPerMinute` are required; commands are served from the
App's auto-discovered `commands.ts` (or `--commands`).

Use `auto: true` (or `{ resources?, writes?, views?, commands?, events?,
exclude? }`) to derive exposure from the App's declared resources, views,
commands and role grants, with explicit `resources`, `views`, `commands` and
`events` overriding or extending it. `explorer: true` serves the self-hosted
OpenAPI Explorer at `/$docs`, and `publicSpec: true` serves `/$openapi` without
a token. In row-policy and tenant Apps, `scopes` narrows a token to one key row,
and in tenant Apps `service` names the `service: true` roles a tenant
administrator may issue to a program. Every exposure is checked against the
catalog and recorded in `authority.lock`. See [App API](/docs/app-api/) and
[Build an API](/docs/build-an-api/).
