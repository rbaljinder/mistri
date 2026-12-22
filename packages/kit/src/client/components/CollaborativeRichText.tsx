/** A shared draft owns its document, or attaches to a host-owned `useDraftSession` without closing it. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Extension } from '@tiptap/core';
import { Collaboration } from '@tiptap/extension-collaboration';
import { yCursorPlugin } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import type { Awareness } from 'y-protocols/awareness';
import { RichTextEditor } from './RichTextEditor.js';
import {
  openDraft,
  type CollaborativeRichTextProps,
  type DraftSessionHandle,
  type DraftState,
  type DraftUnsent,
} from './richTextSession.js';
import { say } from '../copy/forms/components/CollaborativeRichText.js';
import './CollaborativeRichText.css';

function slot(client: number) {
  return String(1 + (client % 6));
}

const docIds = new WeakMap<Y.Doc, number>();
let nextDocId = 1;
function docKey(doc: Y.Doc): number {
  let id = docIds.get(doc);
  if (!id) {
    id = nextDocId++;
    docIds.set(doc, id);
  }
  return id;
}

function buildExtensions(doc: Y.Doc, awareness: Awareness, field: string) {
  return [
    Collaboration.configure({ document: doc, field }),
    Extension.create({
      name: 'draftCursors',
      addProseMirrorPlugins() {
        return [
          yCursorPlugin(awareness, {
            cursorBuilder(user, client) {
              const caret = document.createElement('span');
              caret.className = 'rich-peer-caret';
              caret.dataset.peer = slot(client);
              caret.setAttribute('aria-hidden', 'true');
              const label = document.createElement('span');
              label.textContent = user.name;
              caret.append(label);
              return caret;
            },
            selectionBuilder: (_user, client) => ({ class: 'rich-peer-selection', 'data-peer': slot(client) }),
          }),
        ];
      },
    }),
  ];
}

function connect(
  props: CollaborativeRichTextProps,
  changed: (state: DraftState) => void,
  readOnly: () => boolean,
  resume: DraftUnsent | undefined,
) {
  const field = props.field ?? 'body';
  const session = openDraft(props.endpoint ?? '', props.exchange, changed, { field, readOnly, resume });
  return { extensions: buildExtensions(session.doc, session.awareness, field), unsent: session.unsent, close: session.close };
}

function DraftView(props: {
  label: string;
  id?: string;
  placeholder?: string;
  describedBy?: string;
  className?: string;
  readOnly?: boolean;
  mentions?: CollaborativeRichTextProps['mentions'];
  pictures?: CollaborativeRichTextProps['pictures'];
  onProblem?: CollaborativeRichTextProps['onProblem'];
  onKey?: CollaborativeRichTextProps['onKey'];
  onPopupChange?: CollaborativeRichTextProps['onPopupChange'];
  review?: CollaborativeRichTextProps['review'];
  onAnchorComment?: CollaborativeRichTextProps['onAnchorComment'];
  bubbleMenu?: CollaborativeRichTextProps['bubbleMenu'];
  slashCommands?: CollaborativeRichTextProps['slashCommands'];
  showWordCount?: CollaborativeRichTextProps['showWordCount'];
  allowExport?: CollaborativeRichTextProps['allowExport'];
  onExportMarkdown?: CollaborativeRichTextProps['onExportMarkdown'];
  onValueChange?: (html: string) => void;
  state: DraftState;
  extensions?: ReturnType<typeof buildExtensions>;
  ready: boolean;
}) {
  const latest = useRef(props.onValueChange);
  latest.current = props.onValueChange;
  const { name, peers, status } = props.state;
  if (status === 'denied') return <p role="alert">{say('draftDenied')}</p>;
  const message = {
    connecting: say('draftConnecting'),
    saving: say('draftSaving'),
    synced: say('draftSynced'),
    offline: say('draftOffline'),
    rejected: say('draftRejected'),
  }[status];
  const locked = status === 'rejected' || Boolean(props.readOnly || props.state.readOnly);
  const canSuggestLocked = locked && Boolean(props.review?.canSuggest);
  const effectiveReview = props.review ? (locked ? { ...props.review, canEdit: false } : props.review) : undefined;
  return (
    <div className={`rich-field rich-shared ${props.className ?? ''}`}>
      <div className="rich-session">
        <span role="status" data-status={status}>
          {message}
        </span>
        {name && (
          <div className="rich-participants" role="list" aria-label={say('draftPeople')}>
            {peers.slice(0, 5).map((peer) => (
              <span role="listitem" key={peer.client} title={peer.name} data-peer={slot(peer.client)}>
                <bdi aria-hidden="true">{Array.from(peer.name.trim())[0]}</bdi>
                <span>{peer.name}</span>
              </span>
            ))}
            {peers.length > 5 && <span role="listitem">{say('draftOthers', { count: peers.length - 5 })}</span>}
          </div>
        )}
      </div>
      {props.extensions && props.ready && (
        <RichTextEditor
          shared={props.extensions}
          label={props.label}
          id={props.id}
          describedBy={props.describedBy}
          placeholder={props.placeholder}
          disabled={locked && !canSuggestLocked}
          mentions={props.mentions}
          pictures={props.pictures}
          onProblem={props.onProblem}
          onKey={props.onKey}
          onPopupChange={props.onPopupChange}
          review={effectiveReview}
          onAnchorComment={props.onAnchorComment}
          bubbleMenu={props.bubbleMenu}
          slashCommands={props.slashCommands}
          showWordCount={props.showWordCount}
          allowExport={props.allowExport}
          onExportMarkdown={props.onExportMarkdown}
          value=""
          onChange={(html) => latest.current?.(html)}
        />
      )}
    </div>
  );
}

function Draft(props: CollaborativeRichTextProps) {
  const latest = useRef(props);
  latest.current = props;
  const [session, setSession] = useState<ReturnType<typeof connect>>();
  const [state, setState] = useState<DraftState>({ status: 'connecting', peers: [] });
  const unsent = useRef<DraftUnsent | undefined>(undefined);
  useEffect(() => {
    // Keep the transport paired with its endpoint for the whole session, including leave.
    const next = connect(props, setState, () => latest.current.readOnly === true, unsent.current);
    setSession(next);
    return () => {
      // A page its `<Activity>` hides comes back to a new session, which sends what this one had not.
      unsent.current = next.unsent();
      next.close();
    };
  }, []);
  useEffect(() => {
    latest.current.onStatusChange?.(state.status);
  }, [state.status]);
  return (
    <DraftView
      label={props.label}
      id={props.id}
      placeholder={props.placeholder}
      describedBy={props.describedBy}
      className={props.className}
      readOnly={props.readOnly}
      mentions={props.mentions}
      pictures={props.pictures}
      onProblem={props.onProblem}
      onKey={props.onKey}
      onPopupChange={props.onPopupChange}
      review={props.review}
      onAnchorComment={props.onAnchorComment}
      bubbleMenu={props.bubbleMenu}
      slashCommands={props.slashCommands}
      showWordCount={props.showWordCount}
      allowExport={props.allowExport}
      onExportMarkdown={props.onExportMarkdown}
      onValueChange={props.onValueChange}
      state={state}
      extensions={session?.extensions}
      ready={Boolean(session && state.name)}
    />
  );
}

function SharedDraft(props: CollaborativeRichTextProps & { session: DraftSessionHandle }) {
  const { session, field = 'body' } = props;
  const latest = useRef(props.onStatusChange);
  latest.current = props.onStatusChange;
  const extensions = useMemo(() => buildExtensions(session.doc, session.awareness, field), [session.doc, session.awareness, field]);
  useEffect(() => {
    latest.current?.(session.state.status);
  }, [session.state.status]);
  const ready = Boolean(session.state.name || session.state.status === 'synced' || session.state.status === 'saving');
  return (
    <DraftView
      label={props.label}
      id={props.id}
      placeholder={props.placeholder}
      describedBy={props.describedBy}
      className={props.className}
      readOnly={Boolean(props.readOnly || session.readOnly)}
      mentions={props.mentions}
      pictures={props.pictures}
      onProblem={props.onProblem}
      onKey={props.onKey}
      onPopupChange={props.onPopupChange}
      review={props.review}
      onAnchorComment={props.onAnchorComment}
      bubbleMenu={props.bubbleMenu}
      slashCommands={props.slashCommands}
      showWordCount={props.showWordCount}
      allowExport={props.allowExport}
      onExportMarkdown={props.onExportMarkdown}
      onValueChange={props.onValueChange}
      state={session.state}
      extensions={extensions}
      ready={ready}
    />
  );
}

export function CollaborativeRichText(props: CollaborativeRichTextProps) {
  if (props.session) {
    return <SharedDraft key={`${docKey(props.session.doc)}:${props.field ?? 'body'}`} {...props} session={props.session} />;
  }
  return <Draft key={props.endpoint} {...props} />;
}
