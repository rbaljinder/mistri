/**
 * On-demand inline renderer for `<CommandForm mode="inline" />`: draws the
 * command's fields and submit button directly on the canvas (no modal chrome)
 * and submits through `useCommand(command).run(key, input)` so role grants,
 * optimistic concurrency, idempotency, and live refreshes match the modal form.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, type ButtonVariant } from '@mistriwork/ui';
import { state } from '@mistriwork/kit/client/core.js';
import { sessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { pageBridge } from '@mistriwork/kit/client/uiBridge.js';
import { formAt, formPageId } from '@mistriwork/kit/client/components/appRooms.js';
import type { AppCommandField, AppFormCommandReference } from '../../../shared/command.js';
import type { AppPayloadApp } from '../../../shared/appPayload.js';
import {
  CommandFields,
  blankCommandValues,
  commandInput,
  commandProblems,
  prefilledCommandValues,
  type CommandValues,
} from '../CommandFields.js';
import { useCommand } from './hooks.js';
import { useUiHost, type UiCommandOutcome } from './context.js';
import { say } from '../../copy/components/components/sdk/InlineCommandForm.js';

interface ServedInlineApp {
  resources?: Record<string, { actions?: readonly { command?: { id?: unknown; input?: readonly AppCommandField[] } }[] }>;
  views?: Record<string, { command?: { id?: unknown } }>;
  formCommands?: Record<string, AppFormCommandReference>;
}

function fieldsForCommand(command: string): readonly AppCommandField[] | undefined {
  const app = pageBridge.activeApp() as (ServedInlineApp & AppPayloadApp) | null;
  if (!app) return undefined;
  for (const resource of Object.values(app.resources ?? {})) {
    for (const action of resource.actions ?? []) {
      if (action.command?.id === command && action.command.input) return action.command.input;
    }
  }
  for (const [view, served] of Object.entries(app.views ?? {})) {
    if (served.command?.id !== command) continue;
    const form = formAt(app, formPageId(view));
    if (form && !form.error) return form.command.input;
  }
  if (app.formCommands && Object.hasOwn(app.formCommands, command)) {
    return app.formCommands[command]?.input;
  }
  return undefined;
}

interface InlineCommandFormProps {
  command: string;
  record?: Readonly<Record<string, unknown>>;
  values?: Readonly<Record<string, unknown>>;
  label?: ReactNode;
  submitLabel?: string;
  variant?: ButtonVariant;
  className?: string;
  resetOnSuccess?: boolean;
  onDone?: (outcome: UiCommandOutcome) => void;
}

export function InlineCommandForm({
  command,
  record,
  values: initial,
  label,
  submitLabel,
  variant = 'primary',
  className,
  resetOnSuccess = false,
  onDone,
}: InlineCommandFormProps) {
  const handle = useCommand(command);
  const host = useUiHost();
  const baseId = useId();
  const mountedRef = useRef(true);
  const [identityEpoch] = useState(() => sessionIdentity().epoch);
  const key = record ?? {};
  const fields = useMemo(() => fieldsForCommand(command), [command]);
  const initialJson = JSON.stringify(initial ?? null);
  const seed = useMemo<CommandValues>(() => {
    if (!fields) return {};
    return initial ? prefilledCommandValues(fields, initial) : blankCommandValues(fields);
  }, [fields, initialJson]); // eslint-disable-line react-hooks/exhaustive-deps

  const [draft, setDraft] = useState<CommandValues>(seed);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setDraft(seed);
    setProblems({});
    setErrorBanner(null);
  }, [seed]);

  if (!handle.granted) return null;
  if (!fields) {
    return (
      <p className="note" role="alert">
        {say('inlineNotFound', { command })}
      </p>
    );
  }

  const busy = submitting || handle.isPending(key);
  const unavailable = handle.available(key) === false;
  const buttonText = submitLabel ?? (typeof label === 'string' ? label : handle.label);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || unavailable) return;
    const found = commandProblems(fields, draft);
    if (Object.keys(found).length > 0) {
      setProblems(found);
      return;
    }
    setProblems({});
    setErrorBanner(null);
    setSubmitting(true);
    try {
      const input = commandInput(fields, draft);
      const outcome = await handle.run(key, input);
      if (outcome.status === 'applied') {
        host.announce(outcome.message ?? say('inlineApplied', { label: handle.label }), 'ok', { output: outcome.output });
        if (resetOnSuccess) setDraft(seed);
      } else if (outcome.status === 'queued') {
        host.announce(outcome.message, 'warning');
      } else if (outcome.status === 'refused') {
        setErrorBanner(outcome.message);
        if (outcome.fields) setProblems({ ...outcome.fields });
      }
      onDone?.(outcome);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      className={className ? `kit-stack kit-gap-normal ${className}` : 'kit-stack kit-gap-normal'}
      onSubmit={(e) => void submit(e)}
      noValidate
    >
      <CommandFields
        fields={fields}
        values={draft}
        problems={problems}
        disabled={busy || unavailable}
        idPrefix={baseId}
        identityEpoch={identityEpoch}
        isCurrent={() => mountedRef.current}
        connection={state.activeConnection ?? undefined}
        onChange={(nextValues, path) => {
          setDraft(nextValues);
          if (problems[path]) {
            setProblems((prev) => {
              const next = { ...prev };
              delete next[path];
              return next;
            });
          }
        }}
      />
      {errorBanner ? (
        <p className="note" role="alert">
          {errorBanner}
        </p>
      ) : null}
      <div className="kit-cluster">
        <Button type="submit" variant={variant} loading={busy} disabled={unavailable} focusableWhenDisabled={unavailable}>
          {buttonText}
        </Button>
      </div>
    </form>
  );
}
