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

## Replay and retries

Give each step a stable name and run them in sequence. Between steps, use only recorded results. Read time with `w.now()` so replay returns the same value. Changing the kind or target of an already recorded step stops the run as `diverged`.

Use `createWorkflowDriver` from `@mistriwork/mistri/testing` to advance the clock in a test. Check both paths by paying before the deadline in one run and leaving the rent open in another.

## Related

- [Workflow steps, webhooks and failure handling](/docs/events-and-jobs/#a-workflow)
- [Provision and operate the job runner](/docs/events-and-jobs/#provision-and-operate)
- [Commands](/docs/commands/)
- [Operational guarantees](/docs/operational-guarantees/)
