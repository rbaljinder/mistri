/**
 * Shared types, refusal error, sizing caps and compact result formatters for
 * the assistant's tool handlers (`assistantTools.ts`, `assistantToolShow.ts`,
 * `assistantToolKnowledge.ts`).
 *
 * Leaf module: never imports sibling tool implementations.
 */
import type { AppAssistant } from '../../shared/appAssistant.js';
import type { AppPayloadApp } from '../../shared/appPayload.js';
import type { DatabaseSchema, TableMeta } from '@mistriwork/engine/shared/schema.js';
import type { Loop } from '@mistriwork/engine/server/http/firstPaint.js';
import type { CommandProposalRow, ProposalEvidence } from '../../adapters/commands/commandJournalTypes.js';
import type { ProposalDraft } from '../commands/proposals.js';
import type { AssistantCatalog, CatalogVerb } from './assistantCatalog.js';
import type { AssistantOwner, AssistantStore } from '../../adapters/assistant/assistantStore.js';
import type { KnowledgeDocStore, KnowledgeScope } from './knowledgeStore.js';

/** A verifiable citation returned by `search_knowledge`, backed by a viewer-readable record or uploaded knowledge doc. */
export interface Citation {
  ref: number;
  source: string;
  sourceLabel: string;
  resource: string;
  title: string;
  snippet: string;
  address?: string;
  key?: Record<string, unknown>;
  documentId?: string;
  filename?: string;
}

/** A block as the panel draws it: a dashboard section, KPI strip, timeline, gallery, calendar, callout, tabs, record card, or author block. */
export type AssistantBlock =
  | { kind: 'section'; section: Record<string, unknown> }
  | { kind: 'metrics'; title?: string; sections: Array<Record<string, unknown>> }
  | {
      kind: 'timeline';
      title?: string;
      table: string;
      items: Array<{ label: string; when: string; detail?: string; badge?: string; address?: string }>;
    }
  | {
      kind: 'gallery';
      title?: string;
      table: string;
      items: Array<{ label: string; image: string; detail?: string; badge?: string; address?: string }>;
    }
  | {
      kind: 'calendar';
      title?: string;
      table: string;
      dateField: string;
      items: Array<{ label: string; date: string; detail?: string; badge?: string; address?: string }>;
    }
  | { kind: 'callout'; tone: 'info' | 'good' | 'warning' | 'critical'; title?: string; body: string }
  | { kind: 'tabs'; title?: string; tabs: Array<{ id: string; label: string; block: AssistantBlock }> }
  | { kind: 'record'; table: string; key: Record<string, unknown>; title: string; values: Record<string, unknown>; address?: string }
  | { kind: 'custom'; name: string; title?: string; props: Record<string, unknown>; componentId?: string };

export interface Proposal {
  /** The tool call it answers; its outcome is reported under this id. */
  id: string;
  kind: CatalogVerb['kind'] | 'external';
  resource: string;
  action: string;
  label: string;
  key?: Record<string, unknown>;
  /** The record's label, for the card's line. */
  record?: string;
  address?: string;
  values: Record<string, unknown>;
  why?: string;
  /** A command's stored proposal (commands/proposals.ts): decided by approve or dismiss, as the review queue does, and
   * the turn did not wait for it. */
  review?: string;
}

/** One row an Ask read: the evidence shape a proposal keeps, with the address the reader opens it at. */
export interface AskEvidence extends ProposalEvidence {
  address?: string;
}

export type DisplayItem =
  | { type: 'step'; id: string; tool: string; label: string; failed?: true }
  | { type: 'block'; id: string; block: AssistantBlock }
  | { type: 'proposal'; id: string; proposal: Proposal }
  /* Ask shows what it read: the line it ran, as the query bar would take it, and the rows it read there, each a record
     the person may open. Only what this person's own read returned, so it says nothing they could not see. */
  | { type: 'query'; id: string; q: string; resource?: string; total: number; evidence: AskEvidence[] }
  /** Verifiable numbered citations returned by `search_knowledge` under this person's own grants and row policy. */
  | { type: 'citations'; id: string; query: string; items: Citation[] }
  /** A quiet trace chip emitted whenever the assistant remembers, updates, or forgets a durable memory. */
  | {
      type: 'memory';
      id: string;
      action: 'remembered' | 'updated' | 'forgot';
      memoryId: string;
      scope: 'person' | 'app';
      content?: string;
    }
  /** A bounded subagent delegation trace (`parent → child`) streamed live and persisted for replay. */
  | {
      type: 'delegation';
      id: string;
      fromAgent?: string;
      fromAgentName?: string;
      agent: string;
      agentName: string;
      task: string;
      status: 'running' | 'done' | 'error';
      reasoning?: string;
      summary?: string;
      blocks?: AssistantBlock[];
      durationMs?: number;
    };

export interface ToolAnswer {
  /** What the model is told, as JSON text. */
  result: string;
  isError?: true;
  display: DisplayItem[];
  proposal?: Proposal;
}

export interface ToolSession {
  loop: Loop;
  app: string;
  payload: AppPayloadApp;
  assistant: AppAssistant;
  catalog: AssistantCatalog;
  signal: AbortSignal;
  /** Durable store + verified owner for `remember` / `forget` tools when `assistant.memory` is enabled. */
  store?: AssistantStore;
  owner?: AssistantOwner;
  agentId?: string;
  canWriteSharedMemory?: boolean;
  /** Optional uploaded knowledge document store searched by `search_knowledge` for the active `(appId, tenantId)` scope. */
  knowledgeStore?: KnowledgeDocStore;
  /** Optional explicit `(appId, tenantId)` scope for uploaded knowledge docs; must match `owner` when `owner` is present. */
  knowledgeScope?: KnowledgeScope;
  /** Keeps a command's proposal for review as this person, under the grant and row policy their own run would meet
   * (http/assistantProposal.ts; a tenant App's host, tenant/tenantHttp.ts `propose`). */
  propose?: (draft: ProposalDraft) => Promise<CommandProposalRow>;
  /** Ask: the turn reads and shows what it read; the only change it may make is a command kept for review. */
  ask?: true;
}

export interface ToolContext {
  ask(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
  run(
    q: string,
    limit: number,
    count?: 'none' | 'exact',
  ): Promise<{ rows: Array<Record<string, unknown>>; columns: string[]; total?: number; table?: string }>;
  measure(text: string, limit: number): Promise<{ rows: Array<Record<string, unknown>>; columns: string[]; total?: number }>;
  record(
    table: TableMeta,
    id: unknown,
    condition?: string,
    whole?: boolean,
  ): Promise<{ row: Record<string, unknown>; key: Record<string, unknown>; title: string; address?: string } | undefined>;
  naming(table: TableMeta): Promise<string | undefined>;
  tableOf(resource: string): Promise<TableMeta>;
  addressOf(table: string, key: Record<string, unknown>): Promise<string | undefined>;
  verbOf(name: string): CatalogVerb;
  servedAction(resource: string, id: string): Record<string, unknown> | undefined;
  catalogSchema(): Promise<DatabaseSchema>;
  read(table: string, key: Record<string, unknown>, label: unknown): void;
  evidenceRead(): ProposalEvidence[];
  derivedOf(table: TableMeta): string[];
  formatsOf(table: string, columns: readonly string[]): Record<string, string> | undefined;
}

/** A refusal the model is told and may act on: a wrong name, a field that is not there. */
export class ToolRefusal extends Error {}

export const MAX_ROWS = 50;
export const SHOWN_TO_MODEL = 20;
const TEXT_TO_MODEL = 160;
/* What one tool result may be, as JSON: about 1,700 tokens. Every later step of the turn reads every earlier result
   again, so a wide table's twenty rows told back whole were paid for five times over; a field report's "Which tickets
   are mine?" spent its 60,000 tokens in five steps. Past this a result is cut to fit, and says so. */
const RESULT_CHARS = 6_000;
/* A table block's rows the model is told: enough to name and link a few. The person sees the block itself. */
export const TABLE_ROWS_TO_MODEL = 5;
export const RECORDS_TO_MODEL = 20;
/* What a stored proposal may carry as evidence (adapters/commands/commandProposals.ts keeps 64): the last records the
   turn read, nearest the proposal. */
export const EVIDENCE_KEPT = 32;
export const CHOICES_TO_MODEL = 20;

export const plain = (text: unknown, most: number) =>
  String(text ?? '')
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, most);

export const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1);

export const clipped = (value: unknown): unknown =>
  typeof value === 'string' && value.length > TEXT_TO_MODEL ? `${value.slice(0, TEXT_TO_MODEL)}…` : value;

/**
 * A result as the model is told it, at most RESULT_CHARS of JSON: a list in it (rows, records, fields) is halved
 * until the whole fits, an object of values loses its last keys, and `cut` says how many went, so the model asks for
 * fewer columns or rows rather than taking a part for the whole.
 */
export function fitted(result: unknown, most = RESULT_CHARS): string {
  let text = JSON.stringify(result);
  if (text.length <= most || !result || typeof result !== 'object' || Array.isArray(result)) return text;
  const out = { ...(result as Record<string, unknown>) };
  let cut = 0;
  for (const [key, value] of Object.entries(out)) {
    if (text.length <= most) break;
    if (Array.isArray(value)) {
      let kept = value;
      while (kept.length > 1 && text.length > most) {
        kept = kept.slice(0, Math.ceil(kept.length / 2));
        out[key] = kept;
        text = JSON.stringify({ ...out, cut: cut + value.length - kept.length });
      }
      cut += value.length - kept.length;
    } else if (value && typeof value === 'object') {
      const entries = Object.entries(value);
      let kept = entries;
      while (kept.length > 1 && text.length > most) {
        kept = kept.slice(0, Math.ceil(kept.length / 2));
        out[key] = Object.fromEntries(kept);
        text = JSON.stringify({ ...out, cut: cut + entries.length - kept.length });
      }
      cut += entries.length - kept.length;
    }
  }
  if (cut) out.cut = `${cut} left out to keep this short: ask for fewer columns or rows`;
  text = JSON.stringify(out);
  // A single value too long to keep (it was clipped already) is said as the part that fits.
  return text.length <= most ? text : JSON.stringify({ partial: text.slice(0, most) });
}
