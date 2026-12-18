/* The session header and chronological activity feed, including scroll anchoring as events arrive. */
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import './workbench.css';

export interface SessionHeaderProps {
  readonly title: ReactNode;
  readonly avatar?: ReactNode;
  readonly status?: ReactNode;
  readonly model?: ReactNode;
  readonly folder?: string;
  readonly branch?: string;
  readonly elapsed?: ReactNode;
  readonly usage?: ReactNode;
  readonly actions?: ReactNode;
  readonly tabs?: ReactNode;
}

export function SessionHeader({ title, avatar, status, model, folder, branch, elapsed, usage, actions, tabs }: SessionHeaderProps) {
  return (
    <div className="aui-session-detail" part="session-header">
      <div part="session-heading">
        {avatar}
        <strong>{title}</strong>
        {status}
        {elapsed}
        {actions != null && <span part="session-actions">{actions}</span>}
      </div>
      <div part="session-context">
        {model}
        {folder && <span title={folder}>{folder}</span>}
        {branch && <span title={branch}>{branch}</span>}
        {usage}
      </div>
      {tabs}
    </div>
  );
}

export interface AgentActivityEvent {
  readonly id: string;
  readonly icon?: ReactNode;
  readonly title: ReactNode;
  readonly timestamp?: string;
  readonly status?: ReactNode;
  readonly detail?: ReactNode;
  readonly detailLabel?: string;
  readonly child?: { readonly id: string; readonly label: string };
}
export interface AgentActivityProps {
  readonly events: readonly AgentActivityEvent[];
  readonly onSelectSession?: (id: string) => void;
  readonly renderEvent?: (event: AgentActivityEvent) => ReactNode;
  readonly ariaLabel?: string;
  /** Chronological order. Follow new output only while the reader is at the end. */
  readonly follow?: boolean;
  readonly initialAnchor?: { readonly id: string; readonly offset: number } | null;
  readonly onAnchorChange?: (anchor: { readonly id: string; readonly offset: number } | null) => void;
}

export function AgentActivity({
  events,
  onSelectSession,
  renderEvent,
  ariaLabel = 'Activity',
  follow = false,
  initialAnchor,
  onAnchorChange,
}: AgentActivityProps) {
  const list = useRef<HTMLOListElement>(null);
  const anchor = useRef(initialAnchor);
  const pinned = useRef(!initialAnchor);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    if (anchor.current) {
      const { id, offset } = anchor.current;
      const at = events.findIndex((event) => event.id === id);
      const row = el.children[at];
      if (row) el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - offset;
    } else if (follow && pinned.current) el.scrollTop = el.scrollHeight;
  });
  function remember() {
    const el = list.current!;
    pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 8;
    anchor.current = null;
    if (!pinned.current) {
      const top = el.getBoundingClientRect().top;
      for (let i = 0; i < el.children.length; i++) {
        const rect = el.children[i]!.getBoundingClientRect();
        if (rect.bottom > top) {
          anchor.current = { id: events[i]!.id, offset: rect.top - top };
          break;
        }
      }
    }
    onAnchorChange?.(anchor.current);
  }
  return (
    <ol ref={list} className="aui-activity" part="activity" tabIndex={0} aria-label={ariaLabel} onScroll={remember}>
      {events.map((event) => (
        <li part="activity-row" key={event.id}>
          <span aria-hidden="true">{event.icon}</span>
          <div>
            {renderEvent ? (
              renderEvent(event)
            ) : (
              <>
                <div className="aui-event-heading">
                  {event.title}
                  {event.status}
                  {event.timestamp && <span className="aui-event-time">{event.timestamp}</span>}
                </div>
                {event.detail != null && (
                  <details>
                    <summary>{event.detailLabel ?? 'Details'}</summary>
                    {event.detail}
                  </details>
                )}
                {event.child && onSelectSession && (
                  <button type="button" onClick={() => onSelectSession(event.child!.id)}>
                    {event.child.label}
                  </button>
                )}
              </>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}
