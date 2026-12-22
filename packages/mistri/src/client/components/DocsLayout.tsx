/**
 * Opt-in Collaborative Doc / Wiki Workspace host (`docs: { ... }` on `listView()`).
 *
 * Composes shared `PaneLayout` with a wide editorial reading/editing canvas and
 * right tabbed drawer (`Outline`, `Comments`, `AI Assistant`). Lazy-loaded via `onDemand()`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { AppDocsOptions } from '@mistriwork/engine/shared/listPresentations.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import type { Message } from '@mistriwork/ui/workspace.js';
import { assistantDoorOpen, openAssistantDoor, subscribeAssistantDoor } from './assistantDoor.js';
import { PaneLayout, type PaneContextTab } from './PaneLayout.js';
import { say } from '../copy/lists/components/DocsLayout.js';
import './DocsLayout.css';

interface DocsLayoutProps {
  list: ReactNode;
  detail?: ReactNode;
  detailActions?: ReactNode;
  recordRef?: { readonly table: string; readonly id: string | number; readonly label?: string | null };
  docs: AppDocsOptions;
  /** Optional raw HTML/Markdown body string for live Outline extraction. */
  bodySource?: string;
  /** Optional custom content rendered inside the Comments drawer tab. */
  commentsContent?: ReactNode;
  /** Optional comment thread messages rendered inside the Comments drawer tab. */
  comments?: readonly Message[];
  /** Called when a user posts a comment from the Comments drawer tab. */
  onAddComment?: (text: string) => void | Promise<void>;
  selected?: boolean;
  detailTitle?: string;
  onCloseDetail?: () => void;
  isCurrent?: () => boolean;
  listLabel?: string;
  detailLabel?: string;
}

const HEADING_SELECTOR = 'h1, h2, h3, h4';

/** Extract heading outline entries (`h1`–`h4` HTML or Markdown `#` headings) from a document body. */
export function extractDocOutline(body: string | undefined): Array<{ level: number; text: string }> {
  if (!body) return [];
  const headings: Array<{ level: number; text: string }> = [];
  const htmlRe = /<h([1-4])[^>]*>([\s\S]*?)<\/h\1>/gi;
  for (const match of body.matchAll(htmlRe)) {
    const text = match[2]!.replace(/<[^>]+>/g, '').trim();
    if (text) headings.push({ level: Number(match[1]), text });
  }
  if (headings.length > 0) return headings;
  for (const line of body.split(/\r?\n/)) {
    const md = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (md) headings.push({ level: md[1]!.length, text: md[2]!.trim() });
  }
  return headings;
}

export function DocsLayout({
  list,
  detail,
  detailActions,
  recordRef,
  docs,
  bodySource,
  commentsContent,
  comments,
  onAddComment,
  selected = false,
  detailTitle = say('details'),
  onCloseDetail,
  isCurrent = () => true,
  listLabel = say('list'),
  detailLabel = say('details'),
}: DocsLayoutProps) {
  const assistantAvailable = useSyncExternalStore(subscribeAssistantDoor, assistantDoorOpen, () => false);
  const drawerKinds = docs.drawer ?? (['outline', 'comments', 'assistant'] as const);
  const detailRef = useRef<HTMLDivElement>(null);
  const [domOutline, setDomOutline] = useState<Array<{ level: number; text: string }>>([]);
  const [activeHeadingIdx, setActiveHeadingIdx] = useState(0);
  const [commentDraft, setCommentDraft] = useState('');
  const [commentBusy, setCommentBusy] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);
  const parsedOutline = useMemo(() => extractDocOutline(bodySource), [bodySource]);

  useEffect(() => {
    setActiveHeadingIdx(0);
    setCommentDraft('');
    setCommentError(null);
  }, [recordRef?.id]);

  useEffect(() => {
    if (bodySource || !selected) {
      setDomOutline([]);
      return;
    }
    const el = detailRef.current;
    if (!el) return;
    const scan = () => {
      const next: Array<{ level: number; text: string }> = [];
      for (const node of el.querySelectorAll(HEADING_SELECTOR)) {
        const text = node.textContent?.trim();
        if (text) next.push({ level: Number(node.tagName.slice(1)), text });
      }
      setDomOutline(next);
    };
    scan();
    const observer = new MutationObserver(scan);
    observer.observe(el, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [bodySource, selected, recordRef?.id]);

  const outline = parsedOutline.length > 0 ? parsedOutline : domOutline;

  // Scroll-spy active heading using IntersectionObserver when available.
  useEffect(() => {
    if (!selected || outline.length === 0 || typeof IntersectionObserver === 'undefined') return;
    const el = detailRef.current;
    if (!el) return;
    const headings = Array.from(el.querySelectorAll(HEADING_SELECTOR));
    if (!headings.length) return;
    const indexByNode = new Map<Element, number>();
    headings.forEach((node, idx) => indexByNode.set(node, idx));
    const io = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        const top = visible[0];
        if (!top) return;
        const idx = indexByNode.get(top.target);
        if (idx !== undefined) setActiveHeadingIdx(idx);
      },
      { rootMargin: '0px 0px -70% 0px', threshold: 0 },
    );
    for (const h of headings) io.observe(h);
    return () => io.disconnect();
  }, [selected, outline.length, recordRef?.id]);

  const handleAskAi = useCallback(() => {
    if (!recordRef) return;
    openAssistantDoor({ about: { table: recordRef.table, id: recordRef.id }, mode: 'sidebar' });
  }, [recordRef]);

  const handlePostComment = useCallback(async () => {
    const trimmed = commentDraft.trim();
    if (!trimmed || !onAddComment || commentBusy) return;
    setCommentBusy(true);
    setCommentError(null);
    try {
      await onAddComment(trimmed);
      setCommentDraft('');
    } catch (error) {
      setCommentError(error instanceof Error ? error.message : String(error));
    } finally {
      setCommentBusy(false);
    }
  }, [commentDraft, onAddComment, commentBusy]);

  const contextTabs: readonly PaneContextTab[] = drawerKinds.map((kind) => ({
    id: kind,
    label: kind === 'outline' ? say('outlineTab') : kind === 'comments' ? say('commentsTab') : say('assistantTab'),
  }));

  return (
    <PaneLayout
      className="docs-host"
      shellClassName="docs-shell"
      storageKey="docs"
      sidebar={list}
      main={
        <div className="docs-canvas">
          {detailTitle && <h1 className="docs-page-title">{detailTitle}</h1>}
          <div ref={detailRef} className="docs-body">
            {detail}
          </div>
        </div>
      }
      selected={selected}
      title={detailTitle}
      headerKicker={listLabel.replace(/\s+list$/i, '')}
      headerActions={detailActions}
      contextTabs={contextTabs}
      defaultContextTab={contextTabs[0]?.id}
      renderContextTab={(tab) => {
        if (tab.id === 'outline') {
          return outline.length > 0 ? (
            <ul className="docs-outline">
              {outline.map((item, idx) => (
                <li
                  key={`${item.text}-${idx}`}
                  className="docs-outline-item"
                  data-level={item.level}
                  data-active={idx === activeHeadingIdx ? 'true' : undefined}
                >
                  <Button
                    variant="ghost"
                    size="sm"
                    className="docs-outline-btn"
                    onClick={() => {
                      setActiveHeadingIdx(idx);
                      const headings = detailRef.current?.querySelectorAll(HEADING_SELECTOR);
                      const match =
                        headings?.[idx] ??
                        (headings ? Array.from(headings).find((node) => node.textContent?.trim() === item.text) : undefined);
                      match?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    }}
                  >
                    {item.text}
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="docs-note">{say('outlineEmpty')}</p>
          );
        }
        if (tab.id === 'assistant') {
          return (
            <div>
              <p className="docs-note">{say('openAssistantHint')}</p>
              {assistantAvailable && recordRef && (
                <Button size="sm" variant="secondary" className="docs-ask-ai" onClick={handleAskAi}>
                  <Icon name="sparkle" size={13} />
                  <span>{say('askAi')}</span>
                </Button>
              )}
            </div>
          );
        }
        if (commentsContent) return commentsContent;
        if (comments?.length || onAddComment) {
          return (
            <div className="docs-comments">
              {comments?.length ? (
                <ul className="docs-comment-list">
                  {comments.map((c) => (
                    <li key={c.id} className="docs-comment-item" data-resolved={c.resolved ? 'true' : undefined}>
                      <div className="docs-comment-meta">
                        <strong>{c.author}</strong> <time>{c.time}</time>
                      </div>
                      <p className="docs-comment-text">{c.text}</p>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="docs-note">{say('commentsEmpty')}</p>
              )}
              {onAddComment && (
                <form
                  className="docs-comment-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handlePostComment();
                  }}
                >
                  <textarea
                    rows={2}
                    value={commentDraft}
                    disabled={commentBusy}
                    aria-label={say('commentsTab')}
                    onChange={(e) => {
                      setCommentDraft(e.target.value);
                      if (commentError) setCommentError(null);
                    }}
                  />
                  {commentError && <p role="alert">{commentError}</p>}
                  <Button type="submit" size="sm" variant="primary" disabled={commentBusy || !commentDraft.trim()}>
                    {say('commentsTab')}
                  </Button>
                </form>
              )}
            </div>
          );
        }
        return <p className="docs-note">{say('commentsEmpty')}</p>;
      }}
      sidebarLabel={listLabel}
      mainLabel={detailLabel}
      contextLabel={say('contextPane')}
      emptyMessage={say('selectADoc')}
      labels={{
        showContext: say('showContext'),
        hideContext: say('hideContext'),
        close: say('close', { title: detailTitle.toLowerCase() }),
        contextTabs: say('contextTabs'),
      }}
      onClose={onCloseDetail}
      isCurrent={isCurrent}
    />
  );
}
