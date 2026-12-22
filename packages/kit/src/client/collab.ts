/** Standalone browser-safe collaborative Yjs rich-text editor and draft session hook entry point. */
import './components/RichTextEditor.css';
import './components/CollaborativeRichText.css';

export { CollaborativeRichText } from './components/CollaborativeRichText.js';
export type { RichTextReviewAdapter, RichTextSelectionAnchor } from './components/RichTextEditor.js';
export {
  openDraft,
  type CollaborativeRichTextProps,
  type DraftExchange,
  type DraftParticipant,
  type DraftSession,
  type DraftSessionHandle,
  type DraftState,
  type DraftStatus,
} from './components/richTextSession.js';
export { useDraftSession, type UseDraftSessionOptions } from './components/useDraftSession.js';
