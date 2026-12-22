/* The agent message composer, draft controls, attachments and slash command selection. */
import { useState, useEffect, useMemo, useRef, type ReactNode, type KeyboardEvent } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { TextArea } from '@mistriwork/ui/TextArea.js';
import { Chip } from '@mistriwork/ui/primitives/actions.js';
import type { AgentSessionCapabilities } from './sessionControls.js';
import type { ContextItem } from './contextPicker.js';
import type { CommandPaletteItem } from './shell.js';

/* ============================================================================
 * 2. <AgentComposer>
 * ========================================================================== */

export interface ComposerAttachment {
  readonly id: string;
  readonly label: string;
  readonly path?: string;
  readonly range?: string;
  readonly text?: string;
}

export interface ComposerSlashCommand {
  readonly name: string;
  readonly description?: string;
  readonly category?: string;
  readonly shortcut?: string;
  /** Text inserted when selected (defaults to `/${name} `). */
  readonly insertText?: string;
}

interface ActiveMentionQuery {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

/** Extract an active `@query` mention token immediately preceding `cursor` (or end of string). */
function detectMentionAtCursor(text: string, cursor?: number): ActiveMentionQuery | null {
  const caret = cursor === undefined ? text.length : Math.max(0, Math.min(text.length, cursor));
  const before = text.slice(0, caret);
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const full = match[0];
  const atOffset = full.lastIndexOf('@');
  return {
    start: match.index + atOffset,
    end: caret,
    query: match[1] ?? '',
  };
}

export interface AgentComposerProps {
  readonly variant?: 'framed' | 'integrated' | 'borderless';
  readonly toolbar?: ReactNode;
  readonly footer?: ReactNode;
  readonly draftStatus?: ReactNode;
  readonly error?: ReactNode;
  /** Review and resume dispatch only through onSubmit. The default uses the run state. */
  readonly action?: 'review' | 'resume' | 'readOnly';
  readonly capabilities?: AgentSessionCapabilities;
  readonly pendingDecision?: boolean;
  readonly steerLabel?: string;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly onSubmit?: (value: string) => void | Promise<void>;
  /** Opt in to Enter to send/queue and Mod+Enter to steer. Resolve true to clear the unchanged draft. */
  readonly onIntent?: (request: {
    readonly intent: 'send' | 'queue' | 'steer';
    readonly value: string;
    readonly attachments: readonly ComposerAttachment[];
  }) => boolean | Promise<boolean>;
  readonly running?: boolean;
  readonly submitDisabled?: boolean;
  readonly queueLabel?: string;
  /** Call preventDefault to accept a suggestion before composer shortcuts. */
  readonly onComposerKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly label?: string;
  readonly placeholder?: string;
  readonly submitLabel?: string;
  readonly stopLabel?: string;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly rows?: number;
  readonly onStop?: () => void;
  readonly slots?: ReactNode;
  /** Optional context chips attached to the prompt (e.g. code snippets from Pierre "Add to chat"). */
  readonly attachments?: readonly ComposerAttachment[];
  readonly onRemoveAttachment?: (id: string) => void;
  /** Optional callback invoked when an inline `@mention` attaches a context item as a chip. */
  readonly onAddAttachment?: (attachment: ComposerAttachment) => void;
  /** Invoked when the user pastes images, PDFs, or other files into the composer. */
  readonly onPasteFiles?: (files: readonly File[]) => void;
  /** Invoked when the user drops images, PDFs, or other files onto the composer. */
  readonly onDropFiles?: (files: readonly File[]) => void;
  /** Optional `<ContextPicker>` items searchable inline by typing `@query`. */
  readonly contextItems?: readonly ContextItem[];
  readonly onSelectContextItem?: (item: ContextItem) => void;
  /** Optional slash-command suggestions shown when the prompt starts with `/`. */
  readonly slashCommands?: readonly ComposerSlashCommand[];
  readonly onSelectSlashCommand?: (command: ComposerSlashCommand) => void;
  /** Optional `<CommandPalette>` items also surfaced in the inline `/` trigger menu. */
  readonly commandPaletteItems?: readonly CommandPaletteItem[];
  readonly onSelectCommandPaletteItem?: (item: CommandPaletteItem) => void;
  readonly className?: string;
}

export function AgentComposer({
  value,
  variant,
  toolbar,
  footer,
  draftStatus,
  error,
  action,
  onValueChange,
  onIntent,
  onComposerKeyDown,
  capabilities,
  pendingDecision = false,
  steerLabel = 'Steer',
  running,
  submitDisabled = false,
  queueLabel = 'Queue',
  onSubmit,
  label = 'Message',
  placeholder = 'Send a prompt or instruction…',
  submitLabel = action === 'review' ? 'Review' : action === 'resume' ? 'Resume' : 'Send',
  stopLabel = 'Stop',
  busy = false,
  disabled = false,
  rows = 2,
  onStop,
  slots,
  attachments,
  onRemoveAttachment,
  onAddAttachment,
  onPasteFiles,
  onDropFiles,
  contextItems,
  onSelectContextItem,
  slashCommands,
  onSelectSlashCommand,
  commandPaletteItems,
  onSelectCommandPaletteItem,
  className,
}: AgentComposerProps) {
  const [slashIndex, setSlashIndex] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [caretPos, setCaretPos] = useState<number | undefined>(undefined);
  const [dragOver, setDragOver] = useState(false);
  const [dismissedPopupForValue, setDismissedPopupForValue] = useState<string | null>(null);
  const readOnly = action === 'readOnly';
  const active = !action && (running ?? busy);
  const pending = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const revision = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const attachmentSignatureOf = (items: readonly ComposerAttachment[] | undefined) =>
    items?.length ? JSON.stringify(items.map((item) => [item.id, item.label, item.path ?? '', item.range ?? '', item.text ?? ''])) : '';
  const attachmentSignature = attachmentSignatureOf(attachments);
  const policy = JSON.stringify([
    action,
    active,
    pendingDecision,
    capabilities?.reply,
    capabilities?.resume,
    capabilities?.review,
    capabilities?.queue,
    capabilities?.steer,
  ]);
  const draftState = useRef({ value, attachmentSignature, policy });
  if (
    draftState.current.value !== value ||
    draftState.current.attachmentSignature !== attachmentSignature ||
    draftState.current.policy !== policy
  ) {
    draftState.current = { value, attachmentSignature, policy };
    revision.current++;
  }
  const canSend =
    !readOnly &&
    !pendingDecision &&
    Boolean(onSubmit || (!action && onIntent)) &&
    !submitDisabled &&
    !submitting &&
    !busy &&
    !disabled &&
    (action === 'resume' || value.trim().length > 0 || Boolean(attachments && attachments.length > 0));

  const canSubmit =
    canSend &&
    (!capabilities ||
      (action === 'resume' || action === 'review'
        ? capabilities[action] === true
        : active
          ? Boolean(onIntent && capabilities.queue)
          : capabilities.reply === true));
  const canSteer = canSend && active && Boolean(onIntent) && (!capabilities || capabilities.steer === true);

  const popupDismissed = dismissedPopupForValue === value;

  type UnifiedSlashEntry =
    | {
        readonly kind: 'slash';
        readonly key: string;
        readonly name: string;
        readonly description?: string;
        readonly category?: string;
        readonly shortcut?: string;
        readonly command: ComposerSlashCommand;
      }
    | {
        readonly kind: 'palette';
        readonly key: string;
        readonly name: string;
        readonly description?: string;
        readonly category?: string;
        readonly shortcut?: string;
        readonly item: CommandPaletteItem;
      };

  const matchingSlashEntries = useMemo<readonly UnifiedSlashEntry[]>(() => {
    if (readOnly || popupDismissed) return [];
    const hasSources = Boolean((slashCommands && slashCommands.length > 0) || (commandPaletteItems && commandPaletteItems.length > 0));
    if (!hasSources) return [];
    const trimmed = value.trimStart();
    if (!trimmed.startsWith('/') || trimmed.includes(' ') || trimmed.includes('\n')) return [];
    const prefix = trimmed.slice(1).toLowerCase();
    const out: UnifiedSlashEntry[] = [];
    const seen = new Set<string>();
    for (const cmd of slashCommands ?? []) {
      const low = cmd.name.toLowerCase();
      if (low.startsWith(prefix) || (prefix && cmd.description?.toLowerCase().includes(prefix))) {
        seen.add(low);
        out.push({
          kind: 'slash',
          key: `slash:${cmd.name}`,
          name: cmd.name,
          description: cmd.description,
          category: cmd.category,
          shortcut: cmd.shortcut,
          command: cmd,
        });
      }
    }
    for (const item of commandPaletteItems ?? []) {
      if (item.disabled) continue;
      const slug = item.id.toLowerCase();
      if (seen.has(slug)) continue;
      const hay = `${item.id} ${item.label} ${item.group ?? ''} ${item.description ?? ''} ${(item.keywords ?? []).join(' ')}`.toLowerCase();
      if (!prefix || hay.includes(prefix)) {
        out.push({
          kind: 'palette',
          key: `palette:${item.id}`,
          name: item.label,
          description: item.description ?? item.group,
          category: item.group,
          shortcut: item.shortcut,
          item,
        });
      }
    }
    return out;
  }, [slashCommands, commandPaletteItems, value, readOnly, popupDismissed]);

  const activeMention = useMemo(() => {
    if (readOnly || popupDismissed || !contextItems || contextItems.length === 0) return null;
    if (matchingSlashEntries.length > 0) return null;
    return detectMentionAtCursor(value, caretPos);
  }, [readOnly, popupDismissed, contextItems, matchingSlashEntries.length, value, caretPos]);

  const matchingMentions = useMemo(() => {
    if (!activeMention || !contextItems || contextItems.length === 0) return [];
    const q = activeMention.query.trim().toLowerCase();
    return contextItems.filter((item) => {
      if (item.disabled) return false;
      if (!q) return true;
      const hay = `${item.label} ${item.id} ${item.sourceLabel ?? ''} ${item.excerpt ?? ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [activeMention, contextItems]);

  const activeSlashIdx = matchingSlashEntries.length === 0 ? 0 : Math.min(slashIndex, matchingSlashEntries.length - 1);
  const activeMentionIdx = matchingMentions.length === 0 ? 0 : Math.min(mentionIndex, matchingMentions.length - 1);

  const applySlashEntry = (entry: UnifiedSlashEntry) => {
    if (entry.kind === 'slash') {
      onSelectSlashCommand?.(entry.command);
      onValueChange(entry.command.insertText ?? `/${entry.command.name} `);
    } else {
      onSelectCommandPaletteItem?.(entry.item);
      onValueChange('');
    }
    setSlashIndex(0);
    setDismissedPopupForValue(null);
  };

  const applyMentionItem = (item: ContextItem) => {
    if (activeMention) {
      const before = value.slice(0, activeMention.start);
      const after = value.slice(activeMention.end);
      const inserted = onAddAttachment || onSelectContextItem ? '' : `@${item.label} `;
      onValueChange(`${before}${inserted}${after}`);
      setCaretPos(before.length + inserted.length);
    }
    onSelectContextItem?.(item);
    onAddAttachment?.({
      id: item.id,
      label: item.label,
      ...(item.sourceLabel ? { path: item.sourceLabel } : {}),
      ...(item.excerpt ? { text: item.excerpt } : {}),
    });
    setMentionIndex(0);
    setDismissedPopupForValue(null);
  };

  const syncCaretFromEvent = (target: EventTarget | null) => {
    if (target && typeof target === 'object' && 'selectionStart' in target) {
      const pos = (target as { selectionStart?: unknown }).selectionStart;
      if (typeof pos === 'number') setCaretPos(pos);
    }
  };

  const triggerSubmit = async (steer = false) => {
    if (pending.current || !(active && steer && onIntent ? canSteer : canSubmit)) return;
    if (!onIntent || action) {
      void onSubmit?.(value);
      return;
    }
    draftState.current = { value, attachmentSignature: attachmentSignatureOf(attachments), policy };
    const draft = revision.current;
    pending.current = true;
    setSubmitting(true);
    try {
      const accepted = await onIntent(
        Object.freeze({
          intent: active ? (steer ? 'steer' : 'queue') : 'send',
          value,
          attachments: Object.freeze((attachments ?? []).map((item) => Object.freeze({ ...item }))),
        }),
      );
      if (accepted && mounted.current && draft === revision.current) onValueChange('');
    } catch {
      // Hosts own error presentation. A rejected dispatch preserves the draft.
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (readOnly || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    onComposerKeyDown?.(event);
    if (event.defaultPrevented || (event.key === 'Enter' && (event.shiftKey || event.altKey || event.repeat))) return;
    if (matchingMentions.length > 0) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissedPopupForValue(value);
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setMentionIndex((activeMentionIdx + 1) % matchingMentions.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setMentionIndex((activeMentionIdx - 1 + matchingMentions.length) % matchingMentions.length);
        return;
      }
      if ((event.key === 'Tab' || event.key === 'Enter') && matchingMentions[activeMentionIdx]) {
        event.preventDefault();
        applyMentionItem(matchingMentions[activeMentionIdx]);
        return;
      }
    }
    if (matchingSlashEntries.length > 0) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissedPopupForValue(value);
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSlashIndex((activeSlashIdx + 1) % matchingSlashEntries.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSlashIndex((activeSlashIdx - 1 + matchingSlashEntries.length) % matchingSlashEntries.length);
        return;
      }
      if ((event.key === 'Tab' || (onIntent && event.key === 'Enter')) && matchingSlashEntries[activeSlashIdx]) {
        event.preventDefault();
        applySlashEntry(matchingSlashEntries[activeSlashIdx]);
        return;
      }
    }
    if ((onIntent || event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      void triggerSubmit(event.metaKey || event.ctrlKey);
    }
  };

  return (
    <form
      part="composer"
      data-variant={variant}
      data-drag-over={dragOver ? 'true' : undefined}
      aria-busy={busy || submitting}
      className={className ? `kit-agent-composer ${className}` : 'kit-agent-composer'}
      onDragOver={
        !readOnly && onDropFiles
          ? (e) => {
              if (e.dataTransfer?.types?.includes('Files') || (e.dataTransfer?.files?.length ?? 0) > 0) {
                e.preventDefault();
                setDragOver(true);
              }
            }
          : undefined
      }
      onDragLeave={
        !readOnly && onDropFiles
          ? (e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
            }
          : undefined
      }
      onDrop={
        !readOnly && onDropFiles
          ? (e) => {
              const files = Array.from(e.dataTransfer?.files ?? []);
              setDragOver(false);
              if (files.length > 0) {
                e.preventDefault();
                onDropFiles(files);
              }
            }
          : undefined
      }
      onSubmit={(e) => {
        e.preventDefault();
        void triggerSubmit();
      }}
    >
      {toolbar && <div part="composer-toolbar">{toolbar}</div>}
      {attachments && attachments.length > 0 ? (
        <div className="kit-agent-composer-attachments" aria-label="Attached context">
          {attachments.map((att) => (
            <Chip
              key={att.id}
              size="sm"
              tone="neutral"
              onRemove={!readOnly && onRemoveAttachment ? () => onRemoveAttachment(att.id) : undefined}
              removeLabel={`Remove ${att.label}`}
            >
              {att.range ? `${att.label}:${att.range}` : att.label}
            </Chip>
          ))}
        </div>
      ) : null}
      {matchingMentions.length > 0 ? (
        <div part="composer-mentions" className="kit-agent-composer-slash" role="listbox" aria-label="Context mentions">
          {matchingMentions.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={idx === activeMentionIdx}
              data-active={idx === activeMentionIdx ? 'true' : undefined}
              className="kit-agent-composer-slash-item"
              onClick={() => applyMentionItem(item)}
            >
              <code>{`@${item.label}`}</code>
              {item.sourceLabel ? <span className="aui-palette-item-desc">{item.sourceLabel}</span> : null}
              {item.tokens !== undefined ? <span className="aui-palette-item-desc">{`${item.tokens} tok`}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      {matchingSlashEntries.length > 0 ? (
        <div part="composer-slash" className="kit-agent-composer-slash" role="listbox" aria-label="Slash commands">
          {matchingSlashEntries.map((entry, idx) => (
            <button
              key={entry.key}
              type="button"
              role="option"
              aria-selected={idx === activeSlashIdx}
              data-active={idx === activeSlashIdx ? 'true' : undefined}
              className="kit-agent-composer-slash-item"
              onClick={() => applySlashEntry(entry)}
            >
              <code>{entry.kind === 'slash' ? `/${entry.name}` : entry.name}</code>
              {entry.description ? <span className="aui-palette-item-desc">{entry.description}</span> : null}
              {entry.shortcut ? <kbd className="aui-palette-item-desc">{entry.shortcut}</kbd> : null}
            </button>
          ))}
        </div>
      ) : null}
      <div
        onKeyDown={handleKeyDown}
        onKeyUpCapture={(e) => syncCaretFromEvent(e.target)}
        onClickCapture={(e) => syncCaretFromEvent(e.target)}
        onSelectCapture={(e) => syncCaretFromEvent(e.target)}
        onChangeCapture={(e) => syncCaretFromEvent(e.target)}
        onPasteCapture={
          !readOnly && onPasteFiles
            ? (e) => {
                const files = Array.from(e.clipboardData?.files ?? []);
                if (files.length > 0) {
                  e.preventDefault();
                  onPasteFiles(files);
                }
              }
            : undefined
        }
      >
        <TextArea
          label={label}
          labelHidden
          reserve={false}
          rows={rows}
          value={value}
          onValueChange={(next) => {
            revision.current++;
            onValueChange(next);
            setSlashIndex(0);
            setMentionIndex(0);
            setDismissedPopupForValue(null);
          }}
          placeholder={placeholder}
          disabled={disabled}
          readOnly={readOnly}
        />
      </div>
      {error && (
        <div role="alert" part="composer-error">
          {error}
        </div>
      )}
      <div part="composer-footer" className="kit-agent-composer-foot">
        {draftStatus && <span role="status">{draftStatus}</span>}
        {footer}
        {slots ? <div className="kit-agent-composer-slots">{slots}</div> : null}
        {!readOnly && (
          <div className="kit-agent-composer-actions">
            {active && capabilities?.steer && onIntent ? (
              <Button type="button" size="sm" variant="secondary" disabled={!canSteer} onClick={() => void triggerSubmit(true)}>
                {steerLabel}
              </Button>
            ) : null}
            {active && onStop && (!capabilities || capabilities.cancel) ? (
              <Button type="button" size="sm" variant="secondary" onClick={onStop}>
                {stopLabel}
              </Button>
            ) : null}
            <Button type="submit" size="sm" variant="primary" loading={busy || submitting} disabled={!canSubmit}>
              {active && onIntent ? queueLabel : submitLabel}
            </Button>
          </div>
        )}
      </div>
    </form>
  );
}
