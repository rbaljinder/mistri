/**
 * The test double: a model whose turns are written as data. Each turn names
 * the person's words it answers (a pattern) and its steps — text to say, and
 * tool calls to make — so a node, component or browser test drives the whole
 * loop, tools and proposals included, offline and the same every run.
 *
 * `$record` in a tool input is the open record's key, read from the context
 * line the turn puts in the person's message, so one script serves any record.
 */
import type { AssistantModel, ModelBlock, ModelMessage, ModelRequest } from './assistantModel.js';
import { streamCallbacks } from './assistantModelRefusal.js';
import { ACTED_MARK } from './assistantTurn.js';

interface ScriptStep {
  thinking?: string;
  redactedThinking?: boolean;
  text?: string;
  tools?: Array<{ name: string; input: unknown; streamInput?: boolean }>;
}
interface ScriptedAttachment {
  readonly kind: 'image' | 'document';
  readonly name: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly dataBase64: string;
}
export interface AssistantScript {
  turns: Array<{ when: string; whenSystem?: string; whenAttachment?: string; steps: ScriptStep[] }>;
  /** Said when no turn's pattern matches. */
  otherwise?: string;
}

const attachmentsOf = (message: ModelMessage | undefined): ScriptedAttachment[] => {
  if (!message || message.role !== 'user' || typeof message.content === 'string') return [];
  const out: ScriptedAttachment[] = [];
  for (const block of message.content) {
    if ((block.type !== 'image' && block.type !== 'document') || !block.source || typeof block.source !== 'object') continue;
    const src = block.source as { media_type?: unknown; data?: unknown };
    if (typeof src.media_type !== 'string' || typeof src.data !== 'string') continue;
    out.push({
      kind: block.type,
      name: typeof block.name === 'string' && block.name ? block.name : block.type === 'document' ? 'document.pdf' : 'image',
      mediaType: src.media_type,
      sizeBytes: typeof block.sizeBytes === 'number' ? block.sizeBytes : Math.floor((src.data.length * 3) / 4),
      dataBase64: src.data,
    });
  }
  return out;
};

const personText = (message: ModelMessage): string | undefined => {
  if (message.role !== 'user') return undefined;
  if (typeof message.content === 'string') return message.content;
  if (message.content.some((block) => block.type === 'tool_result')) return undefined;
  /* What the person did from a card (assistantTurn.ts `actedText`) shares their message; it is not their words. */
  const words = message.content.filter((block) => block.type === 'text' && !String(block.text).startsWith(ACTED_MARK));
  if (words.length) return words.map((block) => String(block.text)).join('\n');
  return attachmentsOf(message).length ? '' : undefined;
};

const filled = (value: unknown, record: string | undefined): unknown => {
  if (typeof value === 'string') {
    if (value === '$record' && record !== undefined) return /^\d+$/.test(record) ? Number(record) : record;
    return record === undefined ? value : value.replaceAll('$record', record);
  }
  if (Array.isArray(value)) return value.map((each) => filled(each, record));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, filled(v, record)]));
  return value;
};

const messageTokens = (messages: readonly ModelMessage[]) =>
  Math.ceil(
    JSON.stringify(messages, (key, val) => (key === 'data' && typeof val === 'string' && val.length > 256 ? `[base64:${val.length}]` : val))
      .length / 4,
  );
const tokens = (value: unknown) => Math.ceil(JSON.stringify(value).length / 4);

export function scriptedModel(
  script: AssistantScript,
  options?: { onRequest?: (request: ModelRequest, attachments: readonly ScriptedAttachment[]) => void },
): AssistantModel {
  return {
    async stream(request, sink, signal) {
      const { onText, onReasoning, onToolDelta } = streamCallbacks(sink);
      const messages = request.messages;
      let at = messages.length - 1;
      while (at >= 0 && personText(messages[at]) === undefined) at--;
      const said = at >= 0 ? personText(messages[at])! : '';
      const attachments = at >= 0 ? attachmentsOf(messages[at]) : [];
      options?.onRequest?.(request, attachments);
      const attachmentText = attachments.map((a) => `${a.name} (${a.mediaType})`).join(', ');
      const step = messages.slice(at + 1).filter((message) => message.role === 'assistant').length;
      const turn = script.turns.find(
        (each) =>
          new RegExp(each.when, 'i').test(said) &&
          (!each.whenSystem || new RegExp(each.whenSystem, 'i').test(request.system)) &&
          (!each.whenAttachment || new RegExp(each.whenAttachment, 'i').test(attachmentText)),
      );
      const record = /Open record: [^/\s]+\/(\S+)/.exec(said)?.[1];
      const planned: ScriptStep = turn
        ? (turn.steps[step] ?? { text: '' })
        : { text: step ? '' : (script.otherwise ?? 'I have no answer scripted for that.') };
      const content: ModelBlock[] = [];
      if (planned.redactedThinking) {
        const id = `r_script_${messages.length}`;
        onReasoning({ id, redacted: true, done: true, durationMs: 20 });
        content.push({ type: 'redacted_thinking', data: 'redacted' });
      } else if (planned.thinking) {
        const id = `r_script_${messages.length}`;
        const startedAt = Date.now();
        for (const piece of planned.thinking.match(/\S+\s*/g) ?? []) {
          if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          onReasoning({ id, delta: piece });
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        const durationMs = Math.max(10, Date.now() - startedAt);
        onReasoning({ id, done: true, durationMs });
        content.push({ type: 'thinking', thinking: planned.thinking });
      }
      if (planned.text) {
        const spoken = planned.text.replaceAll('$attachments', attachmentText || 'none');
        // Said in pieces, so the stream is exercised as a real one is.
        for (const piece of spoken.match(/\S+\s*/g) ?? []) {
          if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          onText(piece);
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        content.push({ type: 'text', text: spoken });
      }
      for (const [i, tool] of (planned.tools ?? []).entries()) {
        const id = `toolu_script_${messages.length}_${i}`;
        const input = filled(tool.input, record);
        const shouldStream =
          tool.streamInput === true ||
          (tool.name === 'show' && Boolean(input && typeof input === 'object' && (input as { kind?: unknown }).kind === 'custom'));
        if (shouldStream) {
          const json = JSON.stringify(input ?? {});
          const chunkSize = Math.max(12, Math.ceil(json.length / 4));
          for (let pos = chunkSize; pos < json.length; pos += chunkSize) {
            if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
            onToolDelta({ id, name: tool.name, inputJson: json.slice(0, pos) });
            await new Promise((resolve) => setTimeout(resolve, 2));
          }
          onToolDelta({ id, name: tool.name, inputJson: json });
        }
        content.push({ type: 'tool_use', id, name: tool.name, input });
      }
      return {
        content,
        stopReason: planned.tools?.length ? 'tool_use' : 'end_turn',
        usage: {
          input: tokens(request.system) + tokens(request.tools) + messageTokens(messages),
          output: tokens(content),
          cacheRead: 0,
          cacheWrite: 0,
        },
      };
    },
  };
}
