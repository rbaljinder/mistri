# Relay

Run a checkout project with two signed-in editors, a local SQLite database and a headless Mistri App. The project has 16 synthetic tasks in a June 2026 sprint. You can use the UI package independently of the example.

## Start locally

Use the repository's Node version and install the workspace dependencies with `npm ci`. From the repository root run

```sh
node --import tsx examples/relay/server.ts
```

Open http://127.0.0.1:4276 and choose **Sign in** to create a test account. Use a separate browser profile to create a second account. The development email connection logs verification links to the terminal. Treat those logs as private. An unverified account may appear as a member with an abbreviated ID.

Each start creates a temporary directory. Pass a new directory as the last argument to reuse a project on subsequent starts. Set `PORT` to pick another loopback port. A fresh session secret is generated on startup unless you provide `BETTER_AUTH_SECRET`. The host runs `mistri migrate stores up` for the demo database.

Relay is a local example with open sign-up. Everyone who joins can read this one shared project and run its three commands. Keep it on loopback with test data. Use your own authentication policy, tenant boundaries, secret management and migration process before deploying a project.

## Try the workflow

1. Select several rows in List. Filter by stage, then switch to Cards or Board. The visible count and points follow the filters. Clearing filters reveals the original selection. Open a task and switch views to keep its inspector in context.
2. In Grid, drag over several estimates or hold Shift and use the arrow keys. Copy or paste tab-separated values. Pasting one number fills the rectangle. Enter or double-click edits a cell. Escape cancels. Use **Select rows** or Ctrl or Cmd + Space to share the highlighted rows with the other views. Open the key with Enter. Try an estimate above 100 to see the whole paste rejected.
3. Open the same task in two sessions. Type @ followed by a teammate’s name in Discussion. Mention matching uses the project roster. Saving a task also writes a record of changed fields. The host refreshes every four seconds in visible tabs. Presence is advisory, refreshed every 15 seconds and expires after 45 seconds.
4. Edit a task, add an acceptance criterion and reload. Reopen the editor in the same tab to resume. In another session save a change to the same record. Compare values before loading the current version or reapplying edits. Choosing Done hides the acceptance criteria and excludes them from the write.
5. Select Planned or In progress tasks, then choose **Plan handoff**. A local rule proposes a transition to Review for each eligible visible task. Each step requires its own approval. Stop skips all remaining steps. Receipts live in the panel and applied field changes remain on the task. No external model, message delivery or background agent is required.
6. Press Ctrl or Cmd + K and search by owner, task or view. The desktop rail offers alternate bindings and recent tasks. The preferred view, panel width and recent IDs are scoped to the account in local storage. Drag a board card between stages to save the new stage. Reordering within a column is local to the mounted board.
7. Try all ten looks in both modes. On a narrow display the inspector stacks above the project, and lists become cards. Grid and timeline scroll inside the view.
8. Open Overview and choose an upcoming task. Counts and load come from the same filtered rows. Calendar dates are deadlines. The timeline illustrates estimates as days in the sample sprint.

## Check the example

From the repository root with Playwright Chromium installed run

```sh
node_modules/.bin/tsc -p examples/relay
node_modules/.bin/vitest run packages/ui/src/workspace
node --import tsx examples/relay/check-themes.mjs
node examples/relay/check-live.mjs
```

The browser matrix uses the in-memory adapter in `demo.tsx` for reproducible screens. Pass an output directory to save eight screenshots each for Workshop light and Graphite dark. The two-session check starts its own server, exercises the real authenticated surface and checks that a stale second row rolls back both the first row and its audit note.

`main.tsx` uses the authenticated API. It reads up to 100 tasks, the last 100 notes and 100 presence records for this small team. Larger projects should page reads, scope discussion to the selected task and prune expired presence. The command handlers validate edits on the server, check row revisions inside the write transaction and record changes. The host rejects offline writes. The sample does not send mention notifications.
