/** Presence is advisory. Write authorization and version checks belong to the command. */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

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

export interface PresenceWords {
  readonly unavailable?: string;
  readonly editing?: string;
  readonly viewing?: string;
}

export interface DiscussionWords {
  readonly heading?: string;
  readonly placeholder?: string;
  readonly empty?: string;
  readonly submit?: string;
  readonly sending?: string;
  readonly inputLabel?: string;
  readonly resolved?: string;
  readonly sendError?: string;
  readonly mentionsLabel?: string;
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
  /** Localized UI strings overriding default English copy. */
  words?: DiscussionWords;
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
  /* What this reader is doing now, and whether a word of it is on its way. One word at a time, the last thing meant
     said last: two on their way at once may be taken in either order, and the one before would stand. */
  const meant = useRef<{ record: string; editing: boolean } | null>(null);
  const speaking = useRef(false);
  useEffect(() => {
    if (!record || !enabled) return;
    const wait = Math.max(interval, 1000);
    const mine = { record, editing };
    meant.current = mine;
    async function update() {
      if (speaking.current || document.hidden) return;
      speaking.current = true;
      try {
        for (let said; meant.current && meant.current !== said && !document.hidden;) {
          said = meant.current;
          let giveUp: ReturnType<typeof setTimeout> | undefined;
          const heard = await Promise.race([
            // A host that never answers holds back one word, not every word after it.
            new Promise<boolean>((done) => (giveUp = setTimeout(done, wait, false))),
            (async () => send.current?.(said.record, said.editing))().then(
              () => true,
              () => false,
            ),
          ]);
          clearTimeout(giveUp);
          if (meant.current) setOffline(!heard);
        }
      } finally {
        speaking.current = false;
      }
    }
    void update();
    const timer = setInterval(update, wait);
    document.addEventListener('visibilitychange', update);
    return () => {
      if (meant.current === mine) meant.current = null;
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
export function Presence({ peers, offline, words }: { peers: readonly Participant[]; offline?: boolean; words?: PresenceWords }) {
  const unavailable = words?.unavailable ?? 'Presence unavailable';
  const editingWord = words?.editing ?? 'editing';
  const viewingWord = words?.viewing ?? 'viewing';
  return (
    <div className="mw-presence" role="status">
      {offline
        ? unavailable
        : peers.map((p) => (
            <span key={p.id} data-editing={p.editing}>
              {p.name} {p.editing ? editingWord : viewingWord}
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

/** Group threaded replies immediately after their parent root while preserving flat order for standalone/orphan messages. */
function orderMessages(messages: readonly Message[]): readonly Message[] {
  const byId = new Set(messages.map((m) => m.id));
  const repliesByParent = new Map<string, Message[]>();
  const roots: Message[] = [];
  for (const m of messages) {
    if (m.parentId && byId.has(m.parentId)) {
      const list = repliesByParent.get(m.parentId) ?? [];
      list.push(m);
      repliesByParent.set(m.parentId, list);
    } else {
      roots.push(m);
    }
  }
  const ordered: Message[] = [];
  for (const root of roots) {
    ordered.push(root);
    const children = repliesByParent.get(root.id);
    if (children) ordered.push(...children);
  }
  return ordered;
}

/** Find active `@query` token immediately preceding the textarea caret position. */
function activeMentionAtCaret(
  text: string,
  caret: number,
): { readonly start: number; readonly end: number; readonly query: string } | null {
  const pos = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, pos);
  const match = /(?:^|\s)@([^@\n]*)$/.exec(before);
  if (!match) return null;
  const query = match[1]!;
  const start = pos - query.length - 1;
  return { start, end: pos, query };
}

export function Discussion({
  messages = [],
  names = [],
  onSend,
  avatar,
  composerOnly = false,
  renderActions,
  header,
  placeholder,
  emptyText,
  submitLabel,
  ariaLabel,
  words,
}: DiscussionProps) {
  const [draft, set] = useState(''),
    [caret, setCaret] = useState(0),
    [activeMentionIdx, setActiveMentionIdx] = useState(0),
    [mentionsDismissed, setMentionsDismissed] = useState(false),
    [busy, wait] = useState(false),
    [error, fail] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  const listboxId = useId();

  const headingLabel = words?.heading ?? 'Discussion';
  const resolvedAriaLabel = ariaLabel ?? headingLabel;
  const resolvedPlaceholder = placeholder ?? words?.placeholder ?? 'Comment or @mention a teammate';
  const resolvedEmpty = emptyText ?? words?.empty ?? 'No messages yet.';
  const resolvedSubmit = submitLabel ?? words?.submit ?? 'Send comment';
  const resolvedSending = words?.sending ?? 'Sending…';
  const resolvedInputLabel = words?.inputLabel ?? 'Add a comment';
  const resolvedBadge = words?.resolved ?? 'Resolved';
  const resolvedSendError = words?.sendError ?? 'Message not sent. Your draft is still here.';
  const resolvedMentionsLabel = words?.mentionsLabel ?? 'Mention suggestions';

  const mentionSpan = mentionsDismissed ? null : activeMentionAtCaret(draft, caret);
  const suggestions = mentionSpan ? names.filter((n) => n.toLowerCase().startsWith(mentionSpan.query.toLowerCase())).slice(0, 6) : [];
  const boundedIdx = suggestions.length ? Math.min(activeMentionIdx, suggestions.length - 1) : 0;

  const insertMention = (name: string) => {
    if (!mentionSpan) return;
    const before = draft.slice(0, mentionSpan.start);
    const after = draft.slice(mentionSpan.end);
    const insertion = `@${name} `;
    const nextDraft = `${before}${insertion}${after}`;
    const nextCaret = before.length + insertion.length;
    set(nextDraft);
    setCaret(nextCaret);
    setActiveMentionIdx(0);
    setMentionsDismissed(false);
    const el = field.current;
    if (el) {
      el.focus();
      requestAnimationFrame(() => {
        try {
          el.setSelectionRange(nextCaret, nextCaret);
        } catch {
          /* ignore unfocused selection error */
        }
      });
    }
  };

  const submitDraft = async () => {
    if (!onSend || busy || !draft.trim()) return;
    wait(true);
    fail('');
    try {
      await onSend(draft.trim(), [...new Set(mentions(draft, names).flatMap((s) => (s.name ? [s.name] : [])))]);
      set('');
      setCaret(0);
    } catch {
      fail(resolvedSendError);
    } finally {
      wait(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (suggestions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveMentionIdx((i) => (i + 1) % suggestions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveMentionIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        if (!e.metaKey && !e.ctrlKey) {
          e.preventDefault();
          insertMention(suggestions[boundedIdx]!);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionsDismissed(true);
        return;
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void submitDraft();
    }
  };

  const orderedMessages = orderMessages(messages);

  return (
    <section aria-label={resolvedAriaLabel} className="mw-discussion" data-composer-only={composerOnly ? 'true' : undefined}>
      {!composerOnly && (
        <>
          {header === false
            ? null
            : (header ?? (
                <h3>
                  {headingLabel} · {messages.length}
                </h3>
              ))}
          {orderedMessages.map((m) => (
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
                  {m.resolved && <span className="mw-discussion-resolved">{resolvedBadge}</span>}
                  {renderActions && <span className="mw-discussion-actions">{renderActions(m)}</span>}
                </div>
                <p>{mentions(m.text, names).map((s, i) => (s.name ? <b key={i}>{s.text}</b> : s.text))}</p>
              </div>
            </article>
          ))}
          {!messages.length && <p>{resolvedEmpty}</p>}
        </>
      )}
      {onSend && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            await submitDraft();
          }}
        >
          <textarea
            aria-label={resolvedInputLabel}
            aria-autocomplete={suggestions.length ? 'list' : undefined}
            aria-controls={suggestions.length ? listboxId : undefined}
            aria-activedescendant={suggestions.length ? `${listboxId}-opt-${boundedIdx}` : undefined}
            ref={field}
            placeholder={resolvedPlaceholder}
            value={draft}
            readOnly={busy}
            maxLength={2000}
            onKeyDown={handleKeyDown}
            onClick={(e) => setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            onKeyUp={(e) => setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            onChange={(e) => {
              set(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
              setActiveMentionIdx(0);
              setMentionsDismissed(false);
            }}
          />
          {suggestions.length > 0 && (
            <div id={listboxId} role="listbox" aria-label={resolvedMentionsLabel} className="mw-tools">
              {suggestions.map((n, idx) => (
                <button
                  type="button"
                  role="option"
                  id={`${listboxId}-opt-${idx}`}
                  aria-selected={idx === boundedIdx}
                  data-active={idx === boundedIdx ? 'true' : undefined}
                  key={n}
                  disabled={busy}
                  onMouseEnter={() => setActiveMentionIdx(idx)}
                  onClick={() => insertMention(n)}
                >
                  {n}
                </button>
              ))}
            </div>
          )}
          <div className="mw-tools">
            <span role="alert">{error}</span>
            <button className="mw-primary" disabled={busy || !draft.trim()}>
              {busy ? resolvedSending : resolvedSubmit}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
