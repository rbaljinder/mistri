/** Wizard with scoped draft persistence and explicit conflict recovery. Remount on record or account change. */
import { useState, useEffect, useRef, useId } from 'react';
type FormValues = Record<string, string>;
interface DraftField {
  id: string;
  label: string;
  kind?: 'date' | 'number' | 'textarea' | 'lines' | 'select';
  choices?: readonly string[];
  required?: boolean;
  help?: string;
  when?: (values: FormValues) => boolean;
  validate?: (value: string, values: FormValues) => string | undefined;
}
export interface DraftStep {
  title: string;
  fields: readonly DraftField[];
}
export function validatedFields(steps: readonly DraftStep[], values: FormValues) {
  const errors: FormValues = {},
    visible: FormValues = {};
  for (const step of steps)
    for (const field of step.fields) {
      if (field.when && !field.when(values)) continue;
      const value = values[field.id] ?? '';
      visible[field.id] = value;
      const issue =
        field.required && !value.trim()
          ? 'Required'
          : field.choices && value && !field.choices.includes(value)
            ? 'Choose an available option'
            : field.validate?.(value, values);
      if (issue) errors[field.id] = issue;
    }
  return { errors, visible };
}

interface Draft {
  values: FormValues;
  original: FormValues;
  revision: string;
}
function restore(key: string | undefined): Draft | undefined {
  try {
    if (!key) return;
    const value = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (
      typeof value?.revision === 'string' &&
      [value.values, value.original].every(
        (item) => item && typeof item === 'object' && !Array.isArray(item) && Object.values(item).every((v) => typeof v === 'string'),
      )
    )
      return value;
  } catch {
    /* Disabled storage still permits in-memory editing. */
  }
}

export function DraftWizard({
  steps,
  initial,
  revision,
  storageKey,
  onSave,
  onCancel,
  submitLabel = 'Save',
}: {
  steps: readonly DraftStep[];
  initial: FormValues;
  revision: string;
  /** Opt in only for non-sensitive data. Include app, tenant, actor, schema and record in the key. */
  storageKey?: string;
  onSave: (values: FormValues, revision: string) => Promise<void>;
  onCancel: () => void;
  submitLabel?: string;
}) {
  const uid = useId(),
    root = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState<Draft>(() => restore(storageKey) ?? { values: initial, original: initial, revision });
  const [page, go] = useState(0),
    [errors, show] = useState<FormValues>({}),
    [busy, setBusy] = useState(false),
    [issue, fail] = useState('');
  const [saved, mark] = useState(false);
  const { values, original } = draft;
  const dirty = Object.keys(values).some((key) => values[key] !== original[key]);
  const stale = draft.revision !== revision;
  const available = steps.map((s) => ({ ...s, fields: s.fields.filter((f) => !f.when || f.when(values)) })).filter((s) => s.fields.length);
  const at = Math.min(page, available.length - 1),
    step = available[at];
  const clear = () => {
    if (storageKey)
      try {
        sessionStorage.removeItem(storageKey);
      } catch {
        /* optional */
      }
  };
  useEffect(() => {
    if (!storageKey) return;
    try {
      if (dirty) sessionStorage.setItem(storageKey, JSON.stringify(draft));
      else sessionStorage.removeItem(storageKey);
      mark(dirty);
    } catch {
      mark(false);
    }
  }, [draft, storageKey, dirty]);
  useEffect(() => {
    root.current?.querySelector<HTMLElement>('[aria-invalid=true]')?.focus();
  }, [errors]);
  function change(key: string, text: string) {
    setDraft({ ...draft, values: { ...values, [key]: text } });
    show({ ...errors, [key]: '' });
    fail('');
  }
  function reset() {
    clear();
    setDraft({ revision, original: initial, values: initial });
    show({});
    go(0);
    fail('');
  }
  if (!step) return <p role="alert">No editable fields.</p>;
  const last = at === available.length - 1;
  return (
    <form
      className="mw-wizard"
      ref={root}
      noValidate
      onSubmit={async (e) => {
        e.preventDefault();
        if (stale || busy) return;
        const { errors: issues, visible } = validatedFields(last ? available : [step], values);
        show(issues);
        const first = available.findIndex((s) => s.fields.some((f) => issues[f.id]));
        if (first >= 0) {
          go(first);
          return;
        }
        if (!last) {
          go(at + 1);
          return;
        }
        setBusy(true);
        fail('');
        try {
          await onSave(visible, draft.revision);
          clear();
          mark(false);
        } catch (err) {
          fail(err instanceof Error ? err.message : 'Could not save.');
        } finally {
          setBusy(false);
        }
      }}
    >
      <ol>
        {available.map((s, i) => (
          <li key={s.title} aria-current={i === at ? 'step' : undefined}>
            <span>{i + 1}</span>
            {s.title}
          </li>
        ))}
      </ol>
      {stale && (
        <aside role="alert">
          <b>This record changed while you were editing.</b>
          {Object.keys(initial)
            .filter((k) => original[k] !== initial[k])
            .map((k) => (
              <p key={k}>
                {k} · Current {initial[k]} · Draft {values[k]}
              </p>
            ))}
          <div className="mw-tools">
            <button type="button" onClick={reset}>
              Load current
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft({
                  revision,
                  original: initial,
                  values: { ...initial, ...Object.fromEntries(Object.entries(values).filter(([k, v]) => v !== original[k])) },
                });
                fail('');
                go(0);
              }}
            >
              Reapply my edits
            </button>
          </div>
        </aside>
      )}
      <fieldset disabled={busy}>
        <legend>{step.title}</legend>
        {step.fields.map((f) => {
          const value = values[f.id] ?? '',
            id = uid + f.id;
          const attrs = {
            id,
            value,
            'aria-required': f.required,
            'aria-invalid': !!errors[f.id],
            'aria-describedby': id + '-note',
            onChange: (e: { target: { value: string } }) => change(f.id, e.target.value),
          };
          const lines = value.split('\n');
          return (
            <div key={f.id} className="mw-field">
              <label htmlFor={id}>
                {f.label}
                {f.required ? ' *' : ''}
              </label>
              {f.kind === 'lines' ? (
                <>
                  {lines.map((line, i) => (
                    <div key={i} className="mw-line">
                      <input
                        {...attrs}
                        id={i ? id + '-' + i : id}
                        aria-label={f.label + ' ' + (i + 1)}
                        value={line}
                        onChange={(e) => change(f.id, lines.map((v, j) => (i === j ? e.target.value : v)).join('\n'))}
                      />
                      <button
                        type="button"
                        aria-label={'Remove line ' + (i + 1)}
                        onClick={() => change(f.id, lines.filter((_, j) => i !== j).join('\n'))}
                      >
                        −
                      </button>
                    </div>
                  ))}
                  <button type="button" onClick={() => change(f.id, value + '\n')}>
                    + Add line
                  </button>
                </>
              ) : f.kind === 'textarea' ? (
                <textarea {...attrs} />
              ) : f.kind === 'select' ? (
                <select {...attrs}>
                  <option value="">Choose…</option>
                  {f.choices?.map((item) => (
                    <option key={item}>{item}</option>
                  ))}
                </select>
              ) : (
                <input type={f.kind ?? 'text'} {...attrs} />
              )}
              <small id={id + '-note'}>{errors[f.id] || f.help}</small>
            </div>
          );
        })}
      </fieldset>
      {issue && <p role="alert">{issue}</p>}
      <div className="mw-tools">
        <span role="status">{saved ? 'Draft saved in this tab' : dirty ? 'Unsaved edits' : ''}</span>
        {dirty && (
          <button type="button" disabled={busy} onClick={reset}>
            Discard
          </button>
        )}
        <button type="button" disabled={busy} onClick={() => (at ? go(at - 1) : onCancel())}>
          {at ? 'Back' : 'Cancel'}
        </button>
        <button className="mw-primary" disabled={stale || busy}>
          {busy ? 'Saving…' : last ? submitLabel : 'Continue'}
        </button>
      </div>
    </form>
  );
}
