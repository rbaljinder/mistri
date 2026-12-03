/**
 * Server-side outbound HTTP / MCP tool bridge and HMAC-SHA256 inbound webhook verification (Wave 3B).
 *
 * Security invariants:
 * - Every outbound request routes through Mistri's SSRF-protected `egress.request` (no redirects,
 *   no link-local / cloud metadata, bounded timeout and response size).
 * - `${ENV_VAR}` references in `url` and `authValue` expand only inside this module right before
 *   the request is sent, and are never echoed to the model, logs, or browser.
 * - `access: 'write'` external tools never auto-execute from a model tool call: they pause at an
 *   explicit approval checkpoint and execute only via `POST /api/assistant/external/execute` after
 *   a signed-in viewer confirms.
 * - Inbound webhooks verify constant-time HMAC-SHA256 signatures over raw request bytes.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { DEFAULT_POLICY, request, type EgressPolicy } from '@mistriwork/engine/adapters/http/egress.js';
import { expandEnvReferences } from '@mistriwork/engine/server/auth/credentials.js';
import {
  validateExternalEndpointUrl,
  type AppAssistantExternalTool,
  type AppAssistantMcpServer,
} from '../../shared/appAssistantExternal.js';

const MAX_EXTERNAL_OUTPUT = 8_000;
const EXTERNAL_TIMEOUT_MS = 10_000;
const WEBHOOK_MAX_SKEW_MS = 5 * 60_000;
const WEBHOOK_REPLAY_TTL_MS = 5 * 60_000;
const WEBHOOK_REPLAY_MAX_ENTRIES = 4096;
const webhookReplayCache = new Map<string, number>();

/** Validate and coerce arguments against an external tool's declared `input` schema. */
export function validateExternalToolInput(tool: AppAssistantExternalTool, raw: unknown): Record<string, string | number | boolean> {
  const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const schema = tool.input;
  if (!schema) {
    const out: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(args)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    }
    return out;
  }
  const out: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(schema, key)) {
      throw new Error(`External tool "${tool.id}" does not accept parameter "${key}".`);
    }
  }
  for (const [key, field] of Object.entries(schema)) {
    const value = args[key];
    if (value === undefined || value === null || value === '') {
      if (field.required) throw new Error(`External tool "${tool.id}" requires parameter "${key}".`);
      continue;
    }
    if (field.type === 'string') {
      if (typeof value !== 'string') throw new Error(`Parameter "${key}" must be a string.`);
      out[key] = value;
    } else if (field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`Parameter "${key}" must be a number.`);
      out[key] = value;
    } else if (field.type === 'boolean') {
      if (typeof value !== 'boolean') throw new Error(`Parameter "${key}" must be a boolean.`);
      out[key] = value;
    }
  }
  return out;
}

function truncateExternal(text: string): string {
  const clean = text.trim();
  return clean.length > MAX_EXTERNAL_OUTPUT ? `${clean.slice(0, MAX_EXTERNAL_OUTPUT - 1)}…` : clean;
}

function extractMcpText(payload: unknown): { isError: boolean; text: string } {
  if (!payload || typeof payload !== 'object') return { isError: false, text: String(payload ?? '') };
  const rpc = payload as {
    error?: { message?: unknown; code?: unknown };
    result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }> } | unknown;
  };
  if (rpc.error) {
    return { isError: true, text: `MCP error: ${String(rpc.error.message ?? 'unknown error')}` };
  }
  const res = rpc.result as { isError?: boolean; content?: Array<{ type?: string; text?: string }> } | undefined;
  if (res && typeof res === 'object' && Array.isArray(res.content)) {
    const joined = res.content
      .map((part) => (typeof part?.text === 'string' ? part.text : JSON.stringify(part)))
      .filter(Boolean)
      .join('\n');
    return { isError: Boolean(res.isError), text: joined || JSON.stringify(res) };
  }
  return { isError: false, text: JSON.stringify(rpc.result ?? payload) };
}

/** Invoke a declarative external HTTP or MCP (Streamable HTTP JSON-RPC 2.0) tool through Mistri egress. */
export async function invokeExternalTool(
  tool: AppAssistantExternalTool,
  rawArgs: unknown,
  signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; output: string }> {
  const args = validateExternalToolInput(tool, rawArgs);
  const expandedUrl = expandEnvReferences(tool.url);
  const target = validateExternalEndpointUrl(expandedUrl, `externalTools.${tool.id}.url`);

  const headers: Record<string, string> = { accept: 'application/json' };
  if (tool.authHeader && tool.authValue) {
    headers[tool.authHeader.toLowerCase()] = expandEnvReferences(tool.authValue);
  }

  const policy: EgressPolicy = {
    ...DEFAULT_POLICY,
    insecure: target.protocol === 'http:',
    allowLinkLocal: false,
    timeoutMs: EXTERNAL_TIMEOUT_MS,
    maxBytes: 256 * 1024,
  };

  let method: 'GET' | 'POST' = tool.kind === 'mcp' ? 'POST' : tool.method;
  let body: Record<string, unknown> | undefined;
  if (tool.kind === 'mcp') {
    body = {
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name: tool.mcpTool!, arguments: args },
    };
  } else if (method === 'GET') {
    for (const [k, v] of Object.entries(args)) {
      target.searchParams.set(k, String(v));
    }
  } else {
    body = args;
  }

  const reply = await request(
    target,
    {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      kind: 'webhook',
      ...(signal ? { signal } : {}),
    },
    policy,
  );

  const okHttp = reply.status >= 200 && reply.status < 300;
  if (tool.kind === 'mcp') {
    const parsed = extractMcpText(reply.json);
    return {
      ok: okHttp && !parsed.isError,
      status: reply.status,
      output: truncateExternal(parsed.text || `HTTP ${reply.status}`),
    };
  }
  const serialized = reply.json !== undefined ? JSON.stringify(reply.json) : `HTTP ${reply.status}`;
  return {
    ok: okHttp,
    status: reply.status,
    output: truncateExternal(serialized),
  };
}

/**
 * Canonicalize an HMAC-SHA256 webhook signature header (`sha256=<hex>` or `<hex>`)
 * to a 64-character lowercase hex string, or `undefined` when malformed.
 */
export function canonicalizeWebhookSignature(headerValue: string | undefined): string | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  const hex = trimmed.toLowerCase().startsWith('sha256=') ? trimmed.slice(7).trim() : trimmed;
  if (!/^[0-9a-f]{64}$/i.test(hex)) return undefined;
  return hex.toLowerCase();
}

/**
 * Verify an HMAC-SHA256 webhook signature (`sha256=<hex>` or `<hex>`) in constant time.
 * When `timestampHeader` is present, validates freshness within `maxSkewMs` (default 5 minutes)
 * and verifies HMAC over `${timestamp}.${rawBody}`.
 */
export function verifyWebhookSignature(
  rawBody: Buffer,
  secret: string,
  headerValue: string | undefined,
  options?: { timestampHeader?: string; nowMs?: number; maxSkewMs?: number },
): boolean {
  if (!secret) return false;
  const canonical = canonicalizeWebhookSignature(headerValue);
  if (!canonical) return false;
  const given = Buffer.from(canonical, 'hex');
  let signedPayload = rawBody;
  if (options?.timestampHeader !== undefined) {
    const rawTs = options.timestampHeader.trim();
    if (!/^\d{10,13}$/.test(rawTs)) return false;
    const parsed = Number(rawTs);
    const tsMs = rawTs.length >= 13 ? parsed : parsed * 1000;
    const nowMs = options.nowMs ?? Date.now();
    const maxSkewMs = options.maxSkewMs ?? WEBHOOK_MAX_SKEW_MS;
    if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > maxSkewMs) return false;
    signedPayload = Buffer.concat([Buffer.from(`${rawTs}.`, 'utf8'), rawBody]);
  }
  const expected = createHmac('sha256', secret).update(signedPayload).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Bounded replay-deduplication window for signed assistant webhooks.
 * Returns `true` when the delivery is fresh and records it; returns `false` on replay within TTL.
 */
export function recordWebhookDelivery(webhookKey: string, rawBody: Buffer, sigHeader: string, nowMs = Date.now()): boolean {
  const canonicalSig = canonicalizeWebhookSignature(sigHeader) ?? sigHeader.trim().toLowerCase();
  const digest = createHash('sha256').update(webhookKey).update('\0').update(canonicalSig).update('\0').update(rawBody).digest('hex');
  const existing = webhookReplayCache.get(digest);
  if (existing !== undefined && existing > nowMs) return false;
  if (webhookReplayCache.size >= WEBHOOK_REPLAY_MAX_ENTRIES) {
    for (const [k, exp] of webhookReplayCache) {
      if (exp <= nowMs) webhookReplayCache.delete(k);
    }
    while (webhookReplayCache.size >= WEBHOOK_REPLAY_MAX_ENTRIES) {
      const oldest = webhookReplayCache.keys().next().value;
      if (oldest !== undefined) webhookReplayCache.delete(oldest);
      else break;
    }
  }
  webhookReplayCache.delete(digest);
  webhookReplayCache.set(digest, nowMs + WEBHOOK_REPLAY_TTL_MS);
  return true;
}

interface DiscoveredMcpServerResult {
  id: string;
  label: string;
  description?: string;
  defaultAccess: 'read' | 'write';
  ok: boolean;
  error?: string;
  tools: AppAssistantExternalTool[];
}

interface RawDiscoveredMcpTool {
  readonly mcpTool: string;
  readonly safeName: string;
  readonly title?: string;
  readonly description?: string;
  readonly input?: AppAssistantExternalTool['input'];
}

const MCP_CACHE_TTL_MS = 60_000;
const MCP_CACHE_MAX_ENTRIES = 64;
const mcpDiscoveryCache = new Map<string, { expiresAt: number; rawTools: readonly RawDiscoveredMcpTool[] }>();

function projectMcpTools(server: AppAssistantMcpServer, rawTools: readonly RawDiscoveredMcpTool[]): AppAssistantExternalTool[] {
  const allowSet = server.allowTools ? new Set(server.allowTools) : undefined;
  const tools: AppAssistantExternalTool[] = [];
  for (const item of rawTools) {
    if (allowSet && !allowSet.has(item.mcpTool)) continue;
    const id = `${server.id}__${item.safeName}`;
    const label = item.title ?? `${server.label}: ${item.mcpTool}`.slice(0, 80);
    const description = item.description ?? `Invoke ${item.mcpTool} on ${server.label}.`;
    tools.push({
      id,
      label,
      description,
      kind: 'mcp',
      url: server.url,
      method: 'POST',
      mcpTool: item.mcpTool,
      ...(server.authHeader && server.authValue ? { authHeader: server.authHeader, authValue: server.authValue } : {}),
      access: server.defaultAccess,
      ...(server.roles ? { roles: server.roles } : {}),
      ...(item.input ? { input: item.input } : {}),
    });
  }
  return tools;
}

function mapMcpInputSchema(raw: unknown): AppAssistantExternalTool['input'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const schema = raw as { properties?: Record<string, unknown>; required?: unknown };
  if (!schema.properties || typeof schema.properties !== 'object') return undefined;
  const reqSet = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : []);
  const out: NonNullable<AppAssistantExternalTool['input']> = {};
  for (const [param, def] of Object.entries(schema.properties)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,47}$/.test(param) || !def || typeof def !== 'object') continue;
    const d = def as { type?: unknown; description?: unknown };
    const t = d.type === 'integer' ? 'number' : d.type;
    if (t !== 'string' && t !== 'number' && t !== 'boolean') continue;
    out[param] = {
      type: t,
      ...(typeof d.description === 'string' && d.description.trim() ? { description: d.description.trim().slice(0, 200) } : {}),
      ...(reqSet.has(param) ? { required: true } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Discover tools from a declarative MCP server via Streamable HTTP JSON-RPC 2.0 `tools/list`.
 * Routes strictly through Mistri's SSRF-protected egress client and caches raw tool metadata briefly per endpoint
 * (never caching auth headers, auth values, or caller roles).
 */
export async function discoverMcpServerTools(
  server: AppAssistantMcpServer,
  signal?: AbortSignal,
  options?: { forceRefresh?: boolean },
): Promise<DiscoveredMcpServerResult> {
  const expandedUrl = expandEnvReferences(server.url);
  const authFingerprint =
    server.authHeader && server.authValue
      ? createHash('sha256')
          .update(`${server.authHeader.toLowerCase()}\0${expandEnvReferences(server.authValue)}`)
          .digest('hex')
      : '';
  const cacheKey = `${expandedUrl}\0${authFingerprint}`;
  const now = Date.now();
  const cached = !options?.forceRefresh ? mcpDiscoveryCache.get(cacheKey) : undefined;
  if (cached && cached.expiresAt > now) {
    // Refresh LRU order.
    mcpDiscoveryCache.delete(cacheKey);
    mcpDiscoveryCache.set(cacheKey, cached);
    return {
      id: server.id,
      label: server.label,
      ...(server.description ? { description: server.description } : {}),
      defaultAccess: server.defaultAccess,
      ok: true,
      tools: projectMcpTools(server, cached.rawTools),
    };
  }
  try {
    const target = validateExternalEndpointUrl(expandedUrl, `mcpServers.${server.id}.url`);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (server.authHeader && server.authValue) {
      headers[server.authHeader.toLowerCase()] = expandEnvReferences(server.authValue);
    }
    const policy: EgressPolicy = {
      ...DEFAULT_POLICY,
      insecure: target.protocol === 'http:',
      allowLinkLocal: false,
      timeoutMs: EXTERNAL_TIMEOUT_MS,
      maxBytes: 256 * 1024,
    };
    const reply = await request(
      target,
      {
        method: 'POST',
        headers,
        body: { jsonrpc: '2.0', id: Date.now(), method: 'tools/list', params: {} },
        kind: 'webhook',
        ...(signal ? { signal } : {}),
      },
      policy,
    );
    if (reply.status < 200 || reply.status >= 300) {
      return {
        id: server.id,
        label: server.label,
        ...(server.description ? { description: server.description } : {}),
        defaultAccess: server.defaultAccess,
        ok: false,
        error: `MCP server returned HTTP ${reply.status}.`,
        tools: [],
      };
    }
    const rpc = reply.json as { error?: { message?: unknown }; result?: { tools?: unknown[] } } | undefined;
    if (rpc?.error) {
      return {
        id: server.id,
        label: server.label,
        ...(server.description ? { description: server.description } : {}),
        defaultAccess: server.defaultAccess,
        ok: false,
        error: String(rpc.error.message ?? 'MCP tools/list error'),
        tools: [],
      };
    }
    const rawItems = Array.isArray(rpc?.result?.tools) ? rpc!.result!.tools! : [];
    const rawTools: RawDiscoveredMcpTool[] = [];
    for (const item of rawItems.slice(0, 32)) {
      if (!item || typeof item !== 'object') continue;
      const t = item as { name?: unknown; title?: unknown; description?: unknown; inputSchema?: unknown };
      if (typeof t.name !== 'string' || !t.name.trim() || t.name.length > 80) continue;
      const mcpTool = t.name.trim();
      const safeName = mcpTool
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .slice(0, 32);
      const title = typeof t.title === 'string' && t.title.trim() ? t.title.trim().slice(0, 80) : undefined;
      const description = typeof t.description === 'string' && t.description.trim() ? t.description.trim().slice(0, 240) : undefined;
      const input = mapMcpInputSchema(t.inputSchema);
      rawTools.push({
        mcpTool,
        safeName,
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(input ? { input } : {}),
      });
    }
    if (mcpDiscoveryCache.size >= MCP_CACHE_MAX_ENTRIES) {
      for (const [k, v] of mcpDiscoveryCache) {
        if (v.expiresAt <= now) mcpDiscoveryCache.delete(k);
      }
      while (mcpDiscoveryCache.size >= MCP_CACHE_MAX_ENTRIES) {
        const oldest = mcpDiscoveryCache.keys().next().value;
        if (oldest !== undefined) mcpDiscoveryCache.delete(oldest);
        else break;
      }
    }
    mcpDiscoveryCache.delete(cacheKey);
    mcpDiscoveryCache.set(cacheKey, { expiresAt: Date.now() + MCP_CACHE_TTL_MS, rawTools });
    return {
      id: server.id,
      label: server.label,
      ...(server.description ? { description: server.description } : {}),
      defaultAccess: server.defaultAccess,
      ok: true,
      tools: projectMcpTools(server, rawTools),
    };
  } catch (err) {
    return {
      id: server.id,
      label: server.label,
      ...(server.description ? { description: server.description } : {}),
      defaultAccess: server.defaultAccess,
      ok: false,
      error: err instanceof Error ? err.message : 'MCP discovery failed.',
      tools: [],
    };
  }
}

/** Merge statically declared externalTools with live-discovered tools from permitted `mcpServers`. */
export async function resolveExternalToolsWithMcp(
  externalTools: Record<string, AppAssistantExternalTool> | undefined,
  mcpServers: Record<string, AppAssistantMcpServer> | undefined,
  signal?: AbortSignal,
): Promise<Record<string, AppAssistantExternalTool> | undefined> {
  if (!mcpServers || !Object.keys(mcpServers).length) return externalTools;
  const merged: Record<string, AppAssistantExternalTool> = { ...(externalTools ?? {}) };
  const results = await Promise.all(Object.values(mcpServers).map((srv) => discoverMcpServerTools(srv, signal)));
  for (const res of results) {
    for (const tool of res.tools) {
      if (!Object.hasOwn(merged, tool.id)) merged[tool.id] = tool;
    }
  }
  return Object.keys(merged).length ? merged : undefined;
}
