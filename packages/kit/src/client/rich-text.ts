/** Lightweight browser-safe rich-text editor entry point with zero Yjs / collaboration runtime dependency. */
import './components/RichTextEditor.css';

export {
  RichTextEditor,
  cleanPastedHtml,
  type RichTextEditorProps,
  type RichTextReviewAdapter,
  type RichTextSelectionAnchor,
} from './components/RichTextEditor.js';
