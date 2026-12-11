/**
 * A second provider behind the same AssistantModel interface
 * (assistantModel.ts): OpenAI's Chat Completions API over plain `fetch`,
 * streaming, no SDK — the same shape Anthropic's provider has, so the
 * turn (assistantTurn.ts) never knows which provider answered. The
 * mapping is the narrow one the turn needs: the request's system prompt
 * becomes the system message, its tools become function tools, an
 * assistant block of type `tool_use` becomes a `tool_call`, and a
 * `tool_result` block becomes a `tool` message; the reply maps back the
 * same way, with `finish_reason` `tool_calls` becoming the turn's
 * `tool_use` stop reason, `stop` becoming `end_turn`, `length`
 * becoming `max_tokens` and `content_filter` becoming `refusal`.
 * Cache breakpoints have no OpenAI equivalent and are dropped, not
 * emulated. The key comes from the server's environment
 * (`OPENAI_API_KEY`), never from an App and never to a browser, and the
 * model name is the App's own (`assistant.model`), as Anthropic's is.
 */
import type { AssistantModel, ModelBlock, ModelMessage, ModelUsage } from './assistantModel.js';
import { ModelUnavailable, modelRefused, streamCallbacks, type ModelStreamSink } from './assistantModelRefusal.js';

/** The reply, as AssistantModel's stream returns it. */
type ModelReply = Awaited<ReturnType<AssistantModel['stream']>>;

const API = 'https://api.openai.com/v1/chat/completions';
const MODEL_DEADLINE_MS = 300_000;
const COMPLETION_TOKEN_MODEL = /^(o[1-9]|gpt-5)/i;

function openaiUserParts(blocks: readonly ModelBlock[]): Array<Record<string, unknown>> | undefined {
  let hasMedia = false;
  const parts: Array<Record<string, unknown>> = [];
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      parts.push({ type: 'text', text: block.text });
    } else if (block.type === 'image' && block.source && typeof block.source === 'object') {
      const src = block.source as { media_type?: unknown; data?: unknown };
      if (typeof src.media_type === 'string' && typeof src.data === 'string') {
        hasMedia = true;
        parts.push({ type: 'image_url', image_url: { url: `data:${src.media_type};base64,${src.data}` } });
      }
    } else if (block.type === 'document' && block.source && typeof block.source === 'object') {
      const src = block.source as { media_type?: unknown; data?: unknown };
      if (typeof src.media_type === 'string' && typeof src.data === 'string') {
        hasMedia = true;
        const filename = typeof block.name === 'string' && block.name.trim() ? block.name.trim() : 'document.pdf';
        parts.push({ type: 'file', file: { filename, file_data: `data:${src.media_type};base64,${src.data}` } });
      }
    }
  }
  return hasMedia ? parts : undefined;
}

/** One OpenAI chat message, as the request's blocks become it. */
function messageOf(message: ModelMessage): Record<string, unknown> {
  if (typeof message.content === 'string') return { role: message.role, content: message.content };
  if (message.role === 'user') {
    const parts = openaiUserParts(message.content);
    if (parts) return { role: 'user', content: parts };
  }
  const texts: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];
  const toolResults: Array<Record<string, unknown>> = [];
  for (const block of message.content) {
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    else if (block.type === 'tool_use')
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      });
    else if (block.type === 'tool_result')
      toolResults.push({
        role: 'tool',
        tool_call_id: block.tool_use_id,
        content: typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''),
      });
  }
  if (message.role === 'user' && toolResults.length && !texts.length && !toolCalls.length) return toolResults[0]!;
  const base: Record<string, unknown> = { role: message.role, content: texts.join('') || null };
  if (toolCalls.length) base.tool_calls = toolCalls;
  return base;
}

/** The request body: system, tools and messages in OpenAI's shape. */
export function openaiBody(
  request: Parameters<AssistantModel['stream']>[0],
  options?: { readonly promptCacheKey?: string },
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [{ role: 'system', content: request.system }];
  for (const message of request.messages) {
    if (message.role === 'user' && typeof message.content !== 'string') {
      const blocks = message.content as ModelBlock[];
      const results = blocks.filter((block) => block.type === 'tool_result');
      if (results.length) {
        const nonResults = blocks.filter((block) => block.type !== 'tool_result');
        const mediaParts = openaiUserParts(nonResults);
        if (mediaParts) {
          messages.push({ role: 'user', content: mediaParts });
        } else {
          const texts = nonResults.filter((block) => block.type === 'text' && typeof block.text === 'string');
          if (texts.length) messages.push({ role: 'user', content: texts.map((block) => block.text).join('') });
        }
        for (const block of results)
          messages.push({
            role: 'tool',
            tool_call_id: block.tool_use_id,
            content: typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''),
          });
        continue;
      }
    }
    messages.push(messageOf(message));
  }
  const useMaxCompletionTokens = Boolean(request.effort) || COMPLETION_TOKEN_MODEL.test(request.model);
  const promptCacheKey = request.promptCacheKey?.trim() || options?.promptCacheKey?.trim();
  return {
    model: request.model,
    ...(useMaxCompletionTokens ? { max_completion_tokens: request.maxTokens } : { max_tokens: request.maxTokens }),
    stream: true,
    stream_options: { include_usage: true },
    messages,
    ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
    ...(request.effort ? { reasoning_effort: request.effort } : {}),
    ...(request.tools.length
      ? {
          tools: request.tools.map((tool) => ({
            type: 'function',
            function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
          })),
          ...(request.answerOnly ? { tool_choice: 'none' } : {}),
        }
      : {}),
  };
}

function applyOpenAIUsage(target: ModelUsage, raw: Record<string, unknown>): void {
  const input =
    typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : typeof raw.input_tokens === 'number' ? raw.input_tokens : target.input;
  const output =
    typeof raw.completion_tokens === 'number'
      ? raw.completion_tokens
      : typeof raw.output_tokens === 'number'
        ? raw.output_tokens
        : target.output;
  const promptDetails = raw.prompt_tokens_details as Record<string, unknown> | undefined;
  const inputDetails = raw.input_tokens_details as Record<string, unknown> | undefined;
  const cached =
    typeof promptDetails?.cached_tokens === 'number'
      ? promptDetails.cached_tokens
      : typeof inputDetails?.cached_tokens === 'number'
        ? inputDetails.cached_tokens
        : typeof raw.cached_input_tokens === 'number'
          ? raw.cached_input_tokens
          : typeof raw.prompt_cache_hit_tokens === 'number'
            ? raw.prompt_cache_hit_tokens
            : target.cacheRead;
  target.input = input;
  target.output = output;
  target.cacheRead = cached;
  target.inputTokens = input;
  target.outputTokens = output;
  target.cachedInputTokens = cached;
}

/** Read one Chat Completions event stream into the reply, handing text and reasoning deltas on as they arrive. */
export async function readOpenAIStream(body: ReadableStream<Uint8Array>, sink: ModelStreamSink): Promise<ModelReply> {
  const { onText, onReasoning, onToolDelta } = streamCallbacks(sink);
  const text: string[] = [];
  const reasoning: string[] = [];
  let reasoningStartedAt: number | undefined;
  let reasoningClosed = false;
  let reasoningDurationMs: number | undefined;
  const closeReasoning = () => {
    if (!reasoning.length || reasoningClosed) return;
    reasoningClosed = true;
    reasoningDurationMs = reasoningStartedAt !== undefined ? Math.max(0, Date.now() - reasoningStartedAt) : undefined;
    onReasoning({
      id: 'r_0',
      done: true,
      ...(reasoningDurationMs !== undefined ? { durationMs: reasoningDurationMs } : {}),
    });
  };
  const calls = new Map<number, { id: string; name: string; args: string }>();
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
  let ended = false;
  const decoder = new TextDecoder();
  let buffer = '';
  const take = (event: Record<string, unknown>) => {
    const u = event.usage as Record<string, unknown> | undefined;
    if (u && typeof u === 'object') {
      applyOpenAIUsage(usage, u);
    }
    const choice = (event.choices as Array<Record<string, unknown>> | undefined)?.[0];
    if (!choice) return;
    const delta = (choice.delta ?? {}) as Record<string, unknown>;
    const thought =
      typeof delta.reasoning_content === 'string' && delta.reasoning_content
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string' && delta.reasoning
          ? delta.reasoning
          : undefined;
    if (thought) {
      if (reasoningStartedAt === undefined) reasoningStartedAt = Date.now();
      reasoning.push(thought);
      onReasoning({ id: 'r_0', delta: thought });
    }
    if (typeof delta.content === 'string' && delta.content) {
      closeReasoning();
      text.push(delta.content);
      onText(delta.content);
    }
    for (const call of (delta.tool_calls ?? []) as Array<Record<string, unknown>>) {
      closeReasoning();
      const index = call.index as number;
      const at = calls.get(index) ?? { id: '', name: '', args: '' };
      if (typeof call.id === 'string') at.id = call.id;
      const fn = (call.function ?? {}) as Record<string, string>;
      if (typeof fn.name === 'string') at.name = fn.name;
      if (typeof fn.arguments === 'string') {
        at.args += fn.arguments;
        if (at.name) onToolDelta({ id: at.id || `call_${index}`, name: at.name, inputJson: at.args });
      }
      calls.set(index, at);
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason !== 'null') {
      closeReasoning();
      ended = true;
      stopReason =
        choice.finish_reason === 'tool_calls'
          ? 'tool_use'
          : choice.finish_reason === 'length'
            ? 'max_tokens'
            : choice.finish_reason === 'content_filter'
              ? 'refusal'
              : 'end_turn';
    }
  };
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') {
            if (data === '[DONE]') {
              closeReasoning();
              ended = true;
            }
            continue;
          }
          take(JSON.parse(data) as Record<string, unknown>);
        }
      }
    }
    if (!ended) throw new ModelUnavailable('The answer was cut off before it ended. Ask again.');
  } catch (error) {
    if (error && typeof error === 'object' && usage.input + usage.output > 0) Object.assign(error, { usage: { ...usage } });
    throw error;
  }
  const content: ModelBlock[] = [];
  if (reasoning.length) content.push({ type: 'thinking', thinking: reasoning.join('') });
  if (text.length) content.push({ type: 'text', text: text.join('') });
  for (const call of [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call)) {
    let input: unknown = {};
    try {
      input = call.args ? (JSON.parse(call.args) as unknown) : {};
    } catch {
      input = {};
    }
    content.push({ type: 'tool_use', id: call.id, name: call.name, input });
  }
  return { content, stopReason, usage };
}

export function openaiModel(
  key: string,
  fetchImpl: typeof fetch = fetch,
  deadlineMs = MODEL_DEADLINE_MS,
  options: { baseUrl?: string; headers?: Readonly<Record<string, string>>; keyEnv?: string; promptCacheKey?: string } = {},
): AssistantModel {
  const endpoint = options.baseUrl ? `${options.baseUrl.replace(/\/+$/, '')}/chat/completions` : API;
  const keyEnv = options.keyEnv ?? 'OPENAI_API_KEY';
  return {
    async stream(request, sink, signal) {
      const deadline = AbortSignal.timeout(deadlineMs);
      try {
        return await call(request, sink, AbortSignal.any([signal, deadline]));
      } catch (error) {
        if (deadline.aborted && !signal.aborted) throw new ModelUnavailable('The model took too long to answer. Ask again.');
        throw error;
      }
    },
  };
  async function call(request: Parameters<AssistantModel['stream']>[0], sink: ModelStreamSink, signal: AbortSignal): Promise<ModelReply> {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(options.headers ?? {}),
      },
      body: JSON.stringify(openaiBody(request, { promptCacheKey: options.promptCacheKey })),
      signal,
    });
    if (!response.ok || !response.body) throw await modelRefused(response, keyEnv);
    return readOpenAIStream(response.body, sink);
  }
}
