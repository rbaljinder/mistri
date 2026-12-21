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
  selected?: boolean;
  detailTitle?: string;
  onCloseDetail?: () => void;
  isCurrent?: () => boolean;
  listLabel?: string;
  detailLabel?: string;
}

/** Extract heading outline entries (`h1`–`h3` HTML or Markdown `#` headings) from a document body. */
export function extractDocOutline(body: string | undefined): Array<{ level: number; text: string }> {
  if (!body) return [];
  const headings: Array<{ level: number; text: string }> = [];
  const htmlRe = /<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/gi;
  for (const match of body.matchAll(htmlRe)) {
    const text = match[2]!.replace(/<[^>]+>/g, '').trim();
    if (text) headings.push({ level: Number(match[1]), text });
  }
  if (headings.length > 0) return headings;
  for (const line of body.split(/\r?\n/)) {
    const md = /^(#{1,3})\s+(.+)$/.exec(line.trim());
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
  const parsedOutline = useMemo(() => extractDocOutline(bodySource), [bodySource]);

  useEffect(() => {
    if (bodySource || !selected) {
      setDomOutline([]);
      return;
    }
    const el = detailRef.current;
    if (!el) return;
    const scan = () => {
      const next: Array<{ level: number; text: string }> = [];
      for (const node of el.querySelectorAll('h1, h2, h3')) {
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
                  data-active={idx === 0 ? 'true' : undefined}
                >
                  <Button
                    variant="ghost"
                    size="sm"
                    className="docs-outline-btn"
                    onClick={() => {
                      const headings = detailRef.current?.querySelectorAll('h1, h2, h3');
                      const match = headings ? Array.from(headings).find((node) => node.textContent?.trim() === item.text) : undefined;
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
