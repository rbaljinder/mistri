/**
 * The assistant's `search_knowledge`, `remember` and `forget` tool handlers.
 *
 * Extracted from `assistantTools.ts` as a leaf module: runs viewer-scoped
 * knowledge lookups with verifiable numbered citations and manages durable
 * person/app memory entries through `ToolSession.store`.
 */
import { primaryKey } from '@mistriwork/engine/shared/schema.js';
import {
  MAX_ROWS,
  ToolRefusal,
  fitted,
  plain,
  words,
  type Citation,
  type DisplayItem,
  type ToolAnswer,
  type ToolContext,
  type ToolSession,
} from './assistantToolTypes.js';

const KNOWLEDGE_MAX_LIMIT = 12;
const KNOWLEDGE_EXCERPT_CHARS = 180;

const humaneSource = (id: string) => id.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

function searchTerms(queryText: string): string[] {
  const tokens = words(queryText);
  if (tokens.length) return [...new Set(tokens)];
  const fallback = queryText
    .toLowerCase()
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set(fallback)];
}

/** Build a word-bounded ~180-char excerpt centered around the first matching phrase or term. */
function excerptAround(texts: readonly string[], queryText: string, terms: readonly string[]): string {
  const flatList = texts.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!flatList.length) return '';
  const needlePhrase = queryText.replace(/\s+/g, ' ').trim().toLowerCase();
  let chosen = flatList[0]!;
  let hitAt = -1;
  let hitLen = 0;
  for (const text of flatList) {
    const lower = text.toLowerCase();
    const phraseAt = needlePhrase ? lower.indexOf(needlePhrase) : -1;
    if (phraseAt >= 0) {
      chosen = text;
      hitAt = phraseAt;
      hitLen = needlePhrase.length;
      break;
    }
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx >= 0) {
        chosen = text;
        hitAt = idx;
        hitLen = term.length;
        break;
      }
    }
    if (hitAt >= 0) break;
  }
  if (chosen.length <= KNOWLEDGE_EXCERPT_CHARS) return chosen;
  if (hitAt < 0) {
    const cut = chosen.lastIndexOf(' ', KNOWLEDGE_EXCERPT_CHARS);
    return `${chosen.slice(0, cut > 40 ? cut : KNOWLEDGE_EXCERPT_CHARS).trim()}…`;
  }
  let start = Math.max(0, hitAt - 48);
  if (start > 0) {
    const space = chosen.indexOf(' ', start - 1);
    start = space >= 0 && space < hitAt ? space + 1 : hitAt;
  }
  let end = Math.min(chosen.length, start + KNOWLEDGE_EXCERPT_CHARS);
  if (end < chosen.length) {
    const space = chosen.lastIndexOf(' ', end);
    if (space > hitAt + hitLen) end = space;
  }
  return `${start > 0 ? '…' : ''}${chosen.slice(start, end).trim()}${end < chosen.length ? '…' : ''}`;
}

export const UPLOADED_KNOWLEDGE_SOURCE = 'knowledge_docs';
const UPLOADED_KNOWLEDGE_LABEL = 'Knowledge base';

function resolveKnowledgeScope(session: ToolSession): { readonly appId: string; readonly tenantId: string } {
  const ownerScope = session.owner ? { appId: session.owner.app, tenantId: session.owner.tenant } : { appId: session.app, tenantId: '' };
  if (!session.knowledgeScope) return ownerScope;
  if (session.owner && (session.knowledgeScope.appId !== session.owner.app || session.knowledgeScope.tenantId !== session.owner.tenant)) {
    throw new ToolRefusal('Knowledge scope does not match the active session.');
  }
  return session.knowledgeScope;
}

export async function searchKnowledge(
  context: ToolContext,
  session: ToolSession,
  input: Record<string, unknown>,
  id: string,
): Promise<ToolAnswer> {
  const declared = session.assistant.knowledge ?? {};
  const declaredKeys = Object.keys(declared);
  const hasUploadedStore = Boolean(session.knowledgeStore);
  if (!declaredKeys.length && !hasUploadedStore) {
    throw new ToolRefusal('No knowledge sources are configured for this assistant.');
  }
  const queryText = String(input.query ?? '').trim();
  if (!queryText) throw new ToolRefusal('search_knowledge takes query.');
  const availableSources = [...declaredKeys, ...(hasUploadedStore ? [UPLOADED_KNOWLEDGE_SOURCE] : [])];
  const requestedSource = typeof input.source === 'string' && input.source.trim() ? input.source.trim() : undefined;
  if (requestedSource && !availableSources.includes(requestedSource)) {
    throw new ToolRefusal(`Unknown knowledge source "${requestedSource}". Available: ${availableSources.join(', ')}.`);
  }
  const limit = Math.max(1, Math.min(KNOWLEDGE_MAX_LIMIT, Number.isInteger(input.limit) ? (input.limit as number) : 6));
  const terms = searchTerms(queryText);
  const lowerPhrase = queryText.replace(/\s+/g, ' ').trim().toLowerCase();
  const sources =
    requestedSource === UPLOADED_KNOWLEDGE_SOURCE ? [] : requestedSource ? [declared[requestedSource]!] : Object.values(declared);

  interface ScoredCandidate {
    score: number;
    source: string;
    sourceLabel: string;
    resource: string;
    tableId: string;
    pk?: string;
    key?: Record<string, unknown>;
    documentId?: string;
    filename?: string;
    title: string;
    snippet: string;
  }

  const candidates: ScoredCandidate[] = [];
  const topTerms = [...terms].sort((a, b) => b.length - a.length).slice(0, 2);

  if (sources.length) {
    const schema = await context.catalogSchema();
    const allowedResources = new Set(session.catalog.resources.map((each) => each.name));

    for (const src of sources) {
      if (!allowedResources.has(src.resource)) continue;
      const table = schema.tables.find((each) => each.id === src.resource || each.name === src.resource);
      if (!table) continue;
      const visibleCols = new Set(table.columns.map((col) => col.name));
      const searchable = src.fields.filter((field) => visibleCols.has(field));
      if (!searchable.length) continue;
      const [pk, ...extraPk] = primaryKey(table);
      const singlePk = pk && extraPk.length === 0 ? pk : undefined;
      const titleCol = src.title && visibleCols.has(src.title) ? src.title : ((await context.naming(table)) ?? searchable[0]);
      const cols = [...new Set([singlePk, titleCol, ...searchable].filter((c): c is string => Boolean(c)))];
      const sourceCap = Math.min(MAX_ROWS, Math.max(limit * 3, src.limit ?? 8));
      const rowMap = new Map<string, Record<string, unknown>>();
      const addRows = (rows: Array<Record<string, unknown>>) => {
        for (const row of rows) {
          const dedupKey = singlePk && row[singlePk] !== undefined ? String(row[singlePk]) : JSON.stringify(row);
          if (!rowMap.has(dedupKey)) rowMap.set(dedupKey, row);
        }
      };

      // 1. Targeted viewer-scoped contains probes for the most specific query terms (handles larger tables).
      for (const term of topTerms) {
        const safeTerm = term.replaceAll('"', '');
        if (!safeTerm) continue;
        for (const field of searchable.slice(0, 3)) {
          try {
            const cond = src.where
              ? `where (${src.where}) and (${field} contains ${JSON.stringify(safeTerm)})`
              : `${field} contains ${JSON.stringify(safeTerm)}`;
            const { rows } = await context.run(`${table.id} ${cond} show ${cols.join(', ')} limit ${sourceCap}`, sourceCap);
            addRows(rows);
          } catch {
            /* Skip fields that cannot be compared with contains. */
          }
        }
      }

      // 2. Bounded scan through viewer-scoped loopback if targeted probes returned few rows.
      if (rowMap.size < limit) {
        try {
          const whereClause = src.where ? ` where ${src.where}` : '';
          const { rows } = await context.run(`${table.id}${whereClause} show ${cols.join(', ')} limit ${MAX_ROWS}`, MAX_ROWS);
          addRows(rows);
        } catch {
          /* Skip if source cannot be queried by this viewer. */
        }
      }

      const sourceLabel = humaneSource(src.id);
      for (const row of rowMap.values()) {
        const rawTitle =
          titleCol && row[titleCol] !== null && row[titleCol] !== undefined && String(row[titleCol]).trim()
            ? String(row[titleCol]).trim()
            : singlePk && row[singlePk] !== undefined
              ? `${table.id} ${String(row[singlePk])}`
              : sourceLabel;
        const bodyTexts = searchable
          .filter((f) => f !== titleCol)
          .map((f) => (row[f] === null || row[f] === undefined ? '' : String(row[f])))
          .filter(Boolean);
        const allTexts = searchable.map((f) => (row[f] === null || row[f] === undefined ? '' : String(row[f]))).filter(Boolean);
        const combinedLower = `${rawTitle} ${allTexts.join(' ')}`.toLowerCase();
        const titleLower = rawTitle.toLowerCase();

        let score = 0;
        if (lowerPhrase && combinedLower.includes(lowerPhrase)) {
          score += 10;
          if (titleLower.includes(lowerPhrase)) score += 5;
        }
        for (const term of terms) {
          if (!term) continue;
          let idx = combinedLower.indexOf(term);
          if (idx >= 0) {
            score += 3;
            if (titleLower.includes(term)) score += 2;
            let extra = 0;
            while ((idx = combinedLower.indexOf(term, idx + term.length)) >= 0 && extra < 4) {
              score += 0.5;
              extra++;
            }
          }
        }
        if (score <= 0) continue;

        const snippet = excerptAround(bodyTexts.length ? [...bodyTexts, rawTitle] : allTexts, queryText, terms);
        const key = singlePk && row[singlePk] !== undefined ? { [singlePk]: row[singlePk] } : undefined;
        candidates.push({
          score,
          source: src.id,
          sourceLabel,
          resource: src.resource,
          tableId: table.id,
          pk: singlePk,
          key,
          title: plain(rawTitle, 120) || sourceLabel,
          snippet: plain(snippet, KNOWLEDGE_EXCERPT_CHARS + 8),
        });
      }
    }
  }

  // 3. Search uploaded self-serve knowledge documents strictly scoped to (appId, tenantId).
  if (session.knowledgeStore && (!requestedSource || requestedSource === UPLOADED_KNOWLEDGE_SOURCE)) {
    const scope = resolveKnowledgeScope(session);
    const uploadedHits = await session.knowledgeStore.search(scope, queryText, limit);
    for (const hit of uploadedHits) {
      candidates.push({
        score: hit.score,
        source: UPLOADED_KNOWLEDGE_SOURCE,
        sourceLabel: UPLOADED_KNOWLEDGE_LABEL,
        resource: UPLOADED_KNOWLEDGE_SOURCE,
        tableId: '',
        documentId: hit.id,
        filename: hit.filename,
        title: plain(hit.title, 120) || plain(hit.filename, 120) || UPLOADED_KNOWLEDGE_LABEL,
        snippet: plain(hit.excerpt, KNOWLEDGE_EXCERPT_CHARS + 8),
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const top = candidates.slice(0, limit);
  const citations: Citation[] = await Promise.all(
    top.map(async (hit, index) => {
      const address = hit.key && hit.tableId ? await context.addressOf(hit.tableId, hit.key) : undefined;
      if (hit.key && hit.tableId) context.read(hit.tableId, hit.key, hit.title);
      return {
        ref: index + 1,
        source: hit.source,
        sourceLabel: hit.sourceLabel,
        resource: hit.resource,
        title: hit.title,
        snippet: hit.snippet,
        ...(address ? { address } : {}),
        ...(hit.key ? { key: hit.key } : {}),
        ...(hit.documentId ? { documentId: hit.documentId } : {}),
        ...(hit.filename ? { filename: hit.filename } : {}),
      };
    }),
  );

  const display: DisplayItem[] = [
    {
      type: 'step',
      id,
      tool: 'search_knowledge',
      label: citations.length
        ? `Found ${citations.length} ${citations.length === 1 ? 'source' : 'sources'} for “${plain(queryText, 48)}”`
        : `No matching sources for “${plain(queryText, 48)}”`,
    },
  ];
  if (citations.length) {
    display.push({ type: 'citations', id, query: plain(queryText, 120), items: citations });
  }
  return {
    result: fitted({
      query: queryText,
      total: citations.length,
      citations: citations.map((c) => ({
        ref: c.ref,
        source: c.source,
        sourceLabel: c.sourceLabel,
        resource: c.resource,
        title: c.title,
        snippet: c.snippet,
        ...(c.address ? { address: c.address } : {}),
        ...(c.documentId ? { documentId: c.documentId } : {}),
        ...(c.filename ? { filename: c.filename } : {}),
      })),
    }),
    display,
  };
}

export async function rememberFact(session: ToolSession, input: Record<string, unknown>, id: string): Promise<ToolAnswer> {
  const memoryCfg = session.assistant.memory;
  if (!memoryCfg) throw new ToolRefusal('Memory is not enabled for this assistant.');
  if (session.ask) throw new ToolRefusal('Ask only reads and cannot save memory.');
  if (!session.store || !session.owner) throw new ToolRefusal('Memory storage is unavailable right now.');
  const content = String(input.content ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!content) throw new ToolRefusal('remember takes content: a concise fact or preference.');
  const defaultScope: 'person' | 'app' = memoryCfg.scopes.includes('person') ? 'person' : 'app';
  const rawScope = input.scope === undefined ? defaultScope : String(input.scope);
  if (rawScope !== 'person' && rawScope !== 'app') {
    throw new ToolRefusal('scope must be "person" or "app".');
  }
  if (!memoryCfg.scopes.includes(rawScope)) {
    throw new ToolRefusal(`This assistant only allows memory scopes: ${memoryCfg.scopes.join(', ')}.`);
  }
  if (rawScope === 'app' && !session.canWriteSharedMemory) {
    throw new ToolRefusal('This person may not save shared workspace memory.');
  }
  const existingId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : undefined;
  const { memory, updated } = await session.store.remember(
    session.owner,
    {
      ...(existingId ? { id: existingId } : {}),
      scope: rawScope,
      agent: session.agentId ?? '',
      content,
      source: 'assistant',
      maxItems: memoryCfg.maxItems,
    },
    new Date().toISOString(),
  );
  const label = `${updated ? 'Updated' : 'Remembered'} (${memory.scope}): “${plain(memory.content, 60)}”`;
  return {
    result: JSON.stringify({ saved: true, updated, id: memory.id, scope: memory.scope, content: memory.content }),
    display: [
      { type: 'step', id, tool: 'remember', label },
      {
        type: 'memory',
        id,
        action: updated ? 'updated' : 'remembered',
        memoryId: memory.id,
        scope: memory.scope,
        content: memory.content,
      },
    ],
  };
}

export async function forgetFact(session: ToolSession, input: Record<string, unknown>, id: string): Promise<ToolAnswer> {
  const memoryCfg = session.assistant.memory;
  if (!memoryCfg) throw new ToolRefusal('Memory is not enabled for this assistant.');
  if (session.ask) throw new ToolRefusal('Ask only reads and cannot forget memory.');
  if (!session.store || !session.owner) throw new ToolRefusal('Memory storage is unavailable right now.');
  const memoryId = typeof input.id === 'string' ? input.id.trim() : '';
  if (!memoryId) throw new ToolRefusal('forget takes id: the memory id to remove.');
  const current = await session.store.memories(session.owner, { scopes: memoryCfg.scopes, limit: 100 });
  const target = current.find((item) => item.id === memoryId);
  const removed = await session.store.forget(session.owner, memoryId, {
    allowAppScope: Boolean(session.canWriteSharedMemory),
  });
  if (!removed) throw new ToolRefusal('No removable memory found with that id.');
  return {
    result: JSON.stringify({ forgot: true, id: memoryId }),
    display: [
      { type: 'step', id, tool: 'forget', label: target ? `Forgot: “${plain(target.content, 60)}”` : 'Forgot memory' },
      {
        type: 'memory',
        id,
        action: 'forgot',
        memoryId,
        scope: target?.scope ?? 'person',
        ...(target ? { content: target.content } : {}),
      },
    ],
  };
}
