---
title: Build and deploy
description: Check and bundle an App once in CI with mistri build, then run that build in a container behind a load balancer.
---

Check and bundle an App once in CI with mistri build, then run that build in a container behind a load balancer.

```sh
npx @mistriwork/mistri build --app ./my-app --config ./mistri.json   # typecheck, validate, bundle
npx @mistriwork/mistri migrate up --config ./mistri.json --migrations ./my-app/migrations
npx @mistriwork/mistri migrate stores up --config ./mistri.json --app ./build/my-app  # the stores its commands and jobs use
npx @mistriwork/mistri --config ./mistri.json --app ./build/my-app  # served with the entries it was built with
```

<!-- no picture: a build serves the same pages as the source; nothing on screen changes. -->

## What you'll see

- One line per step (typecheck, validation, bundle, database), and an exit code that names the first that failed. The typecheck runs the TypeScript installed in the App's project, which must be 7 or later (the native compiler; `npm i -D typescript`); an older one fails the step. Set `MISTRI_TYPECHECK=bun` to run Bun 1.5's `bun check` instead. mistri itself needs Node 24 or newer (the generated Dockerfile pins a Node 24 Alpine image, or Bun 1.5 with `--runtime bun|bun-aot`).
- A `build/my-app/` directory that starts without TypeScript, a watcher or a compile, and is byte for byte the same on every run of the same source.
- A server that re-hashes the build before serving it, and refuses a changed file or a different mistri version. It serves the commands, jobs and policy the build bundled, and says so on its startup line (`commands, jobs from: build`); a `--commands`, `--jobs` or `--policy` you give must name the build's own `server/<kind>.mjs`.

## When to use it

- Use a build for production: the start-time work is done once, in CI, and a broken App never reaches a server.
- Run the App from its source directory instead while you build it: a save reloads it, and the build is optional.

## Options

| Flag | Does | Default |
| --- | --- | --- |
| `--app <dir>` | The App; its manifest, `pages/` and `authority.lock` travel together | required |
| `--out <dir>` | Where the build goes; replaced only when every step passes | `build/<dir name>` in the current directory, as every path on the command line is; `<dir name>-build` beside an App built from its own directory |
| `--config <path>` | Also runs the database checks and writes the schema types | skipped |
| `--commands`, `--jobs`, `--policy` | The server entries a start takes, bundled | the `commands.ts` beside the App |

| Exit | Meaning |
| --- | --- |
| `0` | Built |
| `1` | Could not build: a bad flag, no `--app`, an `--out` it will not replace |
| `2` | Typecheck errors |
| `3` | Validation: the App does not load, its `authority.lock` is stale, or the database check found problems |
| `4` | Bundle: a module could not be resolved or transformed |

The bundler is [Rolldown](https://rolldown.rs), an optional dev dependency; without it each module is type-stripped on its own. Bundles keep source maps: run Node with `NODE_OPTIONS=--enable-source-maps` and a stack trace names the App's TypeScript line.

## From a script or CI

Run mistri from a script with the command the package installs,
`node_modules/.bin/mistri` (`npx @mistriwork/mistri` resolves to the same file,
and a package script or `npm exec` finds it on `PATH`). That command, its flags
and its exit codes are the supported interface ([compatibility](/docs/compatibility/#stable)).
The file it points at, `dist/server/index.js`, is internal and may move in any
release: do not spawn it with `node`, and do not import from `dist/`.

```sh
./node_modules/.bin/mistri --version
./node_modules/.bin/mistri check --app ./my-app --config ./mistri.json --json > check.json
./node_modules/.bin/mistri build --app ./my-app --out build/my-app || exit $?
```

Read the result from the exit code first (the table above for `build`;
`mistri check --help` for `check`), then from the files below. A script that
needs a build's identity reads `mistri-build.json`, which `mistri build`
writes at the top of the build directory. These fields are the ones a script
may rely on:

| Field | Holds |
| --- | --- |
| `format` | `1`. A different number is a manifest this mistri does not read |
| `mistri` | The mistri version that made the build; only that version serves it |
| `app.id`, `app.name` | The App's id and name |
| `id` | The build's fingerprint (16 hex), the same on any machine that builds the same source, and the `build` that `/readyz` reports from a server running it |
| `checks.typecheck.status` | `passed`, `skipped` or `none` |
| `checks.database.status` | `passed` or `skipped` |
| `checks.validation` | Always `passed`: a build that fails validation is never written |
| `entries` | The bundled server entries by kind (`commands`, `jobs`, `policy`), each a path relative to the build; a kind that is absent was not bundled |
| `outputs.types` | The schema types file, when the build was given `--config` |

Every other field (`node`, `bundler`, `sha256`, the `detail` text of a check,
the other keys of `outputs`) is internal: it is how mistri verifies and reads
its own build, and may change in any release. Do not edit a build, and do not
copy files out of one: a file whose hash differs from `sha256` makes the server
refuse the whole build. A new key may appear in the manifest; a script ignores
keys it does not know.

*Proved by:* `test/app-build-cli.test.ts` (the manifest's `checks`, `outputs.types` and a refused build),
`packages/mistri/src/server/app/appBuild.ts` (the format and version check a server makes).

## In a container

Build in one stage; ship the build and the pruned `node_modules`:

```dockerfile
FROM node:24-alpine AS build
WORKDIR /srv
COPY package.json package-lock.json ./
RUN npm ci
COPY my-app ./my-app
RUN npx @mistriwork/mistri build --app my-app --out build/my-app --commands my-app/commands.ts
RUN npm prune --omit=dev

FROM node:24-alpine
RUN apk add --no-cache tini
WORKDIR /srv
ENV NODE_ENV=production
COPY --from=build /srv/package.json ./
COPY --from=build /srv/node_modules ./node_modules
COPY --from=build /srv/build ./build
USER node
ENTRYPOINT ["/sbin/tini", "--", "node_modules/.bin/mistri"]
CMD ["--host", "0.0.0.0", "--config", "/config/mistri.json", \
     "--app", "build/my-app", "--commands", "build/my-app/server/commands.mjs"]
```

`mistri build --app my-app --commands my-app/commands.ts --dockerfile Dockerfile` writes that file for you from the same options: the build stage runs the build you named, and the runtime stage is tini, uid 1000, `--host 0.0.0.0`, `PORT` (the platform's, else 4111) and a health check on `/healthz`. Pass `--runtime bun` for a Bun 1.5 Alpine image or `--runtime bun-aot` to compile Mistri's slim server ahead of time to an AOT program on Bun 1.5 slim (`--runtime node` is the default). Nothing is built by the command itself; run `docker build .` from the project root, where `package.json` and `package-lock.json` are. A `--config` is copied to `/config/mistri.json` and read at start, so keep every secret in it a `${NAME}`.

A build can sit anywhere — beside the App, or copied away from the project that made it: its `mistri/…` imports are answered by the mistri that serves it, the one version it is pinned to. Only a package the App installed itself needs a `node_modules` above the build.

The build stage has no database, so also run `mistri build --config …` against a staging database in CI. `examples/docker` builds Tick this way, and `docs/deploy.md` covers binding, publishing and allowed hosts.

On Cloudflare Containers, Google Cloud Run, or AWS ECS Fargate, `mistri deploy` handles planning, migrations, image push, rollout verification, and rollback. See [Deploy to Cloudflare](#deploy-to-cloudflare), [Deploy to Google Cloud Run](#deploy-to-google-cloud-run), and [Deploy to AWS ECS Fargate](#deploy-to-aws-ecs-fargate).

## Recover a release

Run `mistri deploy status` to compare the live fingerprint with the ledger.
Preview the target with `mistri deploy rollback --dry-run` using the same
target, environment and directory as the original deploy. After a failure,
the default is the last successful release. After success, rollback steps
back one successful build from the active release, including when a previous
rollback made that release active. To choose a deployment explicitly, pass
its full ID or a unique prefix from the 50 most recent records.

A rollback changes the code and checks the restored deployment ID, build ID
and smoke test. Migrations stay in place. A contract batch can commit one
file and then fail on a later step. Mistri records that risk before the
batch starts and refuses a return to earlier code, even if the batch failed.
Inspect migration history and roll forward with a compatible build.

## Deploy to Cloudflare

`mistri deploy` checks, migrates, deploys and verifies an App on Cloudflare Containers: a Worker in front of one always-on container, with `wrangler` as your devDependency.

```sh
npx @mistriwork/mistri deploy init cloudflare --app ./my-app --config ./mistri.json  # writes deploy/cloudflare/, creates nothing
cd deploy/cloudflare && npm install && npx wrangler secret put BETTER_AUTH_SECRET     # and each secret init names, and MISTRI_RESTART_TOKEN
npx @mistriwork/mistri deploy --dry-run    # the plan: check, secrets, pending migrations, backup check
npx @mistriwork/mistri deploy              # confirm, then build, migrate, wrangler deploy, wait for the new container
npx @mistriwork/mistri deploy status       # the live fingerprint, recent deploys, the newest five Cloudflare deployments
npx @mistriwork/mistri deploy verify       # re-check the newest deploy against /readyz and the smoke, and correct its record
npx @mistriwork/mistri deploy rollback     # restore a release and verify it
```

A deploy is done when `/readyz` reports the new deploy's id and the new build's id, not when the Worker is uploaded. The build id is a fingerprint of the build's inputs (the App's files, `package.json`, `package-lock.json` and the mistri version), so your machine and the image agree on it without building identical bytes. Migrations run from your machine before the code changes, so they must be expand-only. The versioned migrations go over `--migrate-url` (or `MISTRI_MIGRATE_URL`), a direct database address. The App's own stores (`migrate stores up`) do not: they use the store URLs the App's config names, read from the environment you run `mistri deploy` in, so set those variables there too; a step marked `-- mistri: contract` is its own later deploy (`--allow-contract`). `--backup-check <cmd>` refuses on a non-zero exit, and `--smoke <cmd>` runs your own check afterwards. Cloudflare Containers do not autoscale: this runs one instance. `wrangler deploy` does not replace a running container under the `durable_object` scheduling policy, so the container class (`@mistriwork/cloudflare`) records what it started the container with and, once its Durable Object runs the new Worker version, replaces a container whose image or deploy id differs. The platform moves a running Durable Object onto a new Worker version only after about five minutes, so the Worker stamps its version on the token-carrying probe and its own once-a-minute tick, and an object behind it resets itself: a roll takes under a minute. The roll polls `/readyz` and a token-gated `GET /__mistri/status` every 5 seconds (at `MISTRI_PUBLIC_URL`, which must be `https://`, or `http://` on localhost only, since the token travels with it), prints a timeline of what it sees, and sends the restart only if the container still lags the Durable Object after a minute. Add `"version_metadata": { "binding": "CF_VERSION_METADATA" }` to an older `wrangler.jsonc` to have the probe report the Worker version. If the roll or the smoke fails after `wrangler deploy`, the new Worker is already serving: fix the cause, then `mistri deploy verify` (add `--roll` to fall back to a restart if the container lags) or `mistri deploy rollback`. `wrangler` reads its login from `$XDG_CONFIG_HOME/.wrangler` when that is set, so a shell whose `XDG_CONFIG_HOME` differs from the one used at `wrangler login` reports "not logged in".

## Deploy to Google Cloud Run

`mistri deploy init cloudrun` scaffolds `deploy/cloudrun/` (`mistri-deploy.json`, `cloudrun.json`, and a reference `service.yaml`) with Mistri's Cloud Run defaults: `port: 4111`, `memory: "1Gi"`, `timeoutSeconds: 900`, `minInstances: 1`, `cpuAlwaysAllocated: true` (so background jobs, timers, and SSE do not stall), `MISTRI_TRUST_PROXY_HOPS=1`, and `MISTRI_DRAIN_DELAY=0` / `MISTRI_SHUTDOWN_GRACE=8` (fitting inside Cloud Run's fixed 10-second SIGTERM window).

```sh
npx @mistriwork/mistri deploy init cloudrun --app ./my-app --config ./mistri.json
# Edit deploy/cloudrun/cloudrun.json with your GCP project, region, Artifact Registry image, and url.
# Create each secret in Google Secret Manager (`gcloud secrets create <NAME> --data-file=-`).
npx @mistriwork/mistri deploy --target cloudrun --dry-run
npx @mistriwork/mistri deploy --target cloudrun
npx @mistriwork/mistri deploy status --target cloudrun
npx @mistriwork/mistri deploy rollback --target cloudrun
npx @mistriwork/mistri deploy logs --target cloudrun
```

The plan runs `mistri check --deploy --target cloudrun`, verifies `minInstances >= 1`, `maxInstances >= minInstances`, `timeoutSeconds` within `1..3600` (warning below `600s` for SSE), proxy-trust settings, and `drain + grace < 10s`, and checks that every required secret exists in Secret Manager by name via `gcloud secrets list --format=json` (values are never read). On deploy it builds and pushes a `linux/amd64` container image via `docker buildx build --push`, deploys a new revision with `gcloud run deploy --port <port> --timeout <timeoutSeconds>` (using gcloud custom-delimiter escaping when `MISTRI_ALLOWED_HOSTS` contains commas and mounting any present optional rotation secrets such as `MISTRI_FORM_KEY_PREVIOUS` or `MISTRI_SECRETS_KEY_PREVIOUS`), waits for `/readyz` to report the new deploy and build ids, and records the Cloud Run revision in `__mistri_deploys`. `rollback` shifts 100% traffic back to the previous revision via `gcloud run services update-traffic` (refusing past any contract migration).

## Deploy to AWS ECS Fargate

`mistri deploy init ecs` scaffolds `deploy/ecs/` (`mistri-deploy.json`, `ecs.json`, and `task-definition.template.json`) with Fargate `ARM64` defaults, `stopTimeout: 30`, `MISTRI_DRAIN_DELAY=0` / `MISTRI_SHUTDOWN_GRACE=20`, `MISTRI_TRUST_PROXY` for your VPC/ALB CIDR, `taskRoleArn` for S3 bucket access without static IAM keys, a `MISTRI_BASE_PATH`-aware container `healthCheck`, and AWS Secrets Manager `valueFrom` entries.

```sh
npx @mistriwork/mistri deploy init ecs --app ./my-app --config ./mistri.json
# Edit deploy/ecs/ecs.json and deploy/ecs/task-definition.template.json with your AWS account id, ECR image, roles, and ALB url.
# Create each secret in AWS Secrets Manager (`aws secretsmanager create-secret --name <prefix><NAME> ...`).
npx @mistriwork/mistri deploy --target ecs --dry-run
npx @mistriwork/mistri deploy --target ecs
npx @mistriwork/mistri deploy status --target ecs
npx @mistriwork/mistri deploy rollback --target ecs
npx @mistriwork/mistri deploy logs --target ecs
```

The plan runs `mistri check --deploy --target ecs`, checks valid Fargate CPU/memory sizing, `stopTimeout` bounds (`2..120s`), `drain + grace < stopTimeout`, proxy-trust configuration, and placeholder ARNs, and resolves full AWS Secrets Manager ARNs (including present optional rotation secrets) via `aws secretsmanager list-secrets`. On deploy it authenticates to Amazon ECR (`aws ecr get-login-password` -> `docker login --password-stdin`), builds and pushes the image for the configured architecture (`linux/arm64` or `linux/amd64`), registers a new task definition revision synced from `ecs.json` with `MISTRI_DEPLOY_ID` and resolved secret ARNs injected, updates the ECS service, polls `aws ecs describe-services` and `/readyz` (waiting for `rolloutState: "COMPLETED"` on multi-task rollouts and failing fast if the ECS deployment circuit breaker reports `rolloutState: "FAILED"`), and records the task definition ARN in `__mistri_deploys`. `rollback` updates the service back to the recorded task definition ARN (refusing past any contract migration).

## Where an App is served

One App is served at the root (`https://host/leads/127`). Several each keep their id (`https://host/billing/invoices/9`), and `--mount main=/` (or `"mount"` in the config) puts one at the root beside them. Behind a proxy that serves mistri under a path, say so once with `--base-path /tools` (or `"basePath"`, or `MISTRI_BASE_PATH`): every page, asset, cookie and emailed link then carries it. `mistri check --app ./main --routes` prints the addresses as served.

An App that signs people in needs a server of its own; put several behind one proxy, each under its own path. Its session cookie is scoped to that path, so two Apps on one host never read each other's session.

## One App, several programs

A bank that runs a retail program and a credit-union program from one App, or a company with a portal per region, serves the same App more than once, each instance with its own name, logo, theme and language. That is a deployment fact, so it lives in the config file next to `"mount"` and `"basePath"`, never in the App:

```json
{
  "connections": [{ "name": "ledger", "url": "postgres://…" }],
  "presentation": {
    "bank": { "name": "Northside Bank", "logo": "logos/northside.svg", "theme": "mono", "locale": "en-AU" }
  }
}
```

```sh
npx @mistriwork/mistri --app ./bank --config northside.json --port 4001
npx @mistriwork/mistri --app ./bank --config harbor.json --port 4002 --base-path /harbor
```

The second config says `{ "name": "Harbor Credit Union", "logo": "logos/harbor.svg" }` under the same App id. Each key is optional and keyed by the App's id:

- `name`: the program's name, in the bar, the page title, the sign-in screen and the install manifest. It replaces `shortName` too.
- `logo`: a picture in the App's directory, written as `ui.logo` is (a path, or `{ "src", "dark", "mark" }`). It is served from the App's own origin, under the base path when there is one.
- `theme`: a built-in theme, or one the App registers in `ui.customThemes`, by name, or `{ "preset": "mono", "palette": "…" }` to choose one of that theme's palettes.
- `locale`: a language tag such as `en-AU`.

It is applied before sign-in as well as after, so the sign-in screen, public pages and forms, and the landing wear it. A tenant's own branding still wins over it, and it wins over the App's definition. A theme or logo the App cannot load, a key it does not take, or an id the server does not serve stops the start and names the key. A built App takes `name`, `theme` and `locale`; its logo is the one it was built with. A custom page reads the result, presentation only, with `useDeployment()` from `@mistriwork/mistri/ui` (or `/page`): `{ name, mark, theme, locale, basePath }`. Credentials and connection settings are never part of the override or of what the page reads.

`mistri check --config northside.json` judges the App as that config presents it and refuses what a start would: the same message for an unknown theme, a missing logo, a bad locale or an id the App does not have, and a line in its report when a presentation applies. `mistri shot` reads it the same way.

### Each deployment's sign-in store

Two deployments of one App keep their accounts apart when each config names its own sign-in store, keyed by the App's id as a presentation is:

```json
{
  "auth": { "bank": { "store": "${MISTRI_AUTH_STORE}" } }
}
```

It wins over the App's `auth.store`, which stays the fallback for a config that says nothing, and the default file the fallback after that. `store` takes what `auth.store` does: a `postgres://` URL, a `${NAME}` the environment holds, or a SQLite file, read from the config file's directory when the path is relative. The startup line, `migrate stores up` and `mistri check` say where the store came from, never the URL. A key other than `store`, an empty store, an id the server does not serve, or an App that declares no `auth` stops the start and names the entry.

## On a custom domain

Serve an App, or one tenant of a tenant App, at an address of your own (`https://desk.example.com`) by pointing the name at a TLS proxy and telling the server what that proxy is.

1. **DNS.** Point the name at the proxy: an `A` or `AAAA` record to its address, or a `CNAME` to the host your platform gives you. mistri does not terminate TLS; the proxy holds the certificate.
2. **Forward the host.** The proxy passes the request's `Host` header through unchanged to the server's port (its default is `127.0.0.1:4111`; bind another interface with `--host`).
3. **Name the host and the address.** `--allowed-host desk.example.com` (or `MISTRI_ALLOWED_HOSTS`) lets the server answer for the name, and `MISTRI_PUBLIC_URL=https://desk.example.com` is the address sign-in and emailed links use. If the proxy serves mistri under a path (`https://example.com/tools`), add `--base-path /tools` (or `MISTRI_BASE_PATH`) as in [Where an App is served](#where-an-app-is-served).
4. **Trust the proxy for the visitor's address.** `--trust-proxy <address|CIDR>` (or `MISTRI_TRUST_PROXY`), `--trust-proxy-hops <n>` or `--trust-proxy-cloudflare` as in [Behind a load balancer](#behind-a-load-balancer): the client address that rate limits and the human check see. It never decides who a person is.
5. **Identity from the proxy, only if it signs people in.** `--auth-proxy-header X-Forwarded-User` (or `MISTRI_AUTH_PROXY_HEADER`) names the header your proxy sets with the signed-in user, and `--auth-proxy-from <address|CIDR>` (or `MISTRI_AUTH_PROXY_FROM`) is the only peer, beside loopback, whose value is believed. The proxy must sign people in on every path it forwards and drop any copy of the header a visitor sent, since mistri takes the value it is handed; a request on loopback without the header is `local`. Leave both out when the App signs people in itself: a header from any other peer is ignored, so a visitor cannot write it.

For **one tenant on its own domain**, a [suite](/docs/suites/) file maps the host to the tenant, beside its `apps`. The suite answers for its `publicOrigin`'s host and each mapped `host` itself, so neither needs `--allowed-host`. The mapped host shows that tenant's landing, public forms and sign-in in its published look, and nothing else; people sign in at the `publicOrigin`.

```json
{
  "publicOrigin": "https://app.example.com",
  "apps": [{ "id": "lintel", "directory": "./lintel", "config": "./lintel-connections.json",
             "policy": "./lintel/policy.ts" }],
  "hosts": [{ "host": "north.example.com", "app": "lintel", "tenant": "north" }]
}
```

```sh
npx @mistriwork/mistri suite ./suite.json
```

A `host` is a bare lowercase name: no port, wildcard or IP, and not the `publicOrigin`'s own. Mapping a host places a visitor; it grants nothing, and each read is still authorized as the tenant's visitor.

To let tenant admins bring their own domains, and have Caddy or Cloudflare issue the certificates, see [Set up custom domains](/docs/custom-domains-setup/).

## Behind a load balancer

Run several instances of the same image and config, each stateless:

- **PostgreSQL holds the state**: business data, the command journal, events, jobs, and sessions in a `postgres://` `auth.store`. A SQLite source or the default session file ties the App to one instance. `mistri check --app ./my-app --config ./mistri.json --deploy --replicas 3`, run with the deployment's environment, refuses a SQLite source or `auth.store`, the default `auth.store`, a missing `BETTER_AUTH_SECRET`, and a public page's door without `MISTRI_FORM_KEY`, before a deploy does. It also prints each database's connection sum ("3 processes × 41 connections = 123": read and write pools, the background writer, LISTEN, read replicas, the sign-in store); add `--connection-limit <n>`, the connections the database allows this role, and a larger sum fails the check. The sum includes the hosts the App serves with (jobs, effects, integrations; pass `--jobs <file>` so the check can read them), and sizes the pool defaults for this machine's cores unless you pass `--cpus <n>`, the deployment's. It also reads the migrations not yet applied and warns about a statement that breaks the code still running during the deploy (a dropped or renamed column or table, a type change, `SET NOT NULL`, a `NOT NULL` column without a default, a dropped view or function), naming the file, line and how to stage it as expand, deploy, contract. A deliberate contract step carries `-- mistri: contract` on the line before it and is then a note; `--strict-migrations` makes the rest fail the check. It reads the database's history read-only to know what is pending, and when it cannot reach it, judges every versioned file and says so.

  ```sql
  -- mistri: contract (the code stopped reading it in 1.4)
  ALTER TABLE orders DROP COLUMN legacy_status;
  ```
- **Valkey holds what instances share**: rate limits, cached API answers, and (with a 32+ byte `MISTRI_CACHE_KEY` or `BETTER_AUTH_SECRET`) the AES-256-GCM sealed L2 cache and Pub/Sub bus for sessions, tenant admissions/contexts, PG catalog snapshots, feature flags, and live/job wakes, through a [cache connection](/docs/services/#the-cache-kind-cache).
- **Pre-flight & CI inspection tools**: run `mistri doctor [--config ./mistri.json] [--live]` before deploying to audit Node/SQLite, sealing-key length, PostgreSQL pool sizing against `--pg-max-connections`, PgBouncer pooling posture, OTLP telemetry, and live Valkey readiness; use `mistri policy explain` to inspect effective role/table/column/command grants, and `mistri diff <prev> <next> --fail-on-breaking` in CI to catch breaking App manifest changes.
- **One `MISTRI_FORM_KEY` for every instance** (32 bytes or more, `openssl rand -base64 32`), where the App has a public page that runs commands: that page's door signs its tickets with it. Without it each process signs with a key of its own and refuses the others' tickets, so a start that names a cache service or `WEB_CONCURRENCY` above one refuses, a production start (`NODE_ENV=production`, or a build served) warns, and `check --deploy` says so. The same key hashes a public form's keyed inputs.
- **Name the proxy**: `--allowed-host` (or `MISTRI_ALLOWED_HOSTS`), `--trust-proxy` for the balancer whose `X-Forwarded-For` rate limiting may believe (a managed front end with no address to name, such as Cloud Run, takes `--trust-proxy-hops 1`; one behind Cloudflare alone takes `--trust-proxy-cloudflare`; without either, every visitor shares one rate limit and one sign-in lockout), and `MISTRI_PUBLIC_URL` for the address sign-in answers to (with or without the `--base-path`; either names the same place). An `https://` public address says a TLS front end stands before the server, so every request counts as https though it arrives as plain http: cookies are `Secure`, answers carry `Strict-Transport-Security`, and sitemaps and link previews name `https://`. Apps that sign people in need a fixed `--port`. Sign-in at an `http://` public address beyond this machine is refused at startup, since passwords would cross the network in the clear: set `MISTRI_PUBLIC_URL` to the proxy's `https://` address, or bind loopback behind it; `--insecure-http-sign-in` (`MISTRI_INSECURE_HTTP_SIGN_IN=1`) serves it anyway, with a warning.
- **Health checks** poll `/healthz` for liveness and `/readyz` for readiness ([health and readiness](/docs/observe/#health-and-readiness)). Under `--base-path /desk` every route moves, the probes too: `/desk/healthz`, `/desk/readyz`.
- **Stopping**: on SIGTERM `/readyz` answers 503 at once, then the listener closes, accepted work drains, and a response that never finishes is cut after `--shutdown-grace` (10 s). A balancer that probes needs a beat between the first 503 and the close: `--drain-delay 5` (or `MISTRI_DRAIN_DELAY`) keeps the listener answering that long. Cloud Run allows 10 s in all, so leave the drain at 0 there or lower the grace; ECS and Kubernetes allow more (`stopTimeout`, `terminationGracePeriodSeconds`), and the drain plus the grace must fit inside them.
- **Every instance runs `--jobs`**: a job's slot runs once however many processes serve the App (leases in the job store), and `--jobs` is also what serves the App's inbound endpoints, so whichever instance the balancer picks must have it.
- **Every core of one instance**: a start runs one process per core the container is given (its CPU quota, and 256 MiB of its memory limit each) behind the instance's one port, on PostgreSQL; `--workers 1` (or `MISTRI_WORKERS=1`) turns it off, and a SQLite start is one process. It buys capacity under concurrent load on one machine, not a faster page; for more than one machine, add replicas.
- **Migrations run before the rollout**, never at start; every instance only checks that the stores are there. Keep versioned migration numbers contiguous: skipping a version (for example, `V6` to `V8`) warns during planning because inserting the skipped number later is rejected as out-of-order unless renamed past the highest applied version.

## A suite: mounted Apps

A [suite](/docs/suites/) is several Apps under one host, such as a lender at `/` and its other Apps at `/leads`, `/dealer`, `/site`, `/marketplace` and `/customer`. In production, supervise each as its own process, terminate TLS at the proxy, forward each path to its process with the host preserved, and set `MISTRI_PUBLIC_URL` and each App's `--base-path`. The lender's `/` is the proxy's fallback after the five subpaths. Mounting under one host shares no sign-in and grants no cross-App access. No shipped example is a suite; [Suites](/docs/suites/) has the launcher.

## A tenant App

A [tenant App](/docs/tenant-apps/) adds its policy and a first boot. Build it with `--policy ./app/policy.ts`; the build bundles it as `server/policy.mjs`, and the Dockerfile it writes starts with it. Before the first rollout, over the direct port, from a folder whose `mistri.json` names the build once (`release/mistri.json` here, its paths from that folder):

```json
{
  "app": { "dir": "../build/app", "policy": "../build/app/server/policy.mjs" },
  "connections": [{ "name": "lending", "url": "${DATABASE_URL}", "writable": true }]
}
```

```sh
cd release
npx @mistriwork/mistri migrate stores up     # auth.store, the tenant store, its journals, and the rest
npx @mistriwork/mistri tenant init north south    # the platform realm and the first tenants
MISTRI_ACCOUNT_PASSWORD=… npx @mistriwork/mistri tenant grant ops@lender.example --roles manager
```

- **`auth.store`** is a PostgreSQL database of its own, as `"${MISTRI_AUTH_STORE}"`, never the business database: a start refuses that. `migrate stores up` makes its schema, and says so (`auth.store: sign-in store provisioned`).
- **The policy** named in `mistri.json` is the tenant App's enrollment, as `--policy` is: each command prints it with where it came from.
- **`MISTRI_AUDIT_KEY`** (32 bytes or more), with support access: set for provisioning and every start, and kept for good beside the backups. Without it the support audit's past cannot be verified.
- **A restart** of the same build on an unchanged PostgreSQL catalog skips the catalog checks: `migrate stores up` makes a validation record, and each start of a build writes down what it checked. A changed catalog, a missing record, `mistri dev` and `mistri check` check in full. The startup line says which happened.
- **`init` and `grant`** each run again safely: a tenant already there is left, and an address that already has an account is granted, not remade.
- **Name the proxy here too**: the tenant host takes `--trust-proxy` (or `--trust-proxy-hops`, `--trust-proxy-cloudflare`) as the ordinary host does, for its sign-in, its App API and its public forms and reads, so each visitor behind the balancer keeps a rate limit of their own and the human check is told the visitor's address, not the proxy's.

## Back up and restore

Back up the databases and the secrets together; nothing else mistri keeps is outside them.

```sh
pg_dump -Fc "$DATABASE_URL" -f crm.dump                      # PostgreSQL: the App's tables and the `mistri` schema, in one snapshot
pg_restore --clean --if-exists --no-owner -d "$TARGET_URL" crm.dump
sqlite3 crm.db ".backup 'crm.backup.db'"                   # SQLite, while it runs: never a copy of the live file
```

What holds what:

- **The business database** holds your tables and, with them, the runtime stores that must agree with the rows: the command journal and receipts, record history, the inbox, jobs, workflows, events and deliveries, the email outbox, and a tenant App's tenant store, administration journal, invitations and support audit. On PostgreSQL the runtime is the schema `mistri`; `pg_dump` of the database takes both, and `-n public -n mistri` takes both when you dump by schema. Restore them as one, so receipts and history describe the rows they sit beside.
- **The sign-in store** (`auth.store`, by default `~/.config/mistri/auth/<app>.db`, `$XDG_CONFIG_HOME` when set) holds the accounts, their sessions and the API tokens. It is a database of its own, so back it up on the same schedule; lost, nobody can sign in until accounts are made again and every token is reissued.
- **A suite's** identity, grant, preference, flag and experiment databases, where the suite config puts them.
- **Files** with `storage: 'bucket'` are in the bucket; a row names its object, so keep the bucket's versioning or backup in step with the database.
- **The secrets**, in your platform's secret store, not in a dump: `BETTER_AUTH_SECRET`, `MISTRI_FORM_KEY` (changing it leaves every kept hash unmatched), `MISTRI_SECRETS_KEY` (integration secrets and queued notification words), `MISTRI_CACHE_KEY` (sealed shared-cache entries, when set separately from `BETTER_AUTH_SECRET`), and, for a tenant App with support access, `MISTRI_AUDIT_KEY` ([below](#the-audit-key)).

On a managed PostgreSQL, point-in-time recovery restores the whole instance, or a new one, to a moment, which is the consistent snapshot the first bullet asks for; restore the sign-in store to the same moment when it is on the same server. Test a restore on a scratch database before you need it.

Restore with the server stopped: the databases first, then the stores, then start. A start checks the journal and the stores and refuses what does not match, rather than creating anything. SQLite files are copied only while the server is stopped, with any `-wal` and `-shm` beside them.

Take this backup before `mistri migrate stores up`: a step has no reverse. To go back, restore the backup and run the mistri that made it, which refuses a newer layout by name. The tables `__mistri_schema_snapshot` and the PostgreSQL `mistri.schema_epoch` (SQLite has no epoch table) are caches mistri rebuilds, not stores.

### The audit key

`MISTRI_AUDIT_KEY` (32 bytes or more, apart from `BETTER_AUTH_SECRET`) seals only a tenant App's support audit, the chained record of what an operator did inside a tenant. It is not used by sign-in or any other store.

To change the primary key on the same store, use `MISTRI_AUDIT_KEY_PREVIOUS`. This is a comma-separated list of up to eight distinct keys, each at least 32 UTF-8 bytes. Use keys without commas or surrounding whitespace. Keep every key in your secret manager and available for restores.

1. Before switching, give all processes the old and new keys. Keep the original primary and include the incoming key in the previous-key list during a rolling deployment. Include the keys for earlier sessions too. Check that existing deployment manifests forward both secret names.
2. Set the new primary on each instance and move the original primary to the previous-key list. New support sessions use the primary. Existing sessions continue signing with the key that opened them.
3. Run `verifyPostgresSupportAudit` or `verifySqliteSupportAudit` from `@mistriwork/mistri/maintenance` with the full key set. Check that the report's `failed` list is empty. Keep both keys available during rollback too.

The store remains bound to its original provisioning key. Omitting it prevents startup. Omitting a later signing key can leave startup working while sessions signed with that key fail verification. Changing the primary does not re-sign history. To retire keys completely, close active sessions, verify and preserve the old store with separately secured keys, then provision a new store. The two histories are independent.

**A lost key** cannot be recovered. Sessions signed with it can no longer be verified. Treat the old store as unverified evidence, and provision a new store and key to carry on.

## Common mistakes

- `--commands ./my-app/commands.ts` beside a build is refused → name the build's own entry, `./build/my-app/server/commands.mjs`; the refusal prints it.
- A build refuses to start after an upgrade → a build is pinned to the mistri version that made it; rebuild in the pipeline that installs the new one.
- Exit `3` with "the effective authority differs from the lock" → review the change, run `mistri check --app <dir> --write-authority` in the source, then rebuild.
- `Cannot find package '<name>'` at start → a package the App's commands or jobs import is resolved from the build's folder upward: ship the `node_modules` that holds it above the build. `mistri/…` itself needs none: a build's `@mistriwork/mistri/commands`, `@mistriwork/mistri/jobs` and siblings are the serving mistri's own, wherever the build is put.

## Related

- [Connections and services](/docs/services/): the config file the server reads.
- [Change your schema](/docs/change-your-schema/): migrations before the rollout.
- [Reload and restart](/docs/reload-and-restart/): a build is never watched.
- [Observe and operate](/docs/observe/): readiness, traces and redrive in production.
- [Performance and pools](/docs/performance/): how many connections a rollout opens.
