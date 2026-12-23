/**
 * The rich text editor: Tiptap, loaded the first time a rich text value is
 * edited (RichTextField.tsx loads it through `onDemand`), so no first page
 * carries it.
 *
 * What it can write is what the server keeps (shared/richText.ts): bold,
 * italic, strike; three heading levels; bullet, numbered and task lists; a
 * link; a quote; inline code and a code block; a simple table; an @-mention
 * of someone from the App's people; a picture, kept as one of the record's
 * attachments. Markdown's shortcuts type them (`## `, `- `, `[ ] `, `**b**`,
 * `` `code` ``), and so do the usual keys (Mod-B, Mod-I, Mod-Shift-X, Mod-K
 * for a link). Pasted Word, Outlook or Google Docs markup is read into the
 * same few things and nothing else: the editor's schema has no place for a
 * style, a class or a font, and the conditional comments and Office tags
 * those programs wrap a paste in are taken out first.
 *
 * The toolbar is one quiet row that wraps at phone width: the marks and
 * lists as buttons, the text styles and the table's verbs in menus (UI SDK,
 * through DropMenu), the link in a line of its own under the row. The
 * mention list sits under the @, placed by UI SDK's popover.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { Extension } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import { useEditor, EditorContent, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import Mention from '@tiptap/extension-mention';
import Image from '@tiptap/extension-image';
import { Placeholder } from '@tiptap/extensions';
import { Popover, PopoverContent } from '@ui-sdk/react/popover';
import { Suggestion, type SuggestionKeyDownProps, type SuggestionProps } from '@tiptap/suggestion';
import { MENTION_QUERY_WORDS, richTextHref, richTextMarkdown, richTextPlain } from '@mistriwork/engine/shared/richText.js';
import { DropItem, DropMenu } from '@mistriwork/ui/DropMenu.js';
import { Icon } from './Icon.js';
import { say } from '../copy/forms/components/RichTextEditor.js';
import './RichTextEditor.css';
import { popupContainer } from '../shellHost.js';

/** Convert stored Mistri rich-text HTML into clean GFM Markdown. */
export function exportRichTextMarkdown(html: string): string {
  return richTextMarkdown(html);
}

const SLASH_PLUGIN_KEY = new PluginKey('richSlashCommands');

const CalloutAttribute = Extension.create({
  name: 'calloutAttribute',
  addGlobalAttributes() {
    return [
      {
        types: ['blockquote'],
        attributes: {
          callout: {
            default: null,
            parseHTML: (element: HTMLElement) => element.getAttribute('data-callout'),
            renderHTML: (attrs: { callout?: string | null }) => (attrs.callout ? { 'data-callout': attrs.callout } : {}),
          },
        },
      },
    ];
  },
});

interface SlashCommandItem {
  readonly id: string;
  readonly label: string;
  readonly keywords: readonly string[];
  readonly run: (editor: Editor) => void;
}

interface SlashState {
  readonly items: readonly SlashCommandItem[];
  readonly index: number;
  readonly box: () => DOMRect | null;
  readonly pick: (item: SlashCommandItem) => void;
}

interface SelectionBubble {
  readonly anchor: RichTextSelectionAnchor;
  readonly rect: DOMRect;
}

/** Stable text anchor describing a selected range in a rich-text document for host-owned proposals or comments. */
export interface RichTextSelectionAnchor {
  readonly from: number;
  readonly to: number;
  readonly quote: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly documentRevision?: string;
}

/** Host-supplied capability adapter separating direct editing from anchored change proposals and review. */
export interface RichTextReviewAdapter {
  /** Whether the active user may mutate document content directly (defaults to `!disabled`). */
  readonly canEdit?: boolean;
  /** Whether the active user may propose anchored text changes without mutating the document. */
  readonly canSuggest?: boolean;
  /** Whether the active user may accept or reject proposals (exposed as `data-can-review` for host styling/testing). */
  readonly canReview?: boolean;
  /** Optional host document revision attached to emitted selection anchors for conditional persistence. */
  readonly documentRevision?: string;
  /** Optional label for the selection bubble proposal trigger (defaults to "Suggest change"). */
  readonly suggestLabel?: string;
  /** Invoked when the user triggers a change proposal for the current selection anchor. */
  readonly onPropose?: (anchor: RichTextSelectionAnchor) => void;
  /** Invoked whenever the non-empty selection anchor changes or collapses (`null`). */
  readonly onSelectionAnchorChange?: (anchor: RichTextSelectionAnchor | null) => void;
}

/** Someone an @ can name: the handle stored, and the name shown in the list; a group (a team) is told as its members. */
export interface MentionPerson {
  id: string;
  label: string;
  /** The handle a person is told apart by in the list ("@morgan"), where the stored one is a word, not a key. */
  handle?: string;
  kind?: 'group';
}

export interface RichTextEditorProps {
  id?: string;
  value: string;
  /** The value as stored: '' where nothing is written. */
  onChange: (html: string) => void;
  label: string;
  describedBy?: string;
  invalid?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  placeholder?: string;
  /** Who an @ may name, by what was typed after it. Absent, an @ is a character. */
  mentions?: (query: string) => Promise<MentionPerson[]>;
  /** Keep a picture as an attachment: its stored address, or why not (thrown). Absent, no pictures. */
  pictures?: (file: File) => Promise<string>;
  /** A key the host handles first — Mod-Enter to save, Escape to cancel. True when it did. */
  onKey?: (event: KeyboardEvent) => boolean;
  /** Say a picture that could not be kept. */
  onProblem?: (message: string) => void;
  /** The @ or / list opening and closing: a host that cancels on Escape lets the list have it while it is open. */
  onPopupChange?: (open: boolean) => void;
  /** Optional Tiptap extensions (such as Collaboration / cursor plugins) supplied by a host or collaborative wrapper. */
  shared?: import('@tiptap/core').Extensions;
  /** Enable the `/` slash command block palette (default true). */
  slashCommands?: boolean;
  /** Enable the floating selection formatting bubble toolbar (default true). */
  bubbleMenu?: boolean;
  /** Optional handler invoked from the selection bubble toolbar to anchor a passage comment on selected text. */
  onAnchorComment?: (selection: { text: string; from: number; to: number }) => void;
  /** Optional host review adapter separating direct editing from anchored change proposals and review. */
  review?: RichTextReviewAdapter;
  /** Render live word and character counts below the document body. */
  showWordCount?: boolean;
  /** Render a Markdown export button in the footer bar. */
  allowExport?: boolean;
  /** Optional callback receiving exported GFM Markdown (defaults to copying to clipboard). */
  onExportMarkdown?: (markdown: string) => void;
}

function buildSelectionAnchor(editor: Editor, from: number, to: number, documentRevision?: string): RichTextSelectionAnchor | null {
  const quote = editor.state.doc.textBetween(from, to, ' ').trim();
  if (!quote) return null;
  const docSize = editor.state.doc.content.size;
  const prefix = editor.state.doc.textBetween(Math.max(0, from - 48), from, ' ');
  const suffix = editor.state.doc.textBetween(to, Math.min(docSize, to + 48), ' ');
  return documentRevision === undefined ? { from, to, quote, prefix, suffix } : { from, to, quote, prefix, suffix, documentRevision };
}

/* What Word, Outlook and Google Docs wrap a paste in, gone before the schema reads it: their
   conditional comments, Office's own tags, and Google's bold wrapper that is not bold. */
export function cleanPastedHtml(html: string): string {
  return html
    .replace(/<!--\[if[\s\S]*?<!\[endif\]-->/gi, '')
    .replace(/<!--[\s\S]*?-->/gi, '')
    .replace(/<\/?(?:o|w|m|v):[^>]*>/gi, '')
    .replace(/<(style|xml|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(?:meta|link)\b[^>]*>/gi, '')
    .replace(/<b\b[^>]*id="docs-internal-guid[^"]*"[^>]*>([\s\S]*)<\/b>/i, '$1');
}

/** The editor's value as stored: '' where there are no words and no picture. */
function stored(editor: Editor): string {
  /* The empty line the editor keeps after a closing list, table or code block is a place to type, not part of the value. */
  const html = editor.getHTML().replace(/(?:<p><\/p>)+$/, '');
  return richTextPlain(html) || /<(?:img|hr)\b/i.test(html) ? html : '';
}

interface Suggesting {
  items: MentionPerson[];
  index: number;
  box: () => DOMRect | null;
  pick: (person: MentionPerson) => void;
}

/* The suggestion plugin keeps its handlers from the first render; these refs are how it reaches the current ones. */
function useLatest<T>(value: T) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

function ToolButton({
  label,
  active,
  disabled,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`rich-tool${active ? ' is-active' : ''}`}
      title={label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      /* The editor keeps its selection: a mouse press on the toolbar does not take focus from it. */
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

export function RichTextEditor({
  id,
  value,
  onChange,
  label,
  describedBy,
  invalid,
  disabled = false,
  autoFocus,
  placeholder,
  mentions,
  pictures,
  onKey,
  onProblem,
  onPopupChange,
  shared,
  slashCommands = true,
  bubbleMenu = true,
  onAnchorComment,
  review,
  showWordCount = false,
  allowExport = false,
  onExportMarkdown,
}: RichTextEditorProps & { shared?: import('@tiptap/core').Extensions }) {
  const [suggesting, setSuggesting] = useState<Suggesting>();
  const [slashMenu, setSlashMenu] = useState<SlashState>();
  const [bubble, setBubble] = useState<SelectionBubble>();
  const [linking, setLinking] = useState<string>();
  const [linkProblem, setLinkProblem] = useState(false);
  const [adding, setAdding] = useState(0);
  const [exported, setExported] = useState(false);
  const [exportRefused, setExportRefused] = useState(false);
  const canEdit = !disabled && (review?.canEdit ?? true);
  const canSuggest = Boolean(review?.canSuggest && (review.onPropose || onAnchorComment));
  const canReview = Boolean(review?.canReview);
  const readOnlySuggest = !canEdit && canSuggest;
  const latest = useLatest({
    onChange,
    mentions,
    pictures,
    onKey,
    onProblem,
    suggesting,
    slashMenu,
    bubbleMenu,
    disabled,
    canEdit,
    canSuggest,
    review,
  });
  /* The last query whose people came back, and how many: a space is let into the query only while it still names someone. */
  const answered = useRef<{ query: string; count: number }>({ query: '', count: 1 });
  const root = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  /* The editor, for the paste and drop handlers it is configured with before it exists. */
  const editorRef = useRef<Editor | null>(null);
  /* What the editor itself says the value is, as it opened: it normalizes what it is given (<b> to <strong>,
     a bare task to a labelled one), so the stored string never matches its first reading. Until the person
     changes something, that reading is not an edit. */
  const opened = useRef<{ html: string; edited: boolean }>({ html: '', edited: false });
  const lastEmitted = useRef<string | undefined>(undefined);

  const addPictures = (editor: Editor, files: readonly File[], at?: number) => {
    const keep = latest.current.pictures;
    const images = files.filter((file) => file.type.startsWith('image/'));
    if (!keep || !images.length) return false;
    for (const file of images) {
      setAdding((n) => n + 1);
      keep(file)
        .then((src) => {
          const chain = editor.chain().focus();
          (at === undefined ? chain : chain.setTextSelection(at)).setImage({ src, alt: file.name }).run();
        })
        .catch((error: Error) => latest.current.onProblem?.(error.message))
        .finally(() => setAdding((n) => n - 1));
    }
    return true;
  };

  const slashItems = useMemo<readonly SlashCommandItem[]>(() => {
    const base: SlashCommandItem[] = [
      {
        id: 'h2',
        label: say('heading', { level: 2 }),
        keywords: ['heading', 'h2', 'title', 'section'],
        run: (ed) => ed.chain().focus().setHeading({ level: 2 }).run(),
      },
      {
        id: 'h3',
        label: say('heading', { level: 3 }),
        keywords: ['heading', 'h3', 'subtitle'],
        run: (ed) => ed.chain().focus().setHeading({ level: 3 }).run(),
      },
      {
        id: 'h4',
        label: say('heading', { level: 4 }),
        keywords: ['heading', 'h4', 'small'],
        run: (ed) => ed.chain().focus().setHeading({ level: 4 }).run(),
      },
      {
        id: 'bullet',
        label: say('bulletList'),
        keywords: ['bullet', 'list', 'ul'],
        run: (ed) => ed.chain().focus().toggleBulletList().run(),
      },
      {
        id: 'ordered',
        label: say('orderedList'),
        keywords: ['numbered', 'ordered', 'list', 'ol'],
        run: (ed) => ed.chain().focus().toggleOrderedList().run(),
      },
      {
        id: 'task',
        label: say('taskList'),
        keywords: ['checklist', 'todo', 'task'],
        run: (ed) => ed.chain().focus().toggleTaskList().run(),
      },
      { id: 'quote', label: say('quote'), keywords: ['quote', 'blockquote'], run: (ed) => ed.chain().focus().toggleBlockquote().run() },
      {
        id: 'callout',
        label: say('callout'),
        keywords: ['callout', 'note', 'info', 'tip', 'warning', 'box'],
        run: (ed) => ed.chain().focus().setBlockquote().updateAttributes('blockquote', { callout: 'info' }).run(),
      },
      {
        id: 'code',
        label: say('codeBlock'),
        keywords: ['code', 'block', 'snippet'],
        run: (ed) => ed.chain().focus().toggleCodeBlock().run(),
      },
      {
        id: 'table',
        label: say('tableInsert'),
        keywords: ['table', 'grid', 'rows', 'columns'],
        run: (ed) => ed.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
      },
      {
        id: 'divider',
        label: say('divider'),
        keywords: ['divider', 'hr', 'horizontal', 'rule', 'line'],
        run: (ed) => ed.chain().focus().setHorizontalRule().run(),
      },
    ];
    if (pictures) {
      base.push({
        id: 'image',
        label: say('picture'),
        keywords: ['image', 'picture', 'photo', 'upload'],
        run: () => fileInput.current?.click(),
      });
    }
    return base;
  }, [pictures]);
  const slashItemsRef = useLatest(slashItems);

  const slashExtension = useMemo(
    () =>
      slashCommands
        ? Extension.create({
            name: 'richSlashCommands',
            addProseMirrorPlugins() {
              const ed = this.editor;
              return [
                Suggestion({
                  editor: ed,
                  pluginKey: SLASH_PLUGIN_KEY,
                  char: '/',
                  startOfLine: false,
                  allowSpaces: false,
                  allow: ({ state, range }) => {
                    const $from = state.doc.resolve(range.from);
                    if ($from.parent.type.name === 'codeBlock') return false;
                    return !latest.current.disabled;
                  },
                  items: ({ query }) => {
                    const needle = query.trim().toLowerCase();
                    if (!needle) return [...slashItemsRef.current];
                    return slashItemsRef.current.filter(
                      (item) => item.label.toLowerCase().includes(needle) || item.keywords.some((k) => k.includes(needle)),
                    );
                  },
                  command: ({ editor: targetEditor, range, props }) => {
                    const item = props as SlashCommandItem;
                    targetEditor.chain().focus().deleteRange(range).run();
                    item.run(targetEditor);
                  },
                  render: () => {
                    const show = (props: SuggestionProps<SlashCommandItem>) => {
                      if (!props.items.length) {
                        setSlashMenu(undefined);
                        return;
                      }
                      setSlashMenu((was) => ({
                        items: props.items,
                        index: was && was.items.length === props.items.length ? Math.min(was.index, props.items.length - 1) : 0,
                        box: () => props.clientRect?.() ?? null,
                        pick: (item) => props.command(item),
                      }));
                    };
                    return {
                      onStart: show,
                      onUpdate: show,
                      onExit: () => setSlashMenu(undefined),
                      onKeyDown: ({ event }: SuggestionKeyDownProps) => {
                        const now = latest.current.slashMenu;
                        if (!now || !now.items.length) return event.key === 'Escape' ? (setSlashMenu(undefined), true) : false;
                        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                          const step = event.key === 'ArrowDown' ? 1 : -1;
                          setSlashMenu({ ...now, index: (now.index + step + now.items.length) % now.items.length });
                          return true;
                        }
                        if (event.key === 'Enter' || event.key === 'Tab') {
                          now.pick(now.items[now.index]!);
                          return true;
                        }
                        if (event.key === 'Escape') {
                          setSlashMenu(undefined);
                          return true;
                        }
                        return false;
                      },
                    };
                  },
                }),
              ];
            },
          })
        : null,
    [slashCommands],
  );

  const editor: Editor | null = useEditor({
    immediatelyRender: true,
    shouldRerenderOnTransaction: true,
    editable: canEdit,
    autofocus: autoFocus ? 'end' : false,
    content: shared ? undefined : value || '',
    extensions: [
      ...(shared ?? []),
      StarterKit.configure({
        ...(shared ? { undoRedo: false as const } : {}),
        heading: { levels: [2, 3, 4] },
        horizontalRule: {},
        link: {
          openOnClick: false,
          autolink: true,
          defaultProtocol: 'https',
          protocols: ['mailto'],
          isAllowedUri: (url) => richTextHref(url) !== undefined,
          HTMLAttributes: { rel: 'noopener noreferrer', target: '_blank' },
        },
      }),
      CalloutAttribute,
      TaskList,
      TaskItem.configure({ nested: true }),
      Table.configure({ resizable: true }),
      TableRow,
      TableHeader,
      TableCell,
      Image.configure({ inline: false, allowBase64: false }),
      ...(placeholder ? [Placeholder.configure({ placeholder })] : []),
      ...(slashExtension ? [slashExtension] : []),
      ...(mentions
        ? [
            Mention.extend({
              /* A group is kept as `data-kind="group"` (shared/richText.ts), and the words drawn are the name
                 picked, read back from the span: the stored handle is what a notice finds, never the words. */
              addAttributes() {
                return {
                  ...this.parent?.(),
                  kind: {
                    default: null,
                    parseHTML: (element: HTMLElement) => (element.getAttribute('data-kind') === 'group' ? 'group' : null),
                    renderHTML: () => ({}),
                  },
                  label: {
                    default: null,
                    parseHTML: (element: HTMLElement) => (element.textContent ?? '').replace(/^@/, '') || null,
                    renderHTML: () => ({}),
                  },
                };
              },
            }).configure({
              /* Stored as its handle (`data-id`), which the server's mention reader and `notify` rules find. */
              renderText: ({ node }) => `@${node.attrs.label ?? node.attrs.id}`,
              renderHTML: ({ node }) => [
                'span',
                { 'data-type': 'mention', 'data-id': node.attrs.id, ...(node.attrs.kind === 'group' ? { 'data-kind': 'group' } : {}) },
                `@${node.attrs.label ?? node.attrs.id}`,
              ],
              suggestion: {
                /* A name has a space in it: "@Morgan Tr" narrows two Morgans. The list stays open across one while
                   it has matches, and closes at a second space in a row, at a space after the words the lookup
                   reads, or once what was typed names nobody — so a sentence after an @ that matched no one is
                   never searched. */
                allowSpaces: true,
                allow: ({ state, range }) => {
                  // Where a mention may stand, as the extension's own rule says.
                  if (!state.doc.resolve(range.from).parent.type.contentMatch.matchType(state.schema.nodes.mention)) return false;
                  const query = state.doc.textBetween(range.from + 1, range.to);
                  if (!/\s/.test(query)) return true;
                  if (/^\s|\s\s/.test(query) || query.trim().split(/\s+/).length + (/\s$/.test(query) ? 1 : 0) > MENTION_QUERY_WORDS)
                    return false;
                  const last = answered.current;
                  return last.count > 0 || !query.startsWith(last.query);
                },
                items: async ({ query }) => {
                  try {
                    return ((await latest.current.mentions?.(query)) ?? []).slice(0, 8);
                  } catch {
                    return [];
                  }
                },
                render: () => {
                  const show = (props: SuggestionProps<MentionPerson>) => {
                    if (!props.loading) answered.current = { query: props.query, count: props.items.length };
                    // A name with a space that matches no one is not a name: the list goes, and the next key ends it.
                    if (!props.loading && !props.items.length && /\s/.test(props.query)) return setSuggesting(undefined);
                    setSuggesting((was) => ({
                      items: props.items,
                      index: was && was.items === props.items ? was.index : 0,
                      box: () => props.clientRect?.() ?? null,
                      pick: (person) => props.command({ id: person.id, label: person.label, kind: person.kind ?? null }),
                    }));
                  };
                  return {
                    onStart: show,
                    onUpdate: show,
                    onExit: () => setSuggesting(undefined),
                    onKeyDown: ({ event }: SuggestionKeyDownProps) => {
                      const now = latest.current.suggesting;
                      if (!now || !now.items.length) return event.key === 'Escape' ? (setSuggesting(undefined), true) : false;
                      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                        const step = event.key === 'ArrowDown' ? 1 : -1;
                        setSuggesting({ ...now, index: (now.index + step + now.items.length) % now.items.length });
                        return true;
                      }
                      if (event.key === 'Enter' || event.key === 'Tab') {
                        now.pick(now.items[now.index]);
                        return true;
                      }
                      if (event.key === 'Escape') {
                        setSuggesting(undefined);
                        return true;
                      }
                      return false;
                    },
                  };
                },
              },
            }),
          ]
        : []),
    ],
    editorProps: {
      attributes: {
        class: 'rich-text rich-text-editable',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': label,
        ...(id ? { id } : {}),
        ...(describedBy ? { 'aria-describedby': describedBy } : {}),
        ...(invalid ? { 'aria-invalid': 'true' } : {}),
      },
      transformPastedHTML: cleanPastedHtml,
      handleKeyDown: (_view, event) => latest.current.onKey?.(event) ?? false,
      handlePaste: (_view, event): boolean => {
        if (!latest.current.canEdit) return false;
        const files = [...(event.clipboardData?.files ?? [])];
        return files.length > 0 && editorRef.current ? addPictures(editorRef.current, files) : false;
      },
      handleDrop: (view, event): boolean => {
        if (!latest.current.canEdit) return false;
        const files = [...((event as DragEvent).dataTransfer?.files ?? [])];
        if (!files.length || !editorRef.current) return false;
        const at = view.posAtCoords({ left: (event as DragEvent).clientX, top: (event as DragEvent).clientY })?.pos;
        return addPictures(editorRef.current, files, at);
      },
    },
    onCreate: ({ editor }) => {
      const initial = stored(editor);
      opened.current = { html: initial, edited: false };
      lastEmitted.current = initial;
      if (shared) latest.current.onChange(initial);
    },
    onUpdate: ({ editor }) => {
      const html = stored(editor);
      if (!opened.current.edited && html === opened.current.html) return;
      opened.current.edited = true;
      lastEmitted.current = html;
      latest.current.onChange(html);
    },
    onSelectionUpdate: ({ editor }) => {
      const current = latest.current;
      const { from, to, empty } = editor.state.selection;
      const anchor = empty || from >= to ? null : buildSelectionAnchor(editor, from, to, current.review?.documentRevision);
      current.review?.onSelectionAnchorChange?.(anchor);
      const allowBubble = (current.canEdit && current.bubbleMenu) || (current.canSuggest && current.bubbleMenu !== false);
      if (!anchor || !allowBubble) {
        setBubble(undefined);
        return;
      }
      try {
        const start = editor.view.coordsAtPos(from);
        const end = editor.view.coordsAtPos(to);
        const left = Math.min(start.left, end.left);
        const top = Math.min(start.top, end.top);
        const right = Math.max(start.right, end.right);
        const bottom = Math.max(start.bottom, end.bottom);
        setBubble({
          anchor,
          rect: new DOMRect(left, top, Math.max(1, right - left), Math.max(1, bottom - top)),
        });
      } catch {
        const fallback = editor.view.dom.getBoundingClientRect();
        setBubble({ anchor, rect: fallback });
      }
    },
    onBlur: ({ event }) => {
      if (event.relatedTarget instanceof Element && event.relatedTarget.closest('.rich-bubble')) return;
      setBubble(undefined);
    },
  });
  editorRef.current = editor;
  const listOpen = Boolean(suggesting || slashMenu);
  useEffect(() => {
    onPopupChange?.(listOpen);
  }, [listOpen]);

  /* A value set from outside — a form reset, a reply sent — replaces what is written; one the editor wrote is already here. */
  useEffect(() => {
    if (shared || !editor || value === lastEmitted.current) return;
    if (value === stored(editor)) {
      lastEmitted.current = value;
      return;
    }
    editor.commands.setContent(value || '', { emitUpdate: false });
    const next = stored(editor);
    opened.current = { html: next, edited: false };
    lastEmitted.current = next;
  }, [editor, value, shared]);
  useEffect(() => {
    if (!editor) return;
    editor.setEditable(canEdit);
    if (!canEdit) editor.view.dom.setAttribute('aria-readonly', 'true');
    else editor.view.dom.removeAttribute('aria-readonly');
  }, [editor, canEdit]);

  if (!editor) return null;
  const run = (go: (chain: ReturnType<Editor['chain']>) => ReturnType<Editor['chain']>) => () => go(editor.chain().focus()).run();
  const style = editor.isActive('heading', { level: 2 })
    ? say('heading', { level: 2 })
    : editor.isActive('heading', { level: 3 })
      ? say('heading', { level: 3 })
      : editor.isActive('heading', { level: 4 })
        ? say('heading', { level: 4 })
        : editor.isActive('codeBlock')
          ? say('codeBlock')
          : say('paragraph');
  const inTable = editor.isActive('table');
  const applyLink = () => {
    const address = (linking ?? '').trim();
    if (!address) {
      editor.chain().focus().extendMarkRange('link').unsetLink().run();
      setLinking(undefined);
      return;
    }
    if (!richTextHref(address)) {
      setLinkProblem(true);
      return;
    }
    editor.chain().focus().extendMarkRange('link').setLink({ href: address }).run();
    setLinking(undefined);
  };
  const openLink = () => {
    setLinkProblem(false);
    setLinking(editor.getAttributes('link').href ?? '');
  };

  const showToolbar = review?.canEdit !== false;
  const rootClass = `rich-editor${disabled ? ' is-disabled' : ''}${readOnlySuggest ? ' is-review-only' : ''}`;

  return (
    <div
      ref={root}
      className={rootClass}
      data-invalid={invalid ? '' : undefined}
      data-can-edit={review ? String(canEdit) : undefined}
      data-can-suggest={review ? String(canSuggest) : undefined}
      data-can-review={review ? String(canReview) : undefined}
    >
      {showToolbar && (
        <div className="rich-toolbar" role="toolbar" aria-label={say('formatting', { label })}>
          <ToolButton label={say('bold')} active={editor.isActive('bold')} disabled={disabled} onClick={run((c) => c.toggleBold())}>
            <strong>{say('boldMark')}</strong>
          </ToolButton>
          <ToolButton label={say('italic')} active={editor.isActive('italic')} disabled={disabled} onClick={run((c) => c.toggleItalic())}>
            <em>{say('italicMark')}</em>
          </ToolButton>
          <ToolButton label={say('strike')} active={editor.isActive('strike')} disabled={disabled} onClick={run((c) => c.toggleStrike())}>
            <s>{say('strikeMark')}</s>
          </ToolButton>
          <span className="rich-tool-gap" aria-hidden="true" />
          <DropMenu
            className="rich-tool-menu"
            triggerClassName="rich-tool rich-tool-wide"
            triggerTitle={say('textStyle')}
            triggerLabel={`${say('textStyle')}: ${style}`}
            disabled={disabled}
            label={
              <>
                {style}
                <Icon name="caret-down" size={12} className="rich-tool-caret" />
              </>
            }
            popupClassName="page-actions-popup rich-menu"
            align="start"
          >
            <DropItem className="page-actions-item" onClick={run((c) => c.setParagraph())}>
              {say('paragraph')}
            </DropItem>
            {([2, 3, 4] as const).map((level) => (
              <DropItem key={level} className={`page-actions-item rich-menu-h${level}`} onClick={run((c) => c.setHeading({ level }))}>
                {say('heading', { level })}
              </DropItem>
            ))}
            <DropItem className="page-actions-item" onClick={run((c) => c.toggleBlockquote())}>
              {say('quote')}
            </DropItem>
            <DropItem
              className="page-actions-item"
              onClick={run((c) => c.setBlockquote().updateAttributes('blockquote', { callout: 'info' }))}
            >
              {say('callout')}
            </DropItem>
            <DropItem className="page-actions-item" onClick={run((c) => c.toggleCodeBlock())}>
              {say('codeBlock')}
            </DropItem>
            <DropItem className="page-actions-item" onClick={run((c) => c.setHorizontalRule())}>
              {say('divider')}
            </DropItem>
          </DropMenu>
          <span className="rich-tool-gap" aria-hidden="true" />
          <ToolButton
            label={say('bulletList')}
            active={editor.isActive('bulletList')}
            disabled={disabled}
            onClick={run((c) => c.toggleBulletList())}
          >
            •≡
          </ToolButton>
          <ToolButton
            label={say('orderedList')}
            active={editor.isActive('orderedList')}
            disabled={disabled}
            onClick={run((c) => c.toggleOrderedList())}
          >
            1≡
          </ToolButton>
          <ToolButton
            label={say('taskList')}
            active={editor.isActive('taskList')}
            disabled={disabled}
            onClick={run((c) => c.toggleTaskList())}
          >
            ☑
          </ToolButton>
          <span className="rich-tool-gap" aria-hidden="true" />
          <ToolButton label={say('link')} active={editor.isActive('link')} disabled={disabled} onClick={openLink}>
            ↗
          </ToolButton>
          <ToolButton label={say('inlineCode')} active={editor.isActive('code')} disabled={disabled} onClick={run((c) => c.toggleCode())}>
            {'</>'}
          </ToolButton>
          <DropMenu
            className="rich-tool-menu"
            triggerClassName="rich-tool"
            triggerTitle={say('table')}
            triggerLabel={say('table')}
            disabled={disabled}
            label="⊞"
            popupClassName="page-actions-popup rich-menu"
            align="start"
          >
            <DropItem
              className="page-actions-item"
              disabled={inTable}
              onClick={run((c) => c.insertTable({ rows: 3, cols: 3, withHeaderRow: true }))}
            >
              {say('tableInsert')}
            </DropItem>
            <DropItem className="page-actions-item" disabled={!inTable} onClick={run((c) => c.addRowBefore())}>
              {say('tableRowBefore')}
            </DropItem>
            <DropItem className="page-actions-item" disabled={!inTable} onClick={run((c) => c.addRowAfter())}>
              {say('tableRowAfter')}
            </DropItem>
            <DropItem className="page-actions-item" disabled={!inTable} onClick={run((c) => c.addColumnBefore())}>
              {say('tableColumnBefore')}
            </DropItem>
            <DropItem className="page-actions-item" disabled={!inTable} onClick={run((c) => c.addColumnAfter())}>
              {say('tableColumnAfter')}
            </DropItem>
            <DropItem className="page-actions-item" disabled={!inTable} onClick={run((c) => c.mergeCells())}>
              {say('tableMergeCells')}
            </DropItem>
            <DropItem className="page-actions-item" disabled={!inTable} onClick={run((c) => c.splitCell())}>
              {say('tableSplitCell')}
            </DropItem>
            <DropItem className="page-actions-item" disabled={!inTable} onClick={run((c) => c.toggleHeaderRow())}>
              {say('tableToggleHeader')}
            </DropItem>
            <DropItem className="page-actions-item" disabled={!inTable} onClick={run((c) => c.deleteRow())}>
              {say('tableRowDelete')}
            </DropItem>
            <DropItem className="page-actions-item" disabled={!inTable} onClick={run((c) => c.deleteColumn())}>
              {say('tableColumnDelete')}
            </DropItem>
            <DropItem className="page-actions-item" disabled={!inTable} onClick={run((c) => c.deleteTable())}>
              {say('tableDelete')}
            </DropItem>
          </DropMenu>
          {pictures && (
            <>
              <ToolButton
                label={adding ? say('pictureAdding') : say('picture')}
                disabled={disabled}
                onClick={() => fileInput.current?.click()}
              >
                ▣
              </ToolButton>
              <input
                ref={fileInput}
                type="file"
                accept="image/*"
                hidden
                onChange={(event) => {
                  const files = [...(event.target.files ?? [])];
                  event.target.value = '';
                  addPictures(editor, files);
                }}
              />
            </>
          )}
        </div>
      )}
      {canEdit && linking !== undefined && (
        <div className="rich-link-bar">
          <input
            data-slot="input"
            type="url"
            autoFocus
            aria-label={say('linkAddress')}
            aria-invalid={linkProblem || undefined}
            placeholder={say('linkPlaceholder')}
            value={linking}
            onChange={(event) => {
              setLinking(event.target.value);
              setLinkProblem(false);
            }}
            onKeyDown={(event: ReactKeyboardEvent<HTMLInputElement>) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                applyLink();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setLinking(undefined);
                editor.commands.focus();
              }
            }}
          />
          <button type="button" className="rich-tool rich-tool-wide" onClick={applyLink}>
            {say('linkApply')}
          </button>
          {editor.isActive('link') && (
            <button
              type="button"
              className="rich-tool rich-tool-wide"
              onClick={() => {
                editor.chain().focus().extendMarkRange('link').unsetLink().run();
                setLinking(undefined);
              }}
            >
              {say('linkRemove')}
            </button>
          )}
          {linkProblem && (
            <span className="insert-missing" role="alert">
              {say('linkInvalid')}
            </span>
          )}
        </div>
      )}
      <EditorContent
        editor={editor}
        className="rich-editor-body"
        onKeyDown={(event) => {
          /* Mod-K: the link line, as in every editor. */
          if (canEdit && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
            event.preventDefault();
            openLink();
          }
        }}
      />
      {(showWordCount || allowExport) &&
        (() => {
          const plain = richTextPlain(editor.getHTML());
          const words = plain ? plain.trim().split(/\s+/).filter(Boolean).length : 0;
          const chars = plain.length;
          return (
            <div className="rich-footer">
              {showWordCount ? (
                <span className="rich-footer-counts" role="status" aria-live="polite">
                  <span>{say('wordCount', { count: words })}</span>
                  <span aria-hidden="true">·</span>
                  <span>{say('charCount', { count: chars })}</span>
                </span>
              ) : (
                <span />
              )}
              {exportRefused && <span role="alert">{say('common.theBrowserRefusedClipboard')}</span>}
              {allowExport && (
                <button
                  type="button"
                  className="rich-tool rich-tool-wide"
                  onClick={() => {
                    const md = exportRichTextMarkdown(stored(editor));
                    const done = () => {
                      setExported(true);
                      setTimeout(() => setExported(false), 1800);
                    };
                    if (onExportMarkdown) {
                      onExportMarkdown(md);
                      done();
                      return;
                    }
                    setExportRefused(false);
                    // Said only once the clipboard has it: a browser can refuse.
                    Promise.resolve()
                      .then(() => navigator.clipboard.writeText(md))
                      .then(done, () => setExportRefused(true));
                  }}
                >
                  {exported ? say('copiedMarkdown') : say('exportMarkdown')}
                </button>
              )}
            </div>
          );
        })()}
      {suggesting && (
        <MentionList
          suggesting={suggesting}
          container={root.current?.closest<HTMLElement>('dialog, [role="dialog"]') ?? popupContainer() ?? null}
          onPick={(person) => suggesting.pick(person)}
        />
      )}
      {slashMenu && !suggesting && (
        <SlashCommandList
          slash={slashMenu}
          container={root.current?.closest<HTMLElement>('dialog, [role="dialog"]') ?? popupContainer() ?? null}
        />
      )}
      {bubble && (canEdit || canSuggest) && !suggesting && !slashMenu && linking === undefined && (
        <SelectionBubbleToolbar
          editor={editor}
          bubble={bubble}
          container={root.current?.closest<HTMLElement>('dialog, [role="dialog"]') ?? popupContainer() ?? null}
          canEdit={canEdit}
          canSuggest={canSuggest}
          suggestLabel={review?.suggestLabel}
          onPropose={review?.onPropose}
          onLink={openLink}
          onAnchorComment={onAnchorComment}
        />
      )}
    </div>
  );
}

function SlashCommandList({ slash, container }: { slash: SlashState; container: HTMLElement | null }) {
  const anchor = { getBoundingClientRect: () => slash.box() ?? new DOMRect() };
  return (
    <Popover open modal={false} dismissible={false}>
      <PopoverContent
        render={(part) => <div {...part} role="presentation" aria-labelledby={undefined} />}
        className="rich-mentions rich-slash"
        anchor={anchor}
        side="bottom"
        align="start"
        sideOffset={4}
        collisionPadding={8}
        container={container}
        initialFocus="none"
        finalFocus="none"
      >
        <div role="listbox" aria-label={say('insertBlock')}>
          {slash.items.map((item, index) => (
            <div
              key={item.id}
              role="option"
              aria-selected={index === slash.index}
              className={`rich-mention-option${index === slash.index ? ' is-active' : ''}`}
              onMouseDown={(event) => {
                event.preventDefault();
                slash.pick(item);
              }}
            >
              <span>{item.label}</span>
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function SelectionBubbleToolbar({
  editor,
  bubble,
  container,
  canEdit,
  canSuggest,
  suggestLabel,
  onPropose,
  onLink,
  onAnchorComment,
}: {
  editor: Editor;
  bubble: SelectionBubble;
  container: HTMLElement | null;
  canEdit: boolean;
  canSuggest: boolean;
  suggestLabel?: string;
  onPropose?: (anchor: RichTextSelectionAnchor) => void;
  onLink: () => void;
  onAnchorComment?: (selection: { text: string; from: number; to: number }) => void;
}) {
  const anchor = { getBoundingClientRect: () => bubble.rect };
  const proposeText = suggestLabel ?? say('suggestChange');
  return (
    <Popover open modal={false} dismissible={false}>
      <PopoverContent
        render={(part) => <div {...part} role="toolbar" aria-label={canEdit ? say('selectionFormatting') : say('reviewSelection')} />}
        className="rich-bubble"
        anchor={anchor}
        side="top"
        align="center"
        sideOffset={6}
        collisionPadding={8}
        container={container}
        initialFocus="none"
        finalFocus="none"
      >
        {canEdit && (
          <>
            <ToolButton label={say('bold')} active={editor.isActive('bold')} onClick={() => editor.chain().focus().toggleBold().run()}>
              <strong>{say('boldMark')}</strong>
            </ToolButton>
            <ToolButton
              label={say('italic')}
              active={editor.isActive('italic')}
              onClick={() => editor.chain().focus().toggleItalic().run()}
            >
              <em>{say('italicMark')}</em>
            </ToolButton>
            <ToolButton
              label={say('inlineCode')}
              active={editor.isActive('code')}
              onClick={() => editor.chain().focus().toggleCode().run()}
            >
              {'</>'}
            </ToolButton>
            <ToolButton label={say('link')} active={editor.isActive('link')} onClick={onLink}>
              ↗
            </ToolButton>
          </>
        )}
        {canSuggest && onPropose && (
          <ToolButton label={proposeText} onClick={() => onPropose(bubble.anchor)}>
            {proposeText}
          </ToolButton>
        )}
        {onAnchorComment && (
          <ToolButton
            label={say('commentOnSelection')}
            onClick={() => onAnchorComment({ text: bubble.anchor.quote, from: bubble.anchor.from, to: bubble.anchor.to })}
          >
            {say('comment')}
          </ToolButton>
        )}
      </PopoverContent>
    </Popover>
  );
}

/* The people an @ may name, under the @: a listbox the editor drives by key (the focus stays in the text). */
function MentionList({
  suggesting,
  container,
  onPick,
}: {
  suggesting: Suggesting;
  container: HTMLElement | null;
  onPick: (person: MentionPerson) => void;
}) {
  /* Where the @ stands, as the window measures it. UI SDK places the list in the same measure and works out the
     density zoom for itself from the list's own box, so nothing is divided out here. */
  const anchor = { getBoundingClientRect: () => suggesting.box() ?? new DOMRect() };
  return (
    <Popover open modal={false} dismissible={false}>
      <PopoverContent
        /* A popover's panel says it is a dialog named by its trigger. This one has no trigger and takes no focus:
           it holds the listbox the editor drives, and the panel itself is nothing to a reader. */
        render={(part) => <div {...part} role="presentation" aria-labelledby={undefined} />}
        className="rich-mentions"
        anchor={anchor}
        side="bottom"
        align="start"
        sideOffset={4}
        collisionPadding={8}
        container={container}
        initialFocus="none"
        finalFocus="none"
      >
        <div role="listbox" aria-label={say('people')}>
          {suggesting.items.length ? (
            suggesting.items.map((person, index) => (
              <div
                key={`${person.kind ?? 'person'}:${person.id}`}
                role="option"
                aria-selected={index === suggesting.index}
                className={`rich-mention-option${index === suggesting.index ? ' is-active' : ''}`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  onPick(person);
                }}
              >
                <span>{person.label}</span>
                {/* A team tells everyone in it: it says so, in words, where a person shows their handle. */}
                {person.kind === 'group' ? (
                  <span className="rich-mention-kind">{say('group')}</span>
                ) : (
                  person.handle && <span className="rich-mention-handle">@{person.handle}</span>
                )}
              </div>
            ))
          ) : (
            <div className="rich-mention-none">{say('noPeople')}</div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
