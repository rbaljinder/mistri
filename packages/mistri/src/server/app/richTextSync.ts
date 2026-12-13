/**
 * A signed-in route can keep an unpublished rich text document beside the app.
 * The route resolves edit access on each request. Only the resulting room key
 * selects a document. Presence is short-lived and never enters the store.
 */
import { createHash } from 'node:crypto';
import type * as Y from 'yjs';
import type { AppRouteContext } from './appRoutes.js';
import { richTextHref } from '@mistriwork/engine/shared/richText.js';

/** A binary document and its opaque version. Store both together. */
export interface RichTextDraft {
  version: string;
  state: Uint8Array;
}

/** Atomic insert or replace. A null expected version means insert only if absent. */
export interface RichTextDraftStore {
  read(room: string): Promise<RichTextDraft | undefined>;
  compareAndSet(room: string, expected: string | null, next: RichTextDraft): Promise<boolean>;
}

/** Return null to refuse access. Include the tenant and document generation in room. */
export interface RichTextGrant {
  room: string;
  /** A public display name, never an email address or account identifier by default. */
  name: string;
}

type Context = Pick<AppRouteContext, 'req' | 'actor' | 'signal'>;
type Peer = { client: number; name: string; cursor: unknown; at: number; scope: string };
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const limit = 512 * 1024;
const nodes = new Set([
  'paragraph',
  'heading',
  'blockquote',
  'codeBlock',
  'hardBreak',
  'orderedList',
  'bulletList',
  'listItem',
  'taskList',
  'taskItem',
  'table',
  'tableRow',
  'tableHeader',
  'tableCell',
]);
const marks = new Set(['bold', 'italic', 'strike', 'underline', 'code', 'link']);

// Reject foreign roots, embeds, unsupported nodes and unsafe links before
// distributing them. Saving a record still goes through the usual HTML policy.
function checkDocument(y: typeof Y, doc: Y.Doc) {
  const root = doc.getXmlFragment('body');
  if (doc.share.size !== 1 || doc.store.pendingStructs || doc.store.pendingDs) throw Error();
  let count = 0;
  function visit(fragment: Y.XmlFragment, depth: number) {
    if (depth > 40) throw Error();
    for (const child of fragment.toArray()) {
      if (++count > 12000) throw Error();
      if (child instanceof y.XmlText) {
        for (const part of child.toDelta()) {
          if (typeof part.insert !== 'string') throw Error();
          for (const [mark, attrs] of Object.entries(part.attributes ?? {})) {
            if (!marks.has(mark)) throw Error();
            if (mark === 'link') {
              const link = attrs as Record<string, unknown>;
              for (const [key, value] of Object.entries(link)) {
                if (!['href', 'target', 'rel', 'class', 'title'].includes(key) || (value != null && typeof value !== 'string'))
                  throw Error();
              }
              if (link.class || (link.target && link.target !== '_blank' && link.target !== '_self')) throw Error();
              const href = link.href;
              if (typeof href !== 'string' || !richTextHref(href)) throw Error();
            }
          }
        }
      } else if (child instanceof y.XmlElement && nodes.has(child.nodeName)) {
        for (const [key, value] of Object.entries<unknown>(child.getAttributes())) {
          if (!['level', 'start', 'type', 'checked', 'language', 'colspan', 'rowspan', 'colwidth', 'align'].includes(key)) throw Error();
          if (
            value != null &&
            typeof value === 'object' &&
            !(key === 'colwidth' && Array.isArray(value) && value.length <= 100 && value.every(Number.isFinite))
          )
            throw Error();
          if (['colspan', 'rowspan'].includes(key) && (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 100)) throw Error();
        }
        visit(child, depth + 1);
      } else throw Error();
    }
  }
  visit(root, 0);
}

function position(value: unknown) {
  if (!value || typeof value !== 'object') throw Error();
  const point = value as Record<string, unknown>;
  const id = (v: unknown) => {
    if (v == null) return null;
    const { client, clock } = v as Record<string, unknown>;
    if (!Number.isSafeInteger(client) || !Number.isSafeInteger(clock)) throw Error();
    return { client, clock };
  };
  const type = id(point.type);
  if (!type && point.tname !== 'body') throw Error();
  return { type, tname: type ? null : 'body', item: id(point.item), assoc: point.assoc === -1 ? -1 : 0 };
}

function reply(status: number, data: unknown = null) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

/**
 * Create once per route. Call with the current signed-in route context and a
 * fresh grant on every exchange, including presence-only polls and retries.
 */
export function createRichTextSync(store: RichTextDraftStore) {
  const rooms = new Map<string, Map<number, Peer>>();
  let nextSweep = 0;
  function prune(room: string, peers: Map<number, Peer>, now: number) {
    for (const [id, peer] of peers) if (now - peer.at > 12000) peers.delete(id);
    if (!peers.size) rooms.delete(room);
  }
  return async function sync(ctx: Context, grant: RichTextGrant | null): Promise<Response> {
    const { actor, req } = ctx;
    if (!actor.signedIn || !actor.account) return reply(401);
    if (!grant?.room || !grant.name.trim()) return reply(403);
    const mediaType = req.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (req.method !== 'POST' || mediaType !== 'application/json') return reply(400);
    const { room } = grant;
    const scope = hash(JSON.stringify([actor.account, room]));
    let client: number,
      known: string | undefined,
      delta: Uint8Array | undefined,
      cursor: unknown = null;
    try {
      const raw = await req.text();
      if (raw.length > limit * 1.4) return reply(413);
      const body = JSON.parse(raw);
      client = body.client;
      if (!Number.isSafeInteger(client) || client < 0 || client > 0xffffffff) return reply(400);
      if (body.scope !== undefined && body.scope !== scope) return reply(403);
      if (body.leave) {
        const active = rooms.get(room);
        if (active?.get(client)?.scope === scope) active.delete(client);
        if (!active?.size) rooms.delete(room);
        return reply(200);
      }
      known = body.version;
      if (body.delta !== undefined) {
        if (body.scope !== scope || typeof body.delta !== 'string' || !known) return reply(400);
        delta = Buffer.from(body.delta, 'base64');
        if (delta.length > limit) return reply(413);
      }
      if (body.cursor != null) cursor = { anchor: position(body.cursor.anchor), head: position(body.cursor.head) };
    } catch {
      return reply(400);
    }
    const now = Date.now();
    // Polls need fresh peers only in this room. Reclaim idle rooms periodically
    // or before refusing admission to a new room at capacity.
    const current = rooms.get(room);
    if (now >= nextSweep || (!current && rooms.size >= 1024)) {
      nextSweep = now + 5000;
      for (const [key, peers] of rooms) prune(key, peers, now);
    } else if (current) prune(room, current, now);
    const active = rooms.get(room);
    if (!active?.has(client) && ((active && active.size >= 50) || (!active && rooms.size >= 1024))) return reply(429);
    const existing = active?.get(client);
    if (existing && existing.scope !== scope) return reply(409);
    for (let attempt = 0; attempt < 5; attempt++) {
      ctx.signal.throwIfAborted();
      let draft = await store.read(room);
      if (!draft && (known || delta)) return reply(409);
      if (!draft || delta) {
        const y = await import('yjs');
        const doc = new y.Doc();
        let state: Uint8Array;
        try {
          const root = doc.getXmlFragment('body');
          if (draft) y.applyUpdate(doc, draft.state);
          else root.insert(0, [new y.XmlElement('paragraph')]);
          if (delta) y.applyUpdate(doc, delta);
          checkDocument(y, doc);
          state = y.encodeStateAsUpdate(doc);
        } catch {
          return reply(422);
        } finally {
          doc.destroy();
        }
        if (state.length > limit) return reply(413);
        const next = { version: hash(state), state };
        if (next.version !== draft?.version) {
          ctx.signal.throwIfAborted();
          if (!(await store.compareAndSet(room, draft?.version ?? null, next))) continue;
        }
        draft = next;
      }
      const peers = rooms.get(room) ?? new Map<number, Peer>();
      if (peers.has(client) && peers.get(client)?.scope !== scope) return reply(409);
      if (!peers.has(client) && (peers.size >= 50 || (!rooms.has(room) && rooms.size >= 1024))) return reply(429);
      const name = grant.name.trim().slice(0, 64);
      peers.set(client, { client, name, scope, cursor, at: Date.now() });
      rooms.set(room, peers);
      return reply(200, {
        scope,
        version: draft.version,
        name,
        state: known === draft.version ? undefined : Buffer.from(draft.state).toString('base64'),
        peers: [...peers.values()].filter((p) => p.client !== client).map((p) => ({ client: p.client, name: p.name, cursor: p.cursor })),
      });
    }
    return reply(503);
  };
}
