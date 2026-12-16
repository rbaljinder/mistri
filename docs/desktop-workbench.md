# A desktop workbench that survives a resize, reload or reconnect

Use `@mistriwork/mistri/page` for page hooks and `@mistriwork/agent-ui` for the optional workbench components. The dimensions below are example product choices. Existing layouts can leave the new props unset.

## Wait for a receipt

Only `applied` means a command ran. A command without output can still be applied. Add a `queued` branch to exhaustive switches over `CommandOutcome` and signed-in form outcomes. In bulk summaries, `completed` includes queued rows and `succeeded` excludes them.

```ts
const result = await saveNote.run({}, { text });
switch (result.status) {
  case 'applied': advance(result.output); break;
  case 'queued': showPending(result.queueId, result.requestKey); break;
  case 'unknown': offerCheck(() => result.check()); break;
  case 'refused': showError(result.message); break;
  case 'closed': break;
}
```

Keep the original key after a lost reply. A local acknowledgement can arrive after a server commit whose response was lost. Reconcile against authoritative data before sending a dependent command. A replay event reports transport success. It carries no handler output.

With `ui.pwa.offline.queue` enabled, eligible writes can queue. Add `offline: 'reject'` to a time-sensitive `defineCommand` declaration or tighten one run with `stop.run({}, { turnId }, { offline: 'reject' })`. The run cannot relax the definition. Validate the intended turn on the server. A known disconnection before dispatch produces a refusal. A connection lost during dispatch can leave the outcome unknown. Record actions still need a prepared revision.

For queueable commands, the browser sends `Idempotency-Key` on the first attempt and reuses it on replay. If the server commits the command and the reply is lost, the retry can recover the receipt. This does not guarantee duplicate suppression for ordinary row edits or external side effects. A temporary server failure such as HTTP 503 leaves the write pending until the next sync.

The browser dispatches `mistri:offline-write` with `detail` containing `state`, `queueId` and `requestKey`. Track pending items by ID. States are `queued`, `cancelled`, `expired` and `replayed`. Retry keeps the key. Discarding a conflict cancels it. The browser queue's `cancel(id)` removes a pending item before replay and returns false if it is already gone. Cancellation cannot undo an earlier server commit. Set `ui.pwa.offline.queueMaxAgeMs` to expire writes before replay. By default writes have no age limit. The separate `maxAgeMs` governs reads.

## Share presence and protect the center pane

Call `useRecordPresence({ table: 'ticket', recordKey: { id }, mode: dirty ? 'editing' : 'viewing' })` in a signed-in page with live presence enabled. Render the returned peers. The stream and heartbeat share a tab ID. Reloads reuse that ID when session storage is available. New tabs get a fresh ID. With storage denied, allow the previous heartbeat to expire.

```tsx
<WorkbenchLayout
  storageKey={JSON.stringify(['split', app, account, tenant])}
  sidebar={<Files />} main={<Patch />} inspector={<Conversation />}
  minMainWidth={480} minInspectorWidth={380} maxInspectorWidth={820}
  collapseOrder={['inspector', 'sidebar']} maxReadingWidth={780}
  collapsible
/>
```

The first rail in the order shrinks first. Rails collapse only when their minima cannot fit. The reading cap centers the inspector's content. The saved widths reflect user adjustments. A resize alone leaves them intact. Arrow keys move the focused separator by 16 px or 48 px with Shift.

## Accept a composer intent

```tsx
<AgentComposer
  key={recordId} value={draft.text} onValueChange={text => edit({ text })}
  running={turn.active} onStop={stopTurn}
  submitDisabled={turn.awaitingApproval || turn.cancelling}
  attachments={context}
  onComposerKeyDown={event => {
    if (event.key === 'Enter' && mentions.acceptSelected()) event.preventDefault();
  }}
  onIntent={async request => {
    if (request.intent === 'queue') return followUps.tryAppend(request);
    const result = await dispatch(request);
    if (result.status !== 'applied') showOutcome(result);
    return result.status === 'applied';
  }}
/>
```

Enter sends when idle and queues while running. Ctrl or Cmd with Enter steers a running turn. Shift with Enter inserts a line. The callback gets frozen attachment copies. Return true only when the host accepts responsibility for the prompt. A false result or rejected promise keeps the draft. The host owns attachment removal, capacity and errors. Disable the host's follow-up dispatcher during approval and cancellation too. Existing `onSubmit` callers retain their Ctrl or Cmd with Enter binding.

## Keep a record's draft and reading position together

Create this store once per authenticated workspace. The enclosing page owns its lifetime. A single bounded list holds the most recently edited record and field pairs. Text persistence is an explicit choice for non-sensitive drafts only. Do not opt in for secrets, files or attachments.

```ts
import { createPageStore, usePageStore } from '@mistriwork/mistri/page';

type Draft = {
  text: string;
  tab?: string;
  anchor?: { messageId: string; offset: number } | null;
};
type Entry = [string, Draft];

function workspace(app: string, account: string, tenant: string, persistText = false) {
  const key = JSON.stringify(['drafts-v1', app, account, tenant]);
  const store = createPageStore<Entry[]>(key, []);
  let active = true;
  if (persistText && !store.get().length) {
    try {
      const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
      if (Array.isArray(saved)) {
        store.set(saved.slice(-32).flatMap(([id, text]): Entry[] =>
          typeof id === 'string' && typeof text === 'string' ? [[id, { text }]] : []));
      }
    } catch { /* Start empty when unavailable. */ }
  }
  function edit(id: string, patch: Partial<Draft>, expected?: Draft) {
    if (!active) return;
    const entries = store.get();
    const before = entries.find(([k]) => k === id)?.[1];
    if (expected && before !== expected) return;
    const next = { text: '', ...before, ...patch };
    store.set([...entries.filter(([k]) => k !== id).slice(-31), [id, next]]);
    if (persistText) {
      try {
        const text = store.get().map(([k, d]) => [k, d.text]);
        sessionStorage.setItem(key, JSON.stringify(text));
      } catch { /* Continue in memory. */ }
    }
  }
  function dispose() {
    active = false;
    store.reset();
    try { sessionStorage.removeItem(key); } catch { /* Unavailable. */ }
  }
  return { store, edit, dispose };
}
```

Call `dispose()` before sign-out, account replacement or tenant switch. Keep the same workspace across record switches. Inside a component, bind the update before starting asynchronous work.

```tsx
const [entries] = usePageStore(space.store);
const id = JSON.stringify([recordId, 'prompt']);
const draft = entries.find(([k]) => k === id)?.[1];
const edit = (patch: Partial<Draft>) => space.edit(id, patch);
async function submit() {
  if (!draft) return;
  const result = await send(draft.text);
  if (result.status === 'applied') space.edit(id, { text: '' }, draft);
}

<AgentThread key={id} messages={messages} stickyScroll
  initialAnchor={draft?.anchor} onAnchorChange={anchor => edit({ anchor })} />
```

Render the selected tab from `draft?.tab`. Load the anchored message when windowing history. The offset measures the top of that message relative to the thread. A null anchor follows the latest message. Test by submitting in A, typing in B, then completing A. B keeps its text and A keeps its tab and position. Editing A again before completion also protects the newer draft.

## Give shortcuts one owner

Use the same binding name for the hint and its handler. Leave `CommandPalette.bindHotkey` off when the page owns the shortcut. The palette also supports a standalone binding with `allowInEditable` for editors.

```tsx
const openPalette = 'mod+k';
useShortcuts({ [openPalette]: () => setPalette(true) }, { allowInEditable: true });
useShortcuts({ Escape: closeDialog }, {
  scopeRef: dialogRef, allowInDialog: true, allowInEditable: true
});
useShortcuts({ Escape: () => { setMenu(false); trigger.current?.focus(); } }, {
  scopeRef: menuRef, enabled: menu, allowInDialog: true, allowInEditable: true
});
<kbd>{openPalette.replace('mod', isMac ? '⌘' : 'Ctrl')}</kbd>
```

Keep focus inside the menu when it opens. Nested focused scopes get first refusal, then the page. A composing or prevented event is ignored. Use a modal dialog with `showModal()` for native Tab containment. Restore focus to its trigger on close.

## Playwright example

Point the test at an isolated app. Supply a test-only reset helper, a fixture with the pane sizes above, and stable labels for the selector, composer and failing command. Run with Playwright's `screenshot: 'only-on-failure'` so the report pairs the assertion with its viewport and screenshot. This example uses a refused command for the failure path.

```ts
import { test, expect } from '@playwright/test';
import { resetDatabase } from './fixture';

test.describe.configure({ mode: 'serial' });
for (const state of ['empty', 'seeded'] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    for (const width of [1366, 1440, 1536, 1920, 2560, 3440]) {
      test(`${state} ${scheme} ${width}x900`, async ({ page }) => {
        await resetDatabase(state);
        await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
        await page.setViewportSize({ width: 1920, height: 900 });
        await page.goto('/workbench');
        const split = page.getByRole('separator', { name: 'Resize inspector' });
        for (let i = 0; i < 14; i++) await split.press('Shift+ArrowLeft');
        await page.setViewportSize({ width, height: 900 });
        await page.reload();
        const pixels = (selector: string) => page.locator(selector).evaluate(el => el.clientWidth);
        await expect.poll(() => pixels('.aui-workbench-main')).toBeGreaterThanOrEqual(480);
        await expect.poll(() => pixels('[data-slot="inspector"]')).toBeGreaterThanOrEqual(380);
        expect(await pixels('[data-slot="inspector"]')).toBeLessThanOrEqual(820);
        expect(await pixels('[data-slot="inspector"] > div')).toBeLessThanOrEqual(780);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
        await page.setViewportSize({ width: 1920, height: 900 });
        await expect(split).toHaveAttribute('aria-valuenow', '820');
        const editor = page.getByRole('textbox', { name: 'Message' });
        await editor.fill('Keep this draft');
        await editor.press('ControlOrMeta+k');
        const palette = page.getByRole('dialog', { name: 'Command palette' });
        await expect(palette).toHaveCount(1);
        await page.keyboard.press('Tab');
        await expect(palette.locator(':focus')).toHaveCount(1);
        await page.keyboard.press('Escape');
        await expect(editor).toBeFocused();
        await page.getByRole('button', { name: 'Run refused command' }).click();
        await expect(page.getByRole('alert')).toBeVisible();
        await expect(editor).toHaveValue('Keep this draft');
      });
    }
  }
}
```
