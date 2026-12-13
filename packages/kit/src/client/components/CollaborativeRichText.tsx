/** A shared draft owns its document. Stored HTML is output only, never a replacement for peer edits. */
import { useEffect, useRef, useState } from 'react';
import { Extension } from '@tiptap/core';
import { Collaboration } from '@tiptap/extension-collaboration';
import { yCursorPlugin } from '@tiptap/y-tiptap';
import { RichTextEditor } from './RichTextEditor.js';
import { openDraft, type CollaborativeRichTextProps, type DraftState } from './richTextSession.js';
import { say } from '../copy/forms/components/CollaborativeRichText.js';
import './CollaborativeRichText.css';

function slot(client: number) {
  return String(1 + (client % 6));
}

function connect(props: CollaborativeRichTextProps, changed: (state: DraftState) => void) {
  const session = openDraft(props.endpoint, props.exchange, changed);
  const extensions = [
    Collaboration.configure({ document: session.doc, field: 'body' }),
    Extension.create({
      name: 'draftCursors',
      addProseMirrorPlugins() {
        return [
          yCursorPlugin(session.awareness, {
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
  return { extensions, close: session.close };
}

function Draft(props: CollaborativeRichTextProps) {
  const latest = useRef(props);
  latest.current = props;
  const [session, setSession] = useState<ReturnType<typeof connect>>();
  const [state, setState] = useState<DraftState>({ status: 'connecting', peers: [] });
  useEffect(() => {
    // Keep the transport paired with its endpoint for the whole session, including leave.
    const next = connect(props, setState);
    setSession(next);
    return next.close;
  }, []);
  useEffect(() => {
    latest.current.onStatusChange?.(state.status);
  }, [state.status]);
  const { name, peers, status } = state;
  if (status === 'denied') return <p role="alert">{say('draftDenied')}</p>;
  const message = {
    connecting: say('draftConnecting'),
    saving: say('draftSaving'),
    synced: say('draftSynced'),
    offline: say('draftOffline'),
    rejected: say('draftRejected'),
  }[status];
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
      {session && name && (
        <RichTextEditor
          shared={session.extensions}
          label={props.label}
          id={props.id}
          describedBy={props.describedBy}
          placeholder={props.placeholder}
          disabled={status === 'rejected'}
          value=""
          onChange={(html) => latest.current.onValueChange?.(html)}
        />
      )}
    </div>
  );
}

export function CollaborativeRichText(props: CollaborativeRichTextProps) {
  return <Draft key={props.endpoint} {...props} />;
}
