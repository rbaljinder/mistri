/* The agent message composer, draft controls, attachments and slash command selection. */
import { useState, useEffect, useMemo, useRef, type ReactNode, type KeyboardEvent } from 'react';
import { Button, Chip, TextArea } from '@mistriwork/ui';
import type { AgentSessionCapabilities } from './sessionControls.js';
import './agentIde.css';
import './workbench.css';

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
  /** Text inserted when selected (defaults to `/${name} `). */
  readonly insertText?: string;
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
  /** Optional slash-command suggestions shown when the prompt starts with `/`. */
  readonly slashCommands?: readonly ComposerSlashCommand[];
  readonly onSelectSlashCommand?: (command: ComposerSlashCommand) => void;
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
  slashCommands,
  onSelectSlashCommand,
  className,
}: AgentComposerProps) {
  const [slashIndex, setSlashIndex] = useState(0);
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

  const matchingSlashCommands = useMemo(() => {
    if (readOnly || !slashCommands || slashCommands.length === 0) return [];
    const trimmed = value.trimStart();
    if (!trimmed.startsWith('/') || trimmed.includes(' ') || trimmed.includes('\n')) return [];
    const prefix = trimmed.slice(1).toLowerCase();
    return slashCommands.filter((cmd) => cmd.name.toLowerCase().startsWith(prefix));
  }, [slashCommands, value, readOnly]);

  const activeSlashIdx = matchingSlashCommands.length === 0 ? 0 : Math.min(slashIndex, matchingSlashCommands.length - 1);

  const applySlashCommand = (command: ComposerSlashCommand) => {
    onSelectSlashCommand?.(command);
    onValueChange(command.insertText ?? `/${command.name} `);
    setSlashIndex(0);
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
    if (matchingSlashCommands.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSlashIndex((activeSlashIdx + 1) % matchingSlashCommands.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSlashIndex((activeSlashIdx - 1 + matchingSlashCommands.length) % matchingSlashCommands.length);
        return;
      }
      if ((event.key === 'Tab' || (onIntent && event.key === 'Enter')) && matchingSlashCommands[activeSlashIdx]) {
        event.preventDefault();
        applySlashCommand(matchingSlashCommands[activeSlashIdx]);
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
      aria-busy={busy || submitting}
      className={className ? `kit-agent-composer ${className}` : 'kit-agent-composer'}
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
      {matchingSlashCommands.length > 0 ? (
        <div className="kit-agent-composer-slash" role="listbox" aria-label="Slash commands">
          {matchingSlashCommands.map((cmd, idx) => (
            <button
              key={cmd.name}
              type="button"
              role="option"
              aria-selected={idx === activeSlashIdx}
              data-active={idx === activeSlashIdx ? 'true' : undefined}
              className="kit-agent-composer-slash-item"
              onClick={() => applySlashCommand(cmd)}
            >
              <code>{`/${cmd.name}`}</code>
              {cmd.description ? <span className="aui-palette-item-desc">{cmd.description}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      <div onKeyDown={handleKeyDown}>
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
