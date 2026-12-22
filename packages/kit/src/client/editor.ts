/** Standalone browser-safe rich-text and collaborative editing entry point for host applications. */
import './editor.css';

export {
  RichTextEditor,
  cleanPastedHtml,
  type RichTextEditorProps,
  type RichTextReviewAdapter,
  type RichTextSelectionAnchor,
} from './components/RichTextEditor.js';
export { CollaborativeRichText } from './components/CollaborativeRichText.js';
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
