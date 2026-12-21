/** Presence is advisory. Write authorization and version checks belong to the command. */
import { useEffect, useRef, useState, type ReactNode } from 'react';

export interface Participant {
  id: string;
  name: string;
  record: string;
  editing: boolean;
  seenAt: number;
}
export interface Message {
  id: string;
  author: string;
  text: string;
  time: string;
  /** Optional root or parent message ID when representing a threaded reply. */
  parentId?: string;
  /** Optional resolved flag for thread roots or standalone comments. */
  resolved?: boolean;
}

export interface DiscussionProps {
  messages?: readonly Message[];
  names: readonly string[];
  onSend?: (text: string, mentions: string[]) => Promise<void>;
  avatar?: (name: string) => ReactNode;
  /** Render only the composer form without the header, message list, or empty-state prompt. */
  composerOnly?: boolean;
  /** Optional action controls rendered beside each message (for example Resolve, Reopen, or Delete). */
  renderActions?: (message: Message) => ReactNode;
  /** Override or suppress (`false`) the default `"Discussion · N"` heading. */
  header?: ReactNode | false;
  /** Custom placeholder for the comment textarea. */
  placeholder?: string;
  /** Custom empty-state message shown when `messages` is empty and `composerOnly` is false. */
  emptyText?: string;
  /** Custom label for the submit button. */
  submitLabel?: string;
  /** Accessible label for the discussion section (defaults to `"Discussion"`). */
  ariaLabel?: string;
}

/** Refresh an authenticated viewer's lease while the tab is visible. Stale leases expire without a close request. */
export function usePresence(
  record: string | null,
  editing: boolean,
  publish?: (record: string, editing: boolean) => Promise<void>,
  interval = 15000,
) {
  const send = useRef(publish);
  send.current = publish;
  const [offline, setOffline] = useState(false);
  const enabled = !!publish;
  useEffect(() => {
    if (record === null || !enabled) return;
    let stopped = false,
      running = false;
    async function update() {
      if (stopped || running || document.hidden || !record) return;
      running = true;
      try {
        await send.current?.(record, editing);
        if (!stopped) setOffline(false);
      } catch {
        if (!stopped) setOffline(true);
      } finally {
        running = false;
      }
    }
    void update();
    const timer = setInterval(update, Math.max(interval, 1000));
    document.addEventListener('visibilitychange', update);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [record, editing, interval, enabled]);
  return offline;
}

export function activePeers(peers: readonly Participant[], record: string, viewer: string, now: number, ttl = 45000) {
  const latest = new Map<string, Participant>();
  for (const p of peers) {
    if (p.id === viewer || !Number.isFinite(p.seenAt) || now - p.seenAt > ttl || p.seenAt - now > ttl) continue;
    if ((latest.get(p.id)?.seenAt ?? -Infinity) < p.seenAt) latest.set(p.id, p);
  }
  return [...latest.values()].filter((p) => p.record === record);
}
export function Presence({ peers, offline }: { peers: readonly Participant[]; offline?: boolean }) {
  return (
    <div className="mw-presence" role="status">
      {offline
        ? 'Presence unavailable'
        : peers.map((p) => (
            <span key={p.id} data-editing={p.editing}>
              {p.name} {p.editing ? 'editing' : 'viewing'}
            </span>
          ))}
    </div>
  );
}

/** Split mentions only against visible people, keeping user input as plain text. */
export function mentions(text: string, names: readonly string[]) {
  const sorted = [...new Set(names.filter(Boolean))].sort((a, b) => b.length - a.length);
  const segments: Array<{ text: string; name?: string }> = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '@' || (i && !/\s/.test(text[i - 1]))) continue;
    const matched = sorted.find((name) => text.startsWith(name, i + 1) && !/[\p{L}\p{N}_]/u.test(text[i + 1 + name.length] ?? ''));
    if (!matched) continue;
    segments.push({ text: text.slice(start, i) }, { text: '@' + matched, name: matched });
    i += matched.length;
    start = i + 1;
  }
  segments.push({ text: text.slice(start) });
  return segments;
}

export function Discussion({
  messages = [],
  names = [],
  onSend,
  avatar,
  composerOnly = false,
  renderActions,
  header,
  placeholder = 'Comment or @mention a teammate',
  emptyText = 'No messages yet.',
  submitLabel = 'Send comment',
  ariaLabel = 'Discussion',
}: DiscussionProps) {
  const [draft, set] = useState(''),
    [busy, wait] = useState(false),
    [error, fail] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  const suffix = draft.match(/(?:^|\s)@([^@\n]*)$/)?.[1];
  return (
    <section aria-label={ariaLabel} className="mw-discussion" data-composer-only={composerOnly ? 'true' : undefined}>
      {!composerOnly && (
        <>
          {header === false ? null : (header ?? <h3>Discussion · {messages.length}</h3>)}
          {messages.map((m) => (
            <article
              key={m.id}
              data-resolved={m.resolved ? 'true' : undefined}
              data-reply={m.parentId ? 'true' : undefined}
              data-parent-id={m.parentId}
            >
              {avatar?.(m.author)}
              <div className="mw-discussion-body">
                <div className="mw-discussion-meta">
                  <strong>{m.author}</strong> <time>{m.time}</time>
                  {m.resolved && <span className="mw-discussion-resolved">Resolved</span>}
                  {renderActions && <span className="mw-discussion-actions">{renderActions(m)}</span>}
                </div>
                <p>{mentions(m.text, names).map((s, i) => (s.name ? <b key={i}>{s.text}</b> : s.text))}</p>
              </div>
            </article>
          ))}
          {!messages.length && <p>{emptyText}</p>}
        </>
      )}
      {onSend && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy || !draft.trim()) return;
            wait(true);
            fail('');
            try {
              await onSend(draft.trim(), [...new Set(mentions(draft, names).flatMap((s) => (s.name ? [s.name] : [])))]);
              set('');
            } catch {
              fail('Message not sent. Your draft is still here.');
            } finally {
              wait(false);
            }
          }}
        >
          <textarea
            aria-label="Add a comment"
            ref={field}
            placeholder={placeholder}
            value={draft}
            readOnly={busy}
            maxLength={2000}
            onChange={(e) => set(e.target.value)}
          />
          {suffix !== undefined && (
            <div className="mw-tools">
              {names
                .filter((n) => n.toLowerCase().startsWith(suffix.toLowerCase()))
                .slice(0, 6)
                .map((n) => (
                  <button
                    type="button"
                    key={n}
                    disabled={busy}
                    onClick={() => {
                      set(draft.slice(0, draft.lastIndexOf('@')) + '@' + n + ' ');
                      field.current?.focus();
                    }}
                  >
                    {n}
                  </button>
                ))}
            </div>
          )}
          <div className="mw-tools">
            <span role="alert">{error}</span>
            <button className="mw-primary" disabled={busy || !draft.trim()}>
              {busy ? 'Sending…' : submitLabel}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
