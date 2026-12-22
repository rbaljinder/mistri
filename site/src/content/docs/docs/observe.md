---
title: Observe and operate
description: See what a running App did, send its traces to your collector, and give operators readiness, a support bundle and redrive.
---

See what a running App did, send its traces to your collector, and give operators readiness, a support bundle and redrive.

```sh
npx @mistriwork/mistri --app ./my-app --dev                      # while building: the dev observer
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 \
OTEL_SERVICE_NAME=loans npx @mistriwork/mistri --app ./my-app   # in production: OpenTelemetry
```

<!-- no picture: the observer is a loopback-only dev page; a screenshot would show one machine's traffic. -->

## What you'll see

- With `--dev`, `http://localhost:4111/_mistri/observe/` shows every request as a waterfall: its SQL with parameters, commands with their input and refusal cause, logs, N+1 and slow statements, and the page's web vitals.
- With the `OTEL_*` variables set, a trace per request, a span per statement, command, job, delivery and outbound call, and a log line per refusal, with its code (`mistri.refusal.code`) and, where the refusal recorded one, its cause (`mistri.refusal.cause`).
- Neither sends a row value, a body, SQL parameters, an email or a token off the machine; the observer masks credentials and hidden columns.

## When to use it

- Use the dev observer while you build; a refusal on the page links to it.
- Use OpenTelemetry in production, to a Collector, Datadog or Dynatrace; with no variables set nothing is loaded.
- Use the operator routes and maintenance entries to check readiness or redrive failed work without access to the data.

## Trace a test notification

1. Start with `--dev` on loopback and use a `log:` [email service](/docs/email/). Open `/_mistri/observe/#activity` under your server’s base path.
2. Trigger a resource’s email rule. **Test mail** shows the queue entry when the outbox claims it, then the result of that attempt. **Logged** means the development transport handled it. No mail left the machine. A rule on `resources.post.notify` might open a thread. Activity shows all matching rule paths because the stored notice only identifies its destination and title dependencies.
3. Choose **Check access**, check the destination (the thread in this example), select the recipient’s role and press **Explain**. Follow the role grant and resource access paths to see why a read or write is denied. For a command refusal, enter its command name too. This checks grants, not the identity of a particular recipient.

**Recent workflow runs** shows up to 20 runs from the local job host with the current step and wake time. **Pause** stops polling. The time window filters the last 100 test mail events. **Clear** removes those events and local traces. It leaves workflow state intact. Activity omits workflow keys, inputs, recipients and message content. The observer stays off in production.

## OpenTelemetry

Only the standard variables, over OTLP/HTTP (gRPC is not spoken, so point at the HTTP port, usually 4318):

| Destination | Set |
| --- | --- |
| OpenTelemetry Collector | `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318` |
| Datadog | The Agent's OTLP intake (`otlp_config.receiver.protocols.http`): `OTEL_EXPORTER_OTLP_ENDPOINT=http://datadog-agent:4318` |
| Dynatrace | `OTEL_EXPORTER_OTLP_ENDPOINT=https://{env-id}.live.dynatrace.com/api/v2/otlp` and `OTEL_EXPORTER_OTLP_HEADERS="Authorization=Api-Token%20${DT_API_TOKEN}"` |

`OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, the per-signal endpoints, samplers, `OTEL_EXPORTER_OTLP_COMPRESSION=gzip` and `OTEL_SDK_DISABLED=true` are read too. W3C `traceparent` is read on requests and MCP calls and sent on webhooks and HTTP sources.

Metrics: `http.server.request.duration`, `db.client.operation.duration`, `mistri.command.executions` and `.duration`, `mistri.job.attempts`, `mistri.job.lag`, `mistri.outbound.calls`, `mistri.cache.operations`, `mistri.pool.refusals`.

## Health and readiness

| Route | Answers | For |
| --- | --- | --- |
| `GET /healthz` | 200 while the process runs | Liveness |
| `GET /readyz` | 503 while starting, while a row policy restarts, while a tenant App's writer is closed after an uncertain write, and from shutdown on | Readiness, an orchestrator's rollout |
| `GET /api/app` (`/api/whoami` with sign-in) | The App | A load balancer's health check |

Nothing probes a database: `ready` is not a capacity claim.

A tenant App's writes share one writer. When a write's outcome cannot be confirmed (a COMMIT sent and never acknowledged), the writer closes, refuses writes and reopens by itself, backing off from one second to a minute, logging a line each way that says whether the uncertain command committed. While it is closed `/readyz` answers 503. A command retried with its idempotency key is answered from its receipt, never run twice. Under `--base-path` the probes move with every other route: `/desk/healthz`.

## Operator reads

`operations` is a grant of its own; no data or command grant implies it:

```ts
operator: { read: true, operations: ['readiness', 'bundle', 'workflows'] },
```

| Grant | Opens |
| --- | --- |
| `'readiness'` | `GET /api/operations/readiness`: a `ready` flag and named checks (`sources`, `pools`, `jobs`, `effects`, …), each a state and a code, never an error message |
| `'bundle'` | `GET /api/operations/support`: readiness, HTTP metrics, and the capacity section below. No names, paths, SQL, values or identities |
| `'workflows'` | The [workflows](/docs/events-and-jobs/#a-workflow) room |
| `'jobs'`, `'deliveries'`, `'stores'`, `'analytics'` | That App in the Console's [Operations and Analytics rooms](/docs/suites/#operations-and-analytics-rooms), in a suite |

These need an App that signs people in. `MISTRI_DIAGNOSTICS=1` adds an `X-Request-ID` per response and one JSONL `http.request` event per request on stderr. The dev observer's slow-query log automatically attaches `indexHint` (`CREATE INDEX CONCURRENTLY IF NOT EXISTS …`) advisories for eligible `SELECT` statements.

### The capacity section

Cumulative counters, so compare two bundles: the event loop's busy and idle time, and for each PostgreSQL pool its size, `inUse`, `waiting`, `queued` and `timedOut`. [Reading the pool meters](/docs/performance/#reading-the-pool-meters) says which pattern means add pods, raise a pool, or look at the database.

## Failed jobs and deliveries

Failed jobs and webhook deliveries wait for an operator. Outside a suite's Console, run these from `@mistriwork/mistri/maintenance`:

| Jobs | Event deliveries |
| --- | --- |
| `inspectJobs`, `inspectJobAttempts` | `inspectEventDeliveries` |
| `redriveJobs` | `redriveEventDeliveries` |
| `pruneJobs` | `pruneEventDeliveries` |

A redrive puts the work back in line and records the operator. A worker that halts stays halted until the process restarts.

## Streaming read-audit events

Resources with `audit: { reads: true }` write durable read-audit rows first. To mirror committed rows into a SIEM or log pipeline, register a post-commit listener with `registerReadAuditStreamSink` and `createBatchedNdjsonAuditSink` from `@mistriwork/mistri/maintenance`:

```ts
import { createBatchedNdjsonAuditSink, registerReadAuditStreamSink } from '@mistriwork/mistri/maintenance';

const sink = createBatchedNdjsonAuditSink({
  deliver: async (ndjson, count) => { /* POST to your collector or SIEM */ },
  maxBatchSize: 100,    // default 100
  flushIntervalMs: 1000, // default 1000 (<= 0 disables timer)
  maxQueueSize: 4096,   // default 4096; excess rows are dropped to bound memory
  onError: (error, droppedCount) => { /* observe delivery errors or drops */ },
});
const unsubscribe = registerReadAuditStreamSink(sink.listener);
// On shutdown: unsubscribe(); await sink.close();
```

Listeners run only after the durable read-audit append commits and are error-isolated and non-blocking, so a slow or unreachable SIEM never delays requests or weakens the fail-closed audit record. Each `ReadAuditStreamEvent` (and each NDJSON line emitted by `createBatchedNdjsonAuditSink`) carries the monotonic store row `id` for synchronous writes. Persist the highest `id` your sink has delivered; after a restart, catch up missed rows in ascending order with `readReadAudit(where, { after: lastSeenId })` from `@mistriwork/mistri/maintenance` (or `mistri audit reads --after <id> --all`), then resume live streaming. `sink.stats()` reports `{ queued, delivered, dropped, errors }` and `sink.flush()` drains pending batches on demand.

## Delayed-work & slow-query diagnosis runbook

<figure class="tw-diagram">
  <svg viewBox="0 0 680 116" role="img" aria-label="Observability triage loop from symptom to readiness, slow-query index advisories, and job redrive">
    <rect x="8" y="22" width="148" height="72" rx="8" fill="none" stroke="var(--tw-line)" stroke-width="1.5" />
    <text x="82" y="52" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">1. Probe Health</text>
    <text x="82" y="72" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="11">/readyz · /support</text>
    <line x1="156" y1="58" x2="184" y2="58" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <rect x="184" y="22" width="148" height="72" rx="8" fill="none" stroke="var(--tw-line)" stroke-width="1.5" />
    <text x="258" y="52" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">2. Inspect Lag</text>
    <text x="258" y="72" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="11">mistri.job.lag · pools</text>
    <line x1="332" y1="58" x2="360" y2="58" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <rect x="360" y="22" width="148" height="72" rx="8" fill="none" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <text x="434" y="52" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">3. Studio Advisories</text>
    <text x="434" y="72" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="11">Index hints · traces</text>
    <line x1="508" y1="58" x2="536" y2="58" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <rect x="536" y="22" width="136" height="72" rx="8" fill="none" stroke="var(--tw-line)" stroke-width="1.5" />
    <text x="604" y="52" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">4. Redrive / Fix</text>
    <text x="604" y="72" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="11">CONCURRENTLY · retry</text>
  </svg>
  <figcaption>Operator triage flow for delayed background jobs, pool queuing, and slow SQL statements.</figcaption>
</figure>

1. **Confirm subsystem state:** Fetch `GET /api/operations/support` (or run `mistri doctor --live`) to check PostgreSQL connection headroom, pool `waiting`/`timedOut` counters, and store readiness.
2. **Isolate slow SQL locally or against a loopback dev server:** Run `mistri studio --target http://127.0.0.1:4111 --open` to inspect live trace waterfalls and `/__studio/api/advisories`. Slow `SELECT` statements automatically surface dialect-aware `CREATE INDEX CONCURRENTLY IF NOT EXISTS …` hints—including `DESC` sort keys, `GROUP BY` keys, partial `WHERE deleted_at IS NULL` predicates, and PostgreSQL `USING GIN` JSONB indexes.
3. **Separate backlog from failure:** Compare `mistri.job.lag` against `inspectJobs` / `inspectEventDeliveries`. Growing lag with healthy attempts means add worker capacity or tune pool size; repeated failed attempts point to downstream timeouts or poison payloads—fix the target and run `redriveJobs` / `redriveEventDeliveries`.

## Common mistakes

- The observer address answers 404 → the server started without `--dev`; `npx @mistriwork/mistri observe` prints the address when it is on.
- Nothing reaches the collector → the endpoint is the gRPC port (4317); use the HTTP one (4318).
- An operator gets `not_authorized` (403) → grant `operations` on their role; no data or command grant includes it.
- A balancer takes pods out while a row policy restarts after a save → point its health check at `/api/app`; `/readyz` is for the orchestrator.

## Related

- [Performance and pools](/docs/performance/): what the meters mean and how to size.
- [Build and deploy](/docs/build-and-deploy/#behind-a-load-balancer): health checks behind a balancer.
- [Workflows](/docs/events-and-jobs/#a-workflow): the instances the `'workflows'` grant opens.
- [Several Apps in one server](/docs/suites/): the Console's Operations room.
