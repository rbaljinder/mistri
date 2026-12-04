# `@mistriwork/search-typesense`

Typesense search provider pack for [mistri](https://mistriwork.dev) Apps.

Every request runs through mistri's SSRF-protected egress layer with zero external SDK dependencies. Search is an index, never a source of truth: Typesense returns matching primary keys, and mistri re-reads every row from your database under the reader's grants and row policy.

## Install

```bash
npm install @mistriwork/search-typesense
```

## Usage

Plug the provider into your embedded server with `createHandler({ search })`:

```ts
import { createHandler } from '@mistriwork/mistri/handler';
import { typesenseSearch, typesenseConnectionOf } from '@mistriwork/search-typesense';

const search = typesenseSearch([
  typesenseConnectionOf(
    {
      name: 'catalog',
      url: '${TYPESENSE_URL}',
      auth: { apiKey: '${TYPESENSE_API_KEY}' },
      collectionPrefix: 'shop',
    },
    'catalog search',
  ),
]);

const handler = createHandler({
  app: './app.ts',
  search,
});
```

Or wire it directly onto a `Registry` with `plugSearch` from `@mistriwork/mistri/search`.

In `app.ts`, point each searchable resource at the connection name:

```ts
resources: {
  products: {
    search: {
      connection: 'catalog',
      fields: ['name', 'sku', 'description'],
    },
  },
}
```

## Configuration (`TypesenseConnectionConfig`)

| Field | Description |
| --- | --- |
| `name` | Connection name referenced by `resources.<t>.search.connection`. |
| `url` | Typesense base URL (`https://...`; supports `${ENV_VAR}` expansion). |
| `auth` | Optional `{ apiKey: '${TYPESENSE_API_KEY}' }`. |
| `collectionPrefix` | Prefix for `<prefix>_<app>_<resource>` collections (default `mistri`). |
| `insecure` | Allow `http://` on a trusted internal network. |
| `allowLinkLocal` | Allow link-local addresses under egress policy. |
