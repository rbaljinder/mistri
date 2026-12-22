/**
 * Interactive local loopback Dev Studio v2 cockpit (`mistri studio`, Epic 5.2):
 *
 * - Per-request SQL round-trip waterfall (`GET/POST /__studio/api/traces`)
 * - Live row-policy & grant trace inspector (`POST /__studio/api/policy-explain`)
 * - Full-text search index debugger (`POST /__studio/api/search-debug`)
 * - Offline PWA queue simulator (`POST /__studio/api/offline-sim`)
 * - Inbound webhook HMAC signer & replay tool (`POST /__studio/api/webhook-replay`)
 *
 * Loopback-only (`127.0.0.1` / `localhost` / `::1`), zero external CDN assets,
 * and `X-Content-Type-Options: nosniff` + `Cache-Control: no-store` on every reply.
 */
import { createHmac } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AppDef } from '../../shared/app.js';
import { analyzeSlowSqlForIndex, type AdvisoryDialect } from '../observe/indexAdvisory.js';

interface StudioObserverLike {
  readonly slowMs?: number;
  listTraces?(limit?: number): readonly unknown[];
  slowQueries?(
    limit?: number,
  ): readonly { readonly sql?: string; readonly durationMs?: number; readonly dialect?: AdvisoryDialect; readonly advisory?: string }[];
}

interface StudioSearchProvider {
  search(collection: string, query: string, options?: { readonly limit?: number }): Promise<readonly unknown[]> | readonly unknown[];
}

interface StudioSqlStatement {
  readonly wave: number;
  readonly sql: string;
  readonly durationMs: number;
  readonly rows?: number;
}

interface StudioRequestTrace {
  readonly id: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly totalMs: number;
  readonly roundTrips: number;
  readonly statements: readonly StudioSqlStatement[];
  readonly at: string;
}

interface StudioInboundTarget {
  readonly name: string;
  readonly path: string;
  readonly secretEnv: string;
  readonly signatureHeader: string;
  readonly timestampHeader: string;
  readonly algorithm?: 'sha256' | 'sha512';
  readonly encoding?: 'hex' | 'base64';
  readonly prefix?: string;
}

interface DevStudioOptions {
  readonly app?: Pick<AppDef, 'id' | 'name' | 'auth' | 'resources' | 'views'>;
  /** Optional live ObserverStore attached to the running dev server for slow-query & index advisories. */
  readonly observer?: StudioObserverLike;
  /** Default SQL dialect for index advisory hints when statements omit dialect metadata. */
  readonly dialect?: AdvisoryDialect;
  /** Optional live search provider for full-text index debugging. */
  readonly search?: StudioSearchProvider;
  /** Optional declared queueable commands (`offline !== 'reject'`) for PWA simulation. */
  readonly commands?: ReadonlyArray<{ readonly id: string; readonly target?: string; readonly offline?: 'queue' | 'reject' }>;
  /** Optional declared inbound webhook endpoints for signed local replay. */
  readonly inbound?: readonly StudioInboundTarget[];
  /** Optional loopback target origin (e.g. `http://127.0.0.1:3000`) for live webhook replay and trace proxy fallback. */
  readonly targetOrigin?: string;
  /** Maximum traces kept in the in-memory ring buffer (default 200). */
  readonly maxTraces?: number;
  /** Injectable fetch implementation for webhook replay tests. */
  readonly fetch?: typeof fetch;
  /** Environment map used to look up HMAC secrets for local webhook replay. */
  readonly env?: NodeJS.ProcessEnv;
}

const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(payload, 'utf8')),
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage, maxBytes = 128 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.byteLength;
    if (total > maxBytes) throw new Error('Request body too large.');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected JSON object body.');
  return parsed as Record<string, unknown>;
}

/** Explain effective role grants, hidden columns, and row-policy posture for `(role, resource, action)`. */
function explainStudioPolicy(
  app: Pick<AppDef, 'auth' | 'resources'> | undefined,
  input: { readonly role: string; readonly resource: string; readonly action?: 'read' | 'write' },
) {
  const action = input.action ?? 'read';
  const roleGrant = app?.auth?.roles?.[input.role] as
    | {
        readonly read?: boolean | readonly string[];
        readonly write?: boolean | readonly string[];
        readonly fields?: Record<string, unknown>;
        readonly service?: boolean;
      }
    | undefined;
  const resourceDef = app?.resources?.[input.resource];
  if (!roleGrant) {
    return {
      allowed: false,
      reason: `Role "${input.role}" is not declared in auth.roles.`,
      role: input.role,
      resource: input.resource,
      action,
      hiddenFields: resourceDef?.hidden ?? [],
      rowPolicyMode: app?.auth?.rows ?? 'all',
    };
  }
  const list = action === 'write' ? roleGrant.write : roleGrant.read;
  const allowed = list === true || (Array.isArray(list) && list.includes(input.resource));
  const hiddenFields = [...(resourceDef?.hidden ?? [])];
  const rowPolicyMode = app?.auth?.rows ?? 'all';
  return {
    allowed,
    reason: allowed
      ? `Role "${input.role}" grants ${action} on "${input.resource}" under auth.rows="${rowPolicyMode}".`
      : `Role "${input.role}" does not grant ${action} on "${input.resource}".`,
    role: input.role,
    resource: input.resource,
    action,
    serviceRole: roleGrant.service === true,
    hiddenFields,
    auditedReads: Boolean(resourceDef?.audit?.reads),
    rowPolicyMode,
    policyOwner: resourceDef?.owner ?? null,
  };
}

/** Simulate offline PWA command queue admission, idempotency deduplication, and deterministic replay order. */
function simulateStudioOfflineQueue(
  declaredCommands: ReadonlyArray<{ readonly id: string; readonly target?: string; readonly offline?: 'queue' | 'reject' }>,
  queue: ReadonlyArray<{
    readonly idempotencyKey: string;
    readonly command: string;
    readonly recordKey?: string;
    readonly expectedVersion?: number;
  }>,
) {
  const byId = new Map(declaredCommands.map((c) => [c.id, c]));
  const seenKeys = new Set<string>();
  const plan: Array<{
    readonly index: number;
    readonly idempotencyKey: string;
    readonly command: string;
    readonly status: 'queued' | 'duplicate_skipped' | 'rejected_offline';
    readonly reason: string;
  }> = [];
  for (let i = 0; i < queue.length; i += 1) {
    const item = queue[i]!;
    if (seenKeys.has(item.idempotencyKey)) {
      plan.push({
        index: i,
        idempotencyKey: item.idempotencyKey,
        command: item.command,
        status: 'duplicate_skipped',
        reason: `Idempotency-Key "${item.idempotencyKey}" already queued; replay will deduplicate.`,
      });
      continue;
    }
    seenKeys.add(item.idempotencyKey);
    const meta = byId.get(item.command);
    if (!meta) {
      plan.push({
        index: i,
        idempotencyKey: item.idempotencyKey,
        command: item.command,
        status: 'rejected_offline',
        reason: `Command "${item.command}" is not declared.`,
      });
      continue;
    }
    if (meta.offline === 'reject') {
      plan.push({
        index: i,
        idempotencyKey: item.idempotencyKey,
        command: item.command,
        status: 'rejected_offline',
        reason: `Command "${item.command}" declares offline: "reject" and requires a live connection.`,
      });
      continue;
    }
    plan.push({
      index: i,
      idempotencyKey: item.idempotencyKey,
      command: item.command,
      status: 'queued',
      reason: `Queued for ordered FIFO replay on reconnect${item.expectedVersion !== undefined ? ` (If-Match v${item.expectedVersion})` : ''}.`,
    });
  }
  return {
    total: queue.length,
    queued: plan.filter((p) => p.status === 'queued').length,
    duplicates: plan.filter((p) => p.status === 'duplicate_skipped').length,
    rejected: plan.filter((p) => p.status === 'rejected_offline').length,
    plan,
  };
}

function renderStudioHtml(appName: string): string {
  const safeName = appName.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" />
<title>Mistri Studio — ${safeName}</title>
<style>
  :root { color-scheme: dark light; --bg: #0f1115; --card: #171a21; --line: #282d38; --ink: #e8ecf4; --muted: #9aa3b2; --accent: #5b8cff; }
  @media (prefers-color-scheme: light) { :root { --bg: #f6f7f9; --card: #fff; --line: #dde1e8; --ink: #141820; --muted: #5a6475; --accent: #2d5be3; } }
  body { margin: 0; font: 14px/1.5 system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink); }
  header { display: flex; justify-content: space-between; align-items: center; padding: 12px 20px; border-bottom: 1px solid var(--line); background: var(--card); }
  main { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; padding: 20px; }
  section { border: 1px solid var(--line); border-radius: 10px; background: var(--card); padding: 16px; }
  h2 { margin: 0 0 10px; font-size: 15px; }
  pre { margin: 8px 0 0; padding: 10px; border-radius: 6px; background: var(--bg); overflow: auto; font: 12px/1.4 ui-monospace, monospace; max-height: 260px; }
  button { padding: 6px 12px; border-radius: 6px; border: 1px solid var(--line); background: var(--accent); color: #fff; cursor: pointer; font-weight: 500; }
  input, select, textarea { width: 100%; box-sizing: border-box; margin: 4px 0 8px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--ink); font: inherit; }
</style>
</head>
<body>
<header><strong>Mistri Studio v2 — ${safeName}</strong><span style="color:var(--muted)">Loopback Dev Cockpit</span></header>
<main>
  <section><h2>SQL Round-Trip Waterfall</h2><button id="refresh-traces">Refresh Traces</button><pre id="traces">Loading…</pre></section>
  <section><h2>Row-Policy &amp; Grant Inspector</h2><input id="p-role" placeholder="Role (e.g. admin)" /><input id="p-res" placeholder="Resource" /><button id="run-policy">Explain</button><pre id="policy-out">Ready.</pre></section>
  <section><h2>Full-Text Search Debugger</h2><input id="s-col" placeholder="Collection" /><input id="s-q" placeholder="Query" /><button id="run-search">Search</button><pre id="search-out">Ready.</pre></section>
  <section><h2>Offline PWA Queue &amp; Webhook Replay</h2><button id="run-status">Inspect App Status</button><pre id="status-out">Ready.</pre></section>
</main>
<script>
const $ = (id) => document.getElementById(id);
async function refreshTraces(){ const r = await fetch('/__studio/api/traces'); $('traces').textContent = JSON.stringify(await r.json(), null, 2); }
$('refresh-traces').onclick = refreshTraces;
$('run-policy').onclick = async () => { const r = await fetch('/__studio/api/policy-explain',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({role:$('p-role').value,resource:$('p-res').value})}); $('policy-out').textContent = JSON.stringify(await r.json(), null, 2); };
$('run-search').onclick = async () => { const r = await fetch('/__studio/api/search-debug',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({collection:$('s-col').value,query:$('s-q').value})}); $('search-out').textContent = JSON.stringify(await r.json(), null, 2); };
$('run-status').onclick = async () => { const r = await fetch('/__studio/api/status'); $('status-out').textContent = JSON.stringify(await r.json(), null, 2); };
refreshTraces();
</script>
</body>
</html>`;
}

/** Create the HTTP handler and trace recorder for Mistri Dev Studio v2. */
export function createDevStudio(options: DevStudioOptions & { readonly embedded?: boolean } = {}) {
  const maxTraces = options.maxTraces ?? 200;
  const traces: StudioRequestTrace[] = [];
  const sseListeners = new Set<ServerResponse>();
  const fetcher = options.fetch ?? fetch;
  const env = options.env ?? process.env;

  const recordTrace = (trace: StudioRequestTrace) => {
    const frozen = Object.freeze({ ...trace, statements: Object.freeze([...trace.statements]) });
    traces.unshift(frozen);
    if (traces.length > maxTraces) traces.length = maxTraces;
    if (sseListeners.size > 0) {
      const frame = `event: trace\ndata: ${JSON.stringify(frozen)}\n\n`;
      for (const client of sseListeners) {
        if (client.writableEnded || client.destroyed) {
          sseListeners.delete(client);
          continue;
        }
        try {
          client.write(frame);
        } catch {
          sseListeners.delete(client);
        }
      }
    }
  };

  /** Attach a zero-overhead-when-unused loopback timing tap to an HTTP request/response pair. */
  const tapHttpRequest = (req: IncomingMessage, res: ServerResponse, getStatements?: () => readonly StudioSqlStatement[]): void => {
    const reqUrl = req.url ?? '/';
    if (reqUrl.startsWith('/__studio')) return;
    const started = performance.now();
    const method = (req.method ?? 'GET').toUpperCase();
    res.once('finish', () => {
      const totalMs = Number((performance.now() - started).toFixed(2));
      const statements = getStatements ? [...getStatements()] : [];
      const waves = statements.length ? new Set(statements.map((s) => s.wave)).size : 0;
      recordTrace({
        id: `tr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        method,
        path: reqUrl,
        status: res.statusCode,
        totalMs,
        roundTrips: waves,
        statements,
        at: new Date().toISOString(),
      });
    });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    const isRootCockpit = (!options.embedded && path === '/') || path === '/__studio' || path === '/__studio/';
    if (isRootCockpit) {
      const html = renderStudioHtml(options.app?.name ?? options.app?.id ?? 'Local App');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
        'content-length': String(Buffer.byteLength(html, 'utf8')),
      });
      res.end(html);
      return true;
    }

    if (!path.startsWith('/__studio/api/')) return false;

    try {
      if (path === '/__studio/api/status' && method === 'GET') {
        sendJson(res, 200, {
          studioVersion: 2,
          embedded: Boolean(options.embedded),
          app: options.app
            ? {
                id: options.app.id,
                name: options.app.name,
                roles: Object.keys(options.app.auth?.roles ?? {}),
                resources: Object.keys(options.app.resources ?? {}),
              }
            : null,
          traceCount: traces.length,
          inboundEndpoints: (options.inbound ?? []).map((e) => ({ name: e.name, path: e.path })),
          commands: options.commands ?? [],
          searchAttached: Boolean(options.search),
        });
        return true;
      }

      if (path === '/__studio/api/traces/stream' && method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
          connection: 'keep-alive',
          'x-content-type-options': 'nosniff',
        });
        res.write(': ok\n\n');
        sseListeners.add(res);
        req.once('close', () => {
          sseListeners.delete(res);
        });
        return true;
      }

      if (path === '/__studio/api/advisories' && method === 'GET') {
        const minMs = Number(url.searchParams.get('minMs') ?? options.observer?.slowMs ?? 50);
        const dialect = options.dialect ?? 'postgres';
        const advisories: Array<{
          readonly sql: string;
          readonly durationMs: number;
          readonly dialect: AdvisoryDialect;
          readonly ddl: string;
          readonly table: string;
          readonly method: 'btree' | 'gin';
          readonly partialWhere?: string;
        }> = [];
        const seenDdl = new Set<string>();

        const addCandidate = (sql: string, durationMs: number, stmtDialect: AdvisoryDialect = dialect) => {
          if (durationMs < minMs) return;
          const analyzed = analyzeSlowSqlForIndex(sql, { dialect: stmtDialect });
          if (!analyzed || seenDdl.has(analyzed.ddl)) return;
          seenDdl.add(analyzed.ddl);
          advisories.push({
            sql,
            durationMs,
            dialect: analyzed.dialect,
            ddl: analyzed.ddl,
            table: analyzed.table,
            method: analyzed.method,
            ...(analyzed.partialWhere ? { partialWhere: analyzed.partialWhere } : {}),
          });
        };

        if (options.observer?.slowQueries) {
          for (const q of options.observer.slowQueries(100)) {
            if (typeof q.sql === 'string') addCandidate(q.sql, Number(q.durationMs ?? minMs), q.dialect ?? dialect);
          }
        }
        for (const tr of traces) {
          for (const st of tr.statements) {
            addCandidate(st.sql, st.durationMs, dialect);
          }
        }
        sendJson(res, 200, { count: advisories.length, thresholdMs: minMs, dialect, advisories });
        return true;
      }

      if (path === '/__studio/api/traces') {
        if (method === 'GET') {
          const limit = Math.min(maxTraces, Math.max(1, Number(url.searchParams.get('limit') ?? 50)));
          const minMs = Number(url.searchParams.get('minMs') ?? 0);
          const minWaves = Number(url.searchParams.get('minWaves') ?? 0);
          if (!traces.length && options.targetOrigin && LOOPBACK_ORIGIN_RE.test(options.targetOrigin)) {
            try {
              const targetUrl = `${options.targetOrigin.replace(/\/$/, '')}/_mistri/observe/api/traces?limit=${limit}`;
              const upstream = await fetcher(targetUrl, { headers: { accept: 'application/json' } });
              if (upstream.ok) {
                const body = (await upstream.json()) as { traces?: unknown[] } | unknown[];
                const list = Array.isArray(body) ? body : Array.isArray(body?.traces) ? body.traces : [];
                sendJson(res, 200, {
                  count: list.length,
                  totalStored: list.length,
                  avgRoundTrips: 0,
                  proxiedFrom: targetUrl,
                  traces: list,
                });
                return true;
              }
            } catch {
              /* fall back to local empty ring buffer when target is unreachable */
            }
          }
          const filtered = traces.filter(
            (t) =>
              (!Number.isFinite(minMs) || minMs <= 0 || t.totalMs >= minMs) &&
              (!Number.isFinite(minWaves) || minWaves <= 0 || t.roundTrips >= minWaves),
          );
          const slice = filtered.slice(0, limit);
          const avgRoundTrips = slice.length ? Number((slice.reduce((acc, t) => acc + t.roundTrips, 0) / slice.length).toFixed(2)) : 0;
          sendJson(res, 200, { count: slice.length, totalStored: traces.length, avgRoundTrips, traces: slice });
          return true;
        }
        if (method === 'POST') {
          const body = await readJson(req);
          const stmts = Array.isArray(body.statements) ? (body.statements as StudioSqlStatement[]) : [];
          const waves = stmts.length ? new Set(stmts.map((s) => s.wave)).size : Number(body.roundTrips ?? 0);
          recordTrace({
            id: typeof body.id === 'string' ? body.id : `tr_${Date.now()}`,
            method: typeof body.method === 'string' ? body.method : 'GET',
            path: typeof body.path === 'string' ? body.path : '/',
            status: Number(body.status ?? 200),
            totalMs: Number(body.totalMs ?? 0),
            roundTrips: waves,
            statements: stmts,
            at: new Date().toISOString(),
          });
          sendJson(res, 201, { ok: true, count: traces.length });
          return true;
        }
      }

      if (path === '/__studio/api/policy-explain' && method === 'POST') {
        const body = await readJson(req);
        const role = typeof body.role === 'string' ? body.role : '';
        const resource = typeof body.resource === 'string' ? body.resource : '';
        const action = body.action === 'write' ? 'write' : 'read';
        sendJson(res, 200, explainStudioPolicy(options.app, { role, resource, action }));
        return true;
      }

      if (path === '/__studio/api/search-debug' && method === 'POST') {
        const body = await readJson(req);
        const collection = typeof body.collection === 'string' ? body.collection : '';
        const query = typeof body.query === 'string' ? body.query : '';
        const limit = Math.min(100, Math.max(1, Number(body.limit ?? 20)));
        if (!options.search) {
          sendJson(res, 200, { attached: false, collection, query, tokens: query.trim().split(/\s+/).filter(Boolean), hits: [] });
          return true;
        }
        const hits = await options.search.search(collection, query, { limit });
        sendJson(res, 200, {
          attached: true,
          collection,
          query,
          tokens: query.trim().split(/\s+/).filter(Boolean),
          hitCount: hits.length,
          hits,
        });
        return true;
      }

      if (path === '/__studio/api/offline-sim' && method === 'POST') {
        const body = await readJson(req);
        const queue = Array.isArray(body.queue)
          ? (body.queue as Array<{ idempotencyKey: string; command: string; recordKey?: string; expectedVersion?: number }>)
          : [];
        sendJson(res, 200, simulateStudioOfflineQueue(options.commands ?? [], queue));
        return true;
      }

      if (path === '/__studio/api/webhook-replay' && method === 'POST') {
        const body = await readJson(req);
        const name = typeof body.endpoint === 'string' ? body.endpoint : '';
        const endpoint = (options.inbound ?? []).find((e) => e.name === name);
        if (!endpoint) {
          sendJson(res, 404, { error: `Unknown inbound endpoint "${name}".` });
          return true;
        }
        const rawPayload = typeof body.payload === 'string' ? body.payload : JSON.stringify(body.payload ?? {});
        const timestamp = typeof body.timestamp === 'string' ? body.timestamp : String(Math.floor(Date.now() / 1000));
        const secret = typeof body.secret === 'string' ? body.secret : (env[endpoint.secretEnv] ?? '');
        if (!secret) {
          sendJson(res, 400, { error: `Secret env "${endpoint.secretEnv}" is not set.` });
          return true;
        }
        const alg = endpoint.algorithm ?? 'sha256';
        const enc = endpoint.encoding ?? 'hex';
        const digest = createHmac(alg, secret).update(`${timestamp}.${rawPayload}`, 'utf8').digest(enc);
        const signature = `${endpoint.prefix ?? ''}${digest}`;
        const origin = typeof body.targetOrigin === 'string' ? body.targetOrigin : options.targetOrigin;
        if (!origin) {
          sendJson(res, 200, {
            dryRun: true,
            url: endpoint.path,
            headers: {
              [endpoint.timestampHeader]: timestamp,
              [endpoint.signatureHeader]: signature,
              'content-type': 'application/json',
            },
          });
          return true;
        }
        if (!LOOPBACK_ORIGIN_RE.test(origin)) {
          sendJson(res, 400, { error: 'Studio webhook replay only delivers to loopback origins (127.0.0.1 / localhost).' });
          return true;
        }
        const targetUrl = `${origin.replace(/\/$/, '')}${endpoint.path}`;
        const reply = await fetcher(targetUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [endpoint.timestampHeader]: timestamp,
            [endpoint.signatureHeader]: signature,
          },
          body: rawPayload,
        });
        const replyText = await reply.text();
        sendJson(res, 200, {
          dryRun: false,
          url: targetUrl,
          status: reply.status,
          body: replyText,
          signatureHeader: endpoint.signatureHeader,
          timestamp,
        });
        return true;
      }

      sendJson(res, 404, { error: 'Unknown studio endpoint.' });
      return true;
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      return true;
    }
  };

  const close = () => {
    for (const client of sseListeners) {
      try {
        if (!client.writableEnded) client.end();
      } catch {
        // Ignore already-closed client
      }
    }
    sseListeners.clear();
  };

  return Object.freeze({ handle, recordTrace, tapHttpRequest, close, getTraces: () => Object.freeze([...traces]) });
}
