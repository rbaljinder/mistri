/**
 * Regression suite for rc.95 open gaps and blockers (#598, #593, #594–#597, #587).
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { registerHooks } from 'node:module';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { FRAMEWORK_WORDS } from '../packages/engine/src/shared/frameworkWords.js';
import { FRAMEWORK_WORDS_ES } from '../packages/engine/src/shared/frameworkWordsEs.js';
import { appWord, holdAppWords } from '../packages/kit/src/client/messages.js';
import esCopy from '../packages/kit/src/client/copy/es.js';
import { composeTenantRecordPage, isSingleWaveBootRead } from '../packages/mistri/src/server/tenant/tenantCompose.js';
import { closeLiveStreams, openLiveStream } from '../packages/mistri/src/server/live/liveStream.js';

const stub = pathToFileURL(new URL('./support/containersStub.ts', import.meta.url).pathname).href;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === '@cloudflare/containers' ? { url: stub, shortCircuit: true } : next(specifier, context),
});
const { MistriContainer, mistriWorker } = await import('../packages/cloudflare/src/index.js');

function readRepo(relPath: string): string {
  return readFileSync(new URL(`../${relPath}`, import.meta.url), 'utf8');
}

function fakeRes(options?: { destroyed?: boolean; writeError?: Error }): ServerResponse & {
  statusCode: number;
  headers: Record<string, string>;
  chunks: string[];
  ended: boolean;
  socket: EventEmitter & { destroyed: boolean; setNoDelay: () => void };
} {
  const emitter = new EventEmitter();
  const socket = Object.assign(new EventEmitter(), { destroyed: Boolean(options?.destroyed), setNoDelay: () => {} });
  const res = Object.assign(emitter, {
    statusCode: 200,
    headers: {} as Record<string, string>,
    chunks: [] as string[],
    ended: false,
    writableEnded: false,
    writableLength: 0,
    destroyed: Boolean(options?.destroyed),
    socket,
    writeHead(code: number, hdrs?: Record<string, string>) {
      res.statusCode = code;
      if (hdrs) Object.assign(res.headers, hdrs);
      return res;
    },
    write(chunk: string, cb?: (err?: Error | null) => void) {
      if (options?.writeError) {
        cb?.(options.writeError);
        return false;
      }
      res.chunks.push(String(chunk));
      cb?.(null);
      return true;
    },
    end(chunk?: string) {
      if (chunk) res.chunks.push(String(chunk));
      res.ended = true;
      res.writableEnded = true;
      return res;
    },
    destroy() {
      res.destroyed = true;
      socket.destroyed = true;
      res.emit('close');
      return res;
    },
  });
  return res as unknown as ServerResponse & {
    statusCode: number;
    headers: Record<string, string>;
    chunks: string[];
    ended: boolean;
    socket: EventEmitter & { destroyed: boolean; setNoDelay: () => void };
  };
}

describe('rc.95 open gap fixes', () => {
  test('#598: composeTenantRecordPage skips lastWave for >4 untabbed related lists or me queries and keeps it for single-wave pages', async () => {
    const childNames = ['note', 'task', 'visit', 'claim', 'bill', 'call'];
    const schema: DatabaseSchema = {
      label: 'compose-test',
      dialect: 'postgres',
      readAt: '',
      tables: [
        {
          id: 'account',
          schema: 'public',
          name: 'account',
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'name', type: 'text', nullable: false, primaryKey: false },
            { name: 'owner', type: 'text', nullable: true, primaryKey: false },
          ],
        },
        ...childNames.map((name) => ({
          id: name,
          schema: 'public',
          name,
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'account_id', type: 'integer', nullable: false, primaryKey: false },
            { name: 'title', type: 'text', nullable: false, primaryKey: false },
          ],
        })),
      ],
      foreignKeys: childNames.map((name) => ({
        name: `fk_${name}_account`,
        from: { table: name, columns: ['account_id'] },
        to: { table: 'account', columns: ['id'] },
      })),
    };

    const makeSections = (count: number) =>
      childNames.slice(0, count).map((name) => ({
        kind: 'list' as const,
        from: name,
        path: 'account_id',
        title: name,
      }));

    // 6 untabbed related lists -> /api/counts has 6 items (> COUNT_WINDOW=4) -> lastWave must NOT be called.
    let lastWaveCalledMany = 0;
    let finishingMany = false;
    const many = await composeTenantRecordPage({
      schema,
      planned: {
        page: { id: 'account-page', base: 'account', sections: makeSections(6), listTabs: true },
        plans: makeSections(6).map((s) => ({
          kind: 'list',
          table: s.from,
          filter: { groups: [[{ column: 'account_id', op: '=', value: 1 }]] },
        })),
      },
      key: { id: 1 },
      rows: 10,
      tab: undefined,
      app: { resources: {} },
      lastWave: () => {
        lastWaveCalledMany++;
        setImmediate(() => {
          finishingMany = true;
        });
      },
      ask: async (path, body) => {
        if (path === '/api/counts' && Array.isArray(body.items) && body.items.length > 4) {
          // Simulate wave 1 (4 counts) then wave 2 (remaining counts) on a later tick.
          await new Promise((resolve) => setImmediate(resolve));
          if (finishingMany) throw new Error('Tenant read snapshot ran a query after lastWave().');
          return { status: 200, body: { results: body.items.map(() => ({ total: 0, exactTotal: true })) } };
        }
        return { status: 200, body: { rows: [] } };
      },
    });
    assert.equal(lastWaveCalledMany, 0, 'compose with >4 untabbed related lists must not call lastWave()');
    assert.ok(many.reads.some((r) => r.path === '/api/counts'));

    // 3 untabbed related lists (<= 4) with no me/breakdown/history -> single wave -> lastWave SHOULD be called.
    let lastWaveCalledFew = 0;
    await composeTenantRecordPage({
      schema,
      planned: {
        page: { id: 'account-page', base: 'account', sections: makeSections(3), listTabs: true },
        plans: makeSections(3).map((s) => ({
          kind: 'list',
          table: s.from,
          filter: { groups: [[{ column: 'account_id', op: '=', value: 1 }]] },
        })),
      },
      key: { id: 1 },
      rows: 10,
      tab: undefined,
      app: { resources: {} },
      lastWave: () => {
        lastWaveCalledFew++;
      },
      ask: async () => ({ status: 200, body: { rows: [] } }),
    });
    assert.equal(lastWaveCalledFew, 1, 'single-wave compose keeps lastWave() pipelining');

    // Action `when` mentioning `me` triggers a person lookup wave -> lastWave must NOT be called.
    let lastWaveCalledMe = 0;
    await composeTenantRecordPage({
      schema,
      planned: {
        page: { id: 'account-page', base: 'account', sections: makeSections(2), listTabs: true },
        plans: makeSections(2).map((s) => ({
          kind: 'list',
          table: s.from,
          filter: { groups: [[{ column: 'account_id', op: '=', value: 1 }]] },
        })),
      },
      key: { id: 1 },
      rows: 10,
      tab: undefined,
      app: { resources: { account: { actions: [{ when: 'owner = me' }] } } },
      lastWave: () => {
        lastWaveCalledMe++;
      },
      ask: async () => ({ status: 200, body: { rows: [] } }),
    });
    assert.equal(lastWaveCalledMe, 0, 'compose with me-query action must not call lastWave()');

    // Boot single-wave classifier checks count batch size and me queries.
    assert.equal(isSingleWaveBootRead('/api/counts', { items: ['a', 'b', 'c', 'd'] }), true);
    assert.equal(isSingleWaveBootRead('/api/counts', { items: ['a', 'b', 'c', 'd', 'e'] }), false);
    assert.equal(isSingleWaveBootRead('/api/run', { q: 'account owner = me' }), false);
    assert.equal(isSingleWaveBootRead('/api/view/run', { view: { base: 'account' }, query: 'owner = me' }), false);
  });

  test('#593: Cloudflare Worker and MistriContainer propagate SSE client disconnects and stream cancellation', async () => {
    // 1. Worker propagates client abort and downstream cancel to DO stub request signal + reader.
    let stubSignal: AbortSignal | undefined;
    let stubCancelled = false;
    const env = {
      APP: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async (request: Request) => {
            stubSignal = request.signal;
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('retry: 2000\n\n'));
              },
              cancel() {
                stubCancelled = true;
              },
            });
            return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          },
        }),
      },
    };
    const worker = mistriWorker({ binding: 'APP', instance: 'app-1' });
    const clientAbort = new AbortController();
    const workerRes = await worker.fetch(
      new Request('https://app.test/api/live', {
        headers: { accept: 'text/event-stream' },
        signal: clientAbort.signal,
      }),
      env,
    );
    assert.equal(workerRes.status, 200);
    assert.equal(stubSignal?.aborted, false);
    clientAbort.abort();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(stubSignal?.aborted, true, 'Worker abort must propagate to Durable Object stub fetch signal');
    assert.equal(stubCancelled, true, 'Worker abort must cancel Durable Object response stream reader');

    // 2. MistriContainer proxies /api/live directly via getTcpPort with Connection: close and aborts on cancel.
    let tcpSignal: AbortSignal | undefined;
    let tcpConnectionHeader: string | null = null;
    let tcpCancelled = false;
    class TestContainer extends MistriContainer {}
    const runtime = {
      running: true,
      start: () => {},
      getTcpPort: () => ({
        fetch: async (_url: string, req: Request) => {
          tcpSignal = req.signal;
          tcpConnectionHeader = req.headers.get('connection');
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('event: hello\ndata: {}\n\n'));
            },
            cancel() {
              tcpCancelled = true;
            },
          });
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      }),
    };
    const container = new TestContainer({ container: runtime } as never, {});
    const containerRes = await container.fetch(new Request('https://app.test/api/live', { headers: { accept: 'text/event-stream' } }));
    assert.equal(containerRes.status, 200);
    assert.equal(tcpConnectionHeader, 'close');
    assert.equal(tcpSignal?.aborted, false);
    await containerRes.body!.cancel();
    assert.equal(tcpSignal?.aborted, true, 'Cancelling container SSE stream must abort tcpPort.fetch() signal');
    assert.equal(tcpCancelled, true, 'Cancelling container SSE stream must cancel upstream container reader');
  });

  test('#593: liveStream sets Connection: close, ignores already-closed requests, and reclaims disconnected slots', async (t) => {
    t.after(() => closeLiveStreams());

    // Already-destroyed response is never admitted.
    const deadReq = new EventEmitter() as unknown as IncomingMessage;
    const deadRes = fakeRes({ destroyed: true });
    await openLiveStream({
      req: deadReq,
      res: deadRes,
      account: 'acct-rc95-live',
      hubs: [],
      authority: [],
      resolve: async () => [],
      limits: { perAccount: 1 },
    });
    assert.equal(deadRes.chunks.length, 0);

    // Open one live stream (cap = 1), verify Connection: close, then mark its socket destroyed without emitting close.
    const req1 = new EventEmitter() as unknown as IncomingMessage;
    const res1 = fakeRes();
    await openLiveStream({
      req: req1,
      res: res1,
      account: 'acct-rc95-live',
      hubs: [],
      authority: [],
      resolve: async () => [],
      limits: { perAccount: 1 },
    });
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.headers.connection, 'close');
    res1.socket.destroyed = true;

    // Next stream on the same account reclaims the dead slot instead of returning 503.
    const req2 = new EventEmitter() as unknown as IncomingMessage;
    const res2 = fakeRes();
    await openLiveStream({
      req: req2,
      res: res2,
      account: 'acct-rc95-live',
      hubs: [],
      authority: [],
      resolve: async () => [],
      limits: { perAccount: 1 },
    });
    assert.equal(res2.statusCode, 200);
    assert.equal(res1.ended, true);

    // Client liveSync aborts on pagehide.
    const liveSync = readRepo('packages/mistri/src/client/liveSync.ts');
    assert.match(liveSync, /addHostListener\(window, 'pagehide', onPageHide\)/);
    assert.match(liveSync, /removeHostListener\(window, 'pagehide', onPageHide\)/);
  });

  test('#594-#597: Assistant composer focus ring, horizontal containment, bottom docking, static table headers, and steps alignment', () => {
    const panelTsx = readRepo('packages/mistri/src/client/components/AssistantPanel.tsx');
    const panelCss = readRepo('packages/mistri/src/client/components/AssistantPanel.css');
    const visualThemesCss = readRepo('packages/kit/src/client/visualThemes.css');
    const styleCss = readRepo('packages/kit/src/client/style.css');
    const stickyHeadTs = readRepo('packages/kit/src/client/components/useStickyHead.ts');

    // #594: single focus ring on outer frame, inner textarea excluded from kit focus-visible ring.
    assert.match(panelTsx, /className="assistant-compose-input"/);
    assert.match(visualThemesCss, /\.assistant-compose-input/);
    assert.match(visualThemesCss, /\.assistant-compose-box\):focus-within/);

    // #595: shell and Assistant containers constrain horizontal overflow to the table's own box.
    assert.match(styleCss, /\.layout \{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/);
    assert.match(panelCss, /\.assistant-body \{[^}]*overflow-x:\s*hidden;/);
    assert.match(panelCss, /\.assistant-words-table \{[^}]*max-width:\s*100%;/);
    assert.match(panelCss, /\.assistant-section :is\(\.dash-list, \.result-table, \.table-wrap\) \{[^}]*max-width:\s*100%;/);

    // #596: .nx-ai-surface-main fills height/width 100% and split resizable-panel does not scroll the whole column.
    assert.match(
      panelCss,
      /:is\(\.assistant-panel, \.assistant-room\) \.nx-ai-surface-main \{[^}]*height:\s*100%;[^}]*overflow:\s*hidden;/,
    );
    assert.match(
      panelCss,
      /:is\(\.assistant-panel, \.assistant-room\) \.nx-ai-surface-split > \[data-slot='resizable-panel'\] \{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*overflow:\s*hidden;/,
    );

    // #597: sticky headers disabled inside Assistant scroller and .assistant-block-wide no longer breaks past 760px.
    assert.match(stickyHeadTs, /wrap\.closest\('\.assistant-body, \.nx-ai-surface'\)/);
    assert.match(panelCss, /\.assistant-words-table th \{[^}]*position:\s*static;/);
    assert.match(panelCss, /\.assistant-section th \{[^}]*position:\s*static;/);
    assert.ok(!panelCss.includes('max-width: 1080px'), 'wide blocks must share the same 760px edges as steps disclosure');
  });

  test('#587: DateField hints and calendar labels localize through mistri.form.* framework words in Spanish public forms', (t) => {
    t.after(() => holdAppWords(undefined));
    const dateKeys = [
      'mistri.form.dateFormat',
      'mistri.form.dateAndTimeFormat',
      'mistri.form.dateOpenCalendar',
      'mistri.form.enterDate',
      'mistri.form.enterDateAndTime',
      'mistri.form.chooseDate',
      'mistri.form.chooseDateFor',
      'mistri.form.calendarFor',
      'mistri.form.previousMonth',
      'mistri.form.nextMonth',
      'mistri.form.clear',
      'mistri.form.today',
      'mistri.form.time',
      'mistri.form.timeFor',
    ] as const;
    for (const key of dateKeys) {
      assert.ok(Object.hasOwn(FRAMEWORK_WORDS, key), `${key} in FRAMEWORK_WORDS`);
      assert.ok(Object.hasOwn(FRAMEWORK_WORDS_ES, key), `${key} in FRAMEWORK_WORDS_ES`);
    }

    // Public forms never call setMessageScope(); they populate appWords via holdAppWords(form.words).
    holdAppWords(FRAMEWORK_WORDS_ES);
    assert.equal(appWord('mistri.form.dateFormat', 'Date format: MM/DD/YYYY.', { format: 'DD/MM/YYYY' }), 'Formato de fecha: DD/MM/YYYY.');
    assert.equal(
      appWord('mistri.form.dateOpenCalendar', 'Alt and Down arrow opens the calendar.'),
      'Alt y flecha abajo abren el calendario.',
    );
    assert.equal(esCopy['common.clear'], 'Borrar');
    assert.equal(esCopy['common.today'], 'Hoy');

    const dateFieldTsx = readRepo('packages/kit/src/client/components/DateField.tsx');
    assert.match(dateFieldTsx, /appWord\('mistri\.form\.dateFormat'/);
    assert.match(dateFieldTsx, /appWord\('mistri\.form\.dateOpenCalendar'/);
    assert.match(dateFieldTsx, /subscribeMessages/);
  });
});
