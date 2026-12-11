/**
 * Google Gemini provider behind Mistri's single `AssistantModel` interface
 * (`assistantModel.ts`): Gemini's `streamGenerateContent?alt=sse` endpoint over
 * plain `fetch` (zero external SDK dependencies), with SSRF-safe endpoint
 * validation, live text/reasoning/tool-call streaming, structured usage
 * accounting (`inputTokens`, `outputTokens`, `cachedInputTokens`), and Gemini
 * prompt caching (`cachedContent` / `createGoogleCachedContent`).
 */
import { refusedLiteral } from '@mistriwork/engine/adapters/net/networkPolicy.js';
import type { AssistantModel, ModelBlock, ModelMessage, ModelRequest, ModelUsage } from './assistantModel.js';
import { ModelUnavailable, modelRefused, streamCallbacks, type ModelStreamSink } from './assistantModelRefusal.js';

/** The reply, as AssistantModel's stream returns it. */
type ModelReply = Awaited<ReturnType<AssistantModel['stream']>>;

const GOOGLE_GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const GOOGLE_CACHE_API = 'https://generativelanguage.googleapis.com/v1beta/cachedContents';
const GOOGLE_DEADLINE_MS = 300_000;

const GOOGLE_THINKING_BUDGETS: Record<'low' | 'medium' | 'high', number> = {
  low: 1024,
  medium: 4096,
  high: 16384,
};

export interface GoogleModelOptions {
  /** Override base URL (defaults to Google Generative Language API v1beta models endpoint). */
  readonly baseUrl?: string;
  /** Additional static request headers. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional default Gemini cached content resource name (`cachedContents/...`). */
  readonly cachedContent?: string;
  /** Optional default prompt cache key (`cachedContents/...` resource name or stable cache hint). */
  readonly promptCacheKey?: string;
  /** Allow private/loopback baseUrl (for local proxies or tests); link-local/metadata is always blocked. */
  readonly allowPrivate?: boolean;
  /** Environment variable name shown when the provider refuses the API key. */
  readonly keyEnv?: string;
}

/**
 * Validate a Google Gemini endpoint URL against Mistri's core SSRF network policy.
 * Link-local / cloud metadata addresses are always refused; private/loopback addresses
 * and plain `http:` require explicit `allowPrivate: true`.
 */
export function validateGoogleEndpoint(rawUrl: string, allowPrivate = false): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ModelUnavailable('The configured Google Gemini endpoint URL is invalid.', `invalid Google baseUrl: ${rawUrl}`);
  }
  const schemeOk = url.protocol === 'https:' || (allowPrivate && url.protocol === 'http:');
  if (!schemeOk) {
    throw new ModelUnavailable(
      'The configured Google Gemini endpoint must use HTTPS.',
      `refused non-HTTPS Google endpoint (${url.protocol})`,
    );
  }
  if (refusedLiteral(url.hostname, { allowPrivate, allowLinkLocal: false })) {
    throw new ModelUnavailable(
      'The configured Google Gemini endpoint address is blocked by egress policy.',
      `SSRF policy refused Google endpoint host ${url.hostname}`,
    );
  }
  return url;
}

function googleContents(messages: readonly ModelMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const callNames = new Map<string, string>();
  for (const msg of messages) {
    const role = msg.role === 'assistant' ? 'model' : 'user';
    if (typeof msg.content === 'string') {
      out.push({ role, parts: [{ text: msg.content }] });
      continue;
    }
    const parts: Array<Record<string, unknown>> = [];
    for (const block of msg.content) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        parts.push({ text: block.text });
      } else if ((block.type === 'image' || block.type === 'document') && block.source && typeof block.source === 'object') {
        const src = block.source as { media_type?: unknown; data?: unknown };
        if (typeof src.media_type === 'string' && typeof src.data === 'string') {
          parts.push({ inlineData: { mimeType: src.media_type, data: src.data } });
        }
      } else if (block.type === 'tool_use') {
        const id = String(block.id ?? '');
        const name = String(block.name ?? '');
        if (id && name) callNames.set(id, name);
        parts.push({
          functionCall: {
            ...(id ? { id } : {}),
            name,
            args: (block.input as Record<string, unknown>) ?? {},
          },
        });
      } else if (block.type === 'tool_result') {
        const id = String(block.tool_use_id ?? '');
        const name = callNames.get(id) ?? 'tool';
        let parsed: Record<string, unknown>;
        try {
          const raw = JSON.parse(String(block.content ?? '{}')) as unknown;
          parsed = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : { result: raw };
        } catch {
          parsed = { result: String(block.content ?? '') };
        }
        parts.push({
          functionResponse: {
            ...(id ? { id } : {}),
            name,
            response: parsed,
          },
        });
      }
    }
    if (parts.length) out.push({ role, parts });
  }
  return out;
}

function resolveCachedContent(
  request: ModelRequest,
  options?: { readonly cachedContent?: string; readonly promptCacheKey?: string },
): string | undefined {
  const explicit = request.cachedContent ?? options?.cachedContent;
  if (explicit?.trim()) return explicit.trim();
  const key = request.promptCacheKey ?? options?.promptCacheKey;
  if (key?.trim().startsWith('cachedContents/')) return key.trim();
  return undefined;
}

/** Build a Google Gemini `streamGenerateContent` request body from a Mistri `ModelRequest`. */
export function googleBody(
  request: ModelRequest,
  options?: { readonly cachedContent?: string; readonly promptCacheKey?: string },
): Record<string, unknown> {
  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: request.maxTokens,
  };
  if (request.effort) {
    generationConfig.thinkingConfig = {
      includeThoughts: true,
      thinkingBudget: GOOGLE_THINKING_BUDGETS[request.effort],
    };
  }
  const cachedContent = resolveCachedContent(request, options);
  const body: Record<string, unknown> = {
    contents: googleContents(request.messages),
    generationConfig,
  };
  if (cachedContent) {
    // Gemini explicit context caching binds systemInstruction and tools into the cachedContent resource.
    body.cachedContent = cachedContent;
    if (request.answerOnly) {
      body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    }
    return body;
  }
  if (request.system) {
    body.systemInstruction = { parts: [{ text: request.system }] };
  }
  if (request.tools.length && !request.answerOnly) {
    body.tools = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.input_schema,
        })),
      },
    ];
  } else if (request.answerOnly) {
    body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
  }
  return body;
}

/**
 * Read one Google Gemini SSE stream into a Mistri `ModelReply`, streaming text,
 * thought/reasoning deltas, and function-call deltas live while populating both
 * legacy (`input`, `output`, `cacheRead`, `cacheWrite`) and structured
 * (`inputTokens`, `outputTokens`, `cachedInputTokens`) usage metrics.
 */
export async function readGoogleStream(body: ReadableStream<Uint8Array>, sink: ModelStreamSink): Promise<ModelReply> {
  const { onText, onReasoning, onToolDelta } = streamCallbacks(sink);
  const decoder = new TextDecoder();
  let buffer = '';
  const textParts: string[] = [];
  const thoughtParts: string[] = [];
  const toolCalls: Array<{ id: string; name: string; input: unknown }> = [];
  const usage: ModelUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
  };
  let stopReason = 'end_turn';
  let reasoningStartedAt: number | undefined;
  let reasoningClosed = false;
  const reasoningId = 'r_google_0';

  const closeReasoning = () => {
    if (reasoningStartedAt !== undefined && !reasoningClosed) {
      reasoningClosed = true;
      onReasoning({ id: reasoningId, done: true, durationMs: Math.max(0, Date.now() - reasoningStartedAt) });
    }
  };

  const take = (payload: Record<string, unknown>) => {
    if (payload.error && typeof payload.error === 'object') {
      const err = payload.error as { status?: unknown; message?: unknown };
      throw new ModelUnavailable(
        `The model answered with an error: ${String(err.status ?? 'unknown')}.`,
        typeof err.message === 'string' ? err.message : undefined,
      );
    }
    const meta = payload.usageMetadata as Record<string, unknown> | undefined;
    if (meta) {
      if (typeof meta.promptTokenCount === 'number') {
        usage.input = meta.promptTokenCount;
        usage.inputTokens = meta.promptTokenCount;
      }
      if (typeof meta.candidatesTokenCount === 'number') {
        usage.output = meta.candidatesTokenCount;
        usage.outputTokens = meta.candidatesTokenCount;
      }
      if (typeof meta.cachedContentTokenCount === 'number') {
        usage.cacheRead = meta.cachedContentTokenCount;
        usage.cachedInputTokens = meta.cachedContentTokenCount;
      }
    }
    const candidates = payload.candidates as Array<Record<string, unknown>> | undefined;
    const candidate = candidates?.[0];
    if (!candidate) return;
    const content = candidate.content as { parts?: Array<Record<string, unknown>> } | undefined;
    for (const part of content?.parts ?? []) {
      if (part.thought === true && typeof part.text === 'string' && part.text) {
        if (reasoningStartedAt === undefined) reasoningStartedAt = Date.now();
        thoughtParts.push(part.text);
        onReasoning({ id: reasoningId, delta: part.text });
      } else if (typeof part.text === 'string' && part.text) {
        closeReasoning();
        textParts.push(part.text);
        onText(part.text);
      } else if (part.functionCall && typeof part.functionCall === 'object') {
        closeReasoning();
        const call = part.functionCall as { id?: string; name?: string; args?: unknown };
        if (call.name) {
          const id = typeof call.id === 'string' && call.id ? call.id : `call_google_${toolCalls.length}`;
          const input = call.args ?? {};
          toolCalls.push({ id, name: call.name, input });
          onToolDelta({ id, name: call.name, inputJson: JSON.stringify(input) });
        }
      }
    }
    const finish = candidate.finishReason;
    if (finish === 'MAX_TOKENS') stopReason = 'max_tokens';
    else if (finish === 'SAFETY' || finish === 'RECITATION' || finish === 'PROHIBITED_CONTENT') stopReason = 'refusal';
  };

  const parseLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    take(parsed);
  };

  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        parseLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
      if (done) {
        if (buffer.trim()) parseLine(buffer);
        break;
      }
    }
  } catch (error) {
    if (error && typeof error === 'object' && usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0) {
      Object.assign(error, { usage: { ...usage } });
    }
    throw error;
  }
  closeReasoning();

  const content: ModelBlock[] = [];
  if (thoughtParts.length) content.push({ type: 'thinking', thinking: thoughtParts.join('') });
  if (textParts.length) content.push({ type: 'text', text: textParts.join('') });
  for (const call of toolCalls) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input });
  if (toolCalls.length) stopReason = 'tool_use';
  return { content, stopReason, usage };
}

/**
 * Create a Gemini explicit context-cache resource (`cachedContents/...`) for a stable
 * system prompt and tool declarations, returning the resource name to pass via
 * `request.cachedContent` or `googleModel(..., { cachedContent })`.
 */
export async function createGoogleCachedContent(
  key: string,
  spec: {
    readonly model: string;
    readonly system: string;
    readonly tools?: ModelRequest['tools'];
    readonly ttlSeconds?: number;
    readonly displayName?: string;
    readonly endpoint?: string;
    readonly allowPrivate?: boolean;
  },
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<{ readonly name: string; readonly expireTime?: string; readonly cachedTokenCount?: number }> {
  const target = validateGoogleEndpoint(spec.endpoint ?? GOOGLE_CACHE_API, spec.allowPrivate ?? false);
  const modelName = spec.model.startsWith('models/') ? spec.model : `models/${spec.model}`;
  const payload: Record<string, unknown> = {
    model: modelName,
    systemInstruction: { parts: [{ text: spec.system }] },
    ttl: `${Math.max(60, Math.floor(spec.ttlSeconds ?? 300))}s`,
    ...(spec.displayName ? { displayName: spec.displayName } : {}),
    ...(spec.tools?.length
      ? {
          tools: [
            {
              functionDeclarations: spec.tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                parameters: tool.input_schema,
              })),
            },
          ],
        }
      : {}),
  };
  const response = await fetchImpl(target.toString(), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw await modelRefused(response, 'GEMINI_API_KEY');
  const data = (await response.json()) as {
    name?: string;
    expireTime?: string;
    usageMetadata?: { totalTokenCount?: number };
  };
  if (!data?.name) throw new ModelUnavailable('Google Gemini cache creation returned no resource name.');
  return {
    name: data.name,
    ...(data.expireTime ? { expireTime: data.expireTime } : {}),
    ...(typeof data.usageMetadata?.totalTokenCount === 'number' ? { cachedTokenCount: data.usageMetadata.totalTokenCount } : {}),
  };
}

/**
 * Create a fetch-only Google Gemini (`provider: 'google'`) adapter speaking Mistri's
 * `AssistantModel` interface with SSRF-safe endpoint validation and prompt caching.
 */
export function googleModel(
  key: string,
  fetchImpl: typeof fetch = fetch,
  deadlineMs = GOOGLE_DEADLINE_MS,
  options: GoogleModelOptions = {},
): AssistantModel {
  const baseUrl = (options.baseUrl ?? GOOGLE_GEMINI_API_BASE).replace(/\/+$/, '');
  validateGoogleEndpoint(baseUrl, options.allowPrivate ?? false);
  const keyEnv = options.keyEnv ?? 'GEMINI_API_KEY';

  return {
    async stream(request, sink, signal) {
      const deadline = AbortSignal.timeout(deadlineMs);
      try {
        const endpoint = `${baseUrl}/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`;
        validateGoogleEndpoint(endpoint, options.allowPrivate ?? false);
        const body = googleBody(request, {
          cachedContent: options.cachedContent,
          promptCacheKey: options.promptCacheKey,
        });
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': key,
            ...(options.headers ?? {}),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.any([signal, deadline]),
        });
        if (!response.ok || !response.body) throw await modelRefused(response, keyEnv);
        return await readGoogleStream(response.body, sink);
      } catch (error) {
        if (deadline.aborted && !signal.aborted) {
          const timeout = new ModelUnavailable('The model took too long to answer. Ask again.');
          const partial = (error as { usage?: ModelUsage } | null)?.usage;
          if (partial) Object.assign(timeout, { usage: { ...partial } });
          throw timeout;
        }
        throw error;
      }
    },
  };
}
