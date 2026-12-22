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
import { assistantDoorOpen, openAssistantDoor, subscribeAssistantDoor } from './assistantDoor.js';
import { PaneLayout, type PaneContextTab } from './PaneLayout.js';
import { Said, columnWord, isBlank, tableOf } from './workspaceValue.js';
import { say } from '../copy/lists/components/DocsLayout.js';
import './DocsLayout.css';

interface DocsLayoutProps {
  list: ReactNode;
  detail?: ReactNode;
  detailActions?: ReactNode;
  recordRef?: { readonly table: string; readonly id: string | number; readonly label?: string | null };
  docs: AppDocsOptions;
  /** The document's own row, for its status, owner and last change under the title. */
  record?: Record<string, unknown>;
  /** Optional raw HTML/Markdown body string for live Outline extraction. */
  bodySource?: string;
  /** The record's comments. Without them there is no Comments tab, whatever `drawer` names. */
  commentsContent?: ReactNode;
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
  record,
  bodySource,
  commentsContent,
  selected = false,
  detailTitle = say('details'),
  onCloseDetail,
  isCurrent = () => true,
  listLabel = say('list'),
  detailLabel = say('details'),
}: DocsLayoutProps) {
  const assistantAvailable = useSyncExternalStore(subscribeAssistantDoor, assistantDoorOpen, () => false);
  const drawerKinds = (docs.drawer ?? (['outline', 'comments', 'assistant'] as const)).filter(
    (kind) => kind !== 'comments' || commentsContent,
  );
  const detailRef = useRef<HTMLDivElement>(null);
  const [domOutline, setDomOutline] = useState<Array<{ level: number; text: string }>>([]);
  const [activeHeadingIdx, setActiveHeadingIdx] = useState(0);
  const parsedOutline = useMemo(() => extractDocOutline(bodySource), [bodySource]);

  useEffect(() => {
    setActiveHeadingIdx(0);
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

  const table = tableOf(recordRef?.table);
  const facts = record
    ? [docs.status, docs.owner, docs.updatedAt].filter((name): name is string => Boolean(name) && !isBlank(record[name!]))
    : [];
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
          <header className="docs-page-head">
            {detailTitle && <h1 className="docs-page-title">{detailTitle}</h1>}
            {record && facts.length > 0 && (
              <p className="docs-meta">
                {facts.map((name) => (
                  <span key={name} className="docs-meta-item">
                    {name !== docs.status && <span className="docs-meta-label">{columnWord(table, name)}</span>}
                    <Said table={table} name={name} value={record[name]} row={record} />
                  </span>
                ))}
              </p>
            )}
          </header>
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
              <p className="docs-note">{say(assistantAvailable ? 'openAssistantHint' : 'noAssistant')}</p>
              {assistantAvailable && recordRef && (
                <Button size="sm" variant="secondary" className="docs-ask-ai" onClick={handleAskAi}>
                  <Icon name="sparkle" size={13} />
                  <span>{say('askAi')}</span>
                </Button>
              )}
            </div>
          );
        }
        return commentsContent;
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
