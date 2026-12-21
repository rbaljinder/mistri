---
title: Workflows
description: Start a durable workflow from an event, wait for a deadline and run a command when the wait ends.
---

A workflow records the result of each named step. When the process restarts, Mistri replays the recorded results and resumes at the first unfinished step.

## Start once per rent period

In Lintel, posting rent raises `rentPosted`. The workflow uses the period as its key, so posting June rent twice still starts one June assessment.

```ts title="examples/apps/lintel/late-fees.ts"
export const lateFees = defineWorkflow({
  start: { event: rentPosted, key: (event) => event.period },
  runAs: 'rent-poster',
  async run(w, start) {
    await w.until('grace', graceEnds(start.dueOn));
    await w.run('assess', 'assessLateFees', { input: { period: start.period } });
  },
});
```

[Read the Lintel workflow](https://github.com/rbaljinder/mistri/blob/main/examples/apps/lintel/late-fees.ts) and [the command that posts rent](https://github.com/rbaljinder/mistri/blob/main/examples/apps/lintel/commands/ledger.ts).

## Register the workflow

Register the workflow with your jobs and grant the `rent-poster` principal permission to run `assessLateFees`.

```ts
defineJobs({}, { principals, workflows: defineWorkflows({ lateFees }) })
```

## Wait for a deadline

The `grace` step stores the deadline. After the timer expires, the `assess` step runs the command for that period. The command checks which leases still owe rent. A tenant who paid during the wait should have no late fee.

For a delay relative to the current step, use `w.sleep()`. To resume on a matching event, use `w.waitFor()` with a timeout and handle a `null` result.

## Cron schedules, sub-workflows, webhooks & DLQ

- **Scheduled cron workflows (`start: { schedule }`):** Start a durable workflow on a declarative cron expression and IANA timezone without wiring an external scheduler:
  ```ts
  export const nightlyReconcile = defineWorkflow({
    start: { schedule: { cron: '0 2 * * *', timezone: 'America/Los_Angeles' } },
    runAs: 'billing-bot',
    async run(w, tick) {
      await w.run('reconcile', 'reconcileLedger', { input: { day: tick.scheduledFor } });
    },
  });
  ```
- **Durable child workflows (`w.runChild()`):** Decompose complex orchestrations into reusable child workflows with deterministic replay, separate retry policies, and parent-child lineage tracking: `const receipt = await w.runChild('fulfill', fulfillOrder, { orderId });`.
- **Webhook-to-workflow triggers (`defineInbound`):** Route verified HMAC inbound webhooks directly to start a workflow (`workflow: 'onboardOrder'`) or resume a waiting workflow via `signal`, avoiding glue code.
- **Dead-letter queue CLI (`mistri flows dlq`):** Inspect, replay, or purge failed workflow runs safely from the command line:
  ```sh
  npx @mistriwork/mistri flows dlq list --app .
  npx @mistriwork/mistri flows dlq inspect <run-id> --app .
  npx @mistriwork/mistri flows dlq replay <run-id> --app .
  npx @mistriwork/mistri flows dlq purge --before 30d --app .
  ```

## Replay and retries

Give each step a stable name and run them in sequence. Between steps, use only recorded results. Read time with `w.now()` so replay returns the same value. Changing the kind or target of an already recorded step stops the run as `diverged`.

Use `createWorkflowDriver` from `@mistriwork/mistri/testing` to advance the clock in a test. Check both paths by paying before the deadline in one run and leaving the rent open in another.

## Simulate a workflow

From a trusted Lintel checkout, save this as `june.json` beside `late-fees.ts`.

```json
{
  "start": "2026-06-01T13:00:00Z",
  "event": { "period": "2026-06", "dueOn": "2026-06-01", "posted": 1 },
  "commands": { "assessLateFees": {} },
  "steps": [{ "restart": true }, { "advance": 518400000 }]
}
```

Run `npx @mistriwork/mistri simulate late-fees.ts --workflow lateFees --scenario june.json --json`. The timeline shows a fresh worker reopening the same temporary SQLite store during the wait. After six days, the assessment runs once. Each frame lists the steps and fixture calls without their payloads.

For an approval checkpoint named `review`, try `{ "approve": "review" }` or `{ "deny": "review" }` in separate scenarios. Use `advance` in milliseconds to test a timeout. Decisions simulate the outcome only. Test reviewer permissions through the App.

### Rehearse failure and recovery

Leave a command fixture out of `commands` to cause a refusal. Supply it
only when retrying the failed instance. For example, if the command
`publishInvoice` follows an approval, use these scenario steps.

```json
[
  { "approve": "review" },
  { "restart": true },
  { "retry": { "commands": { "publishInvoice": { "ok": true } } } },
  { "restart": true }
]
```

The retry uses the recorded approval and completed steps. Updated command
and call fixtures remain available on subsequent restarts. A retry requires
a failed instance. To test cancellation during a wait, use
`{ "cancel": true }` and advance beyond the original deadline. A final
cancelled or failed state returns exit code 1 so CI can distinguish it
from a waiting or completed run.

### Deliver an event while waiting

For a workflow that declares `invoice.paid` in `listens` and uses `w.waitFor`, emit a matching fixture before the deadline. Use the same ID for a redelivery.

```json
{ "emit": { "name": "invoice.paid", "version": 1, "id": "payment-one", "payload": { "id": "invoice-1" } } }
```

A different correlation key leaves the wait open. Use `approve` or `deny` for human decisions. The start event cannot be emitted a second time.

### Lose a command acknowledgement

Set `"interruptAfter": "prepare"` at the top level of the scenario, where `prepare` is a command **step name**. End the first segment with `{ "restart": true }` immediately after the action that reaches the step. If the command runs on start, restart first. The simulator records its fixture receipt before interrupting the engine. A fresh worker reads that receipt on retry, so the execution list shows a single effect for that key. A separate step invoking the same command gets its own key. The temporary receipts are removed with the scenario. External calls still require their own idempotency handling.

For several interruptions, supply one entry per segment ending in a restart. With `"interruptAfter": ["prepare", null, "finish"]`, interrupt the first worker after prepare, let the second run normally and interrupt the third after finish. Include three restarts so the fourth worker can recover. A named step must actually be reached before its restart. If replay diverges, inspect `divergence.stepIndex` (zero-based in the frame's steps, or null if unavailable) and the hint. Neither includes the original inputs or hashes.

Only load trusted modules. They execute local code. The simulator uses the workflow driver with JSON results from `commands` and `calls`, keyed by command or connection name. It never starts delivery workers. Missing fixtures fail the corresponding step. A guard blocks ordinary TCP, UDP and fetch sends, but the worker is not a security sandbox. Use up to 100 steps and ten restarts per scenario.

## Related

- [Workflow steps, webhooks and failure handling](/docs/events-and-jobs/#a-workflow)
- [Provision and operate the job runner](/docs/events-and-jobs/#provision-and-operate)
- [Commands](/docs/commands/)
- [Operational guarantees](/docs/operational-guarantees/)
