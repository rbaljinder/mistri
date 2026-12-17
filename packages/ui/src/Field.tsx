/**
 * One field: its label over the control, a hint under it, and the problem
 * it holds under that — in the control's own column, so saying a problem
 * never narrows or moves the control (docs/design.md, Access).
 *
 * The wiring is the point. The control is handed its id, what describes it
 * (the hint, the problem), `aria-invalid` while it holds a problem and
 * `aria-required` beside the star, so no form has to remember to join them.
 * A control that is one element takes them as props (`children` an element);
 * one that is several — a listbox's button, a date and its calendar, a
 * picker — takes them through `children` as a function and puts them where
 * its focusable is.
 */
import { cloneElement, isValidElement, useId, type ReactElement, type ReactNode, type Ref } from 'react';
import type { ControlSize } from './internal/cx.js';
import { slotted } from './internal/uiKitContext.js';

/** The short answers: a count, an amount, a day, a day and its time, a time of day. */
export type AnswerKind = 'number' | 'money' | 'date' | 'datetime' | 'time';

/** Accessibility attributes wired from `Field` onto its child control. */
export interface FieldControlProps {
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
  'aria-required'?: true;
  /** A group's label is not a `<label>`: its control names itself by this. */
  'aria-labelledby'?: string;
}

/** Props for the `Field` form wrapper component. */
export interface FieldProps {
  label: ReactNode;
  /** A sentence that helps before anything goes wrong. */
  hint?: ReactNode;
  /** What is wrong with the value now, in the reader's words. Empty or absent: nothing. */
  problem?: ReactNode;
  required?: boolean;
  /** The control's id; one is made when not given. */
  id?: string;
  /** A control that is not one labelable element (radios, a listbox's button): the label is a caption the control points at. */
  group?: boolean;
  /** A checkbox: the control first and its label beside it, on one line, the label checking it. */
  check?: boolean;
  /** The word that says a field may be left empty ("(optional)"), in the caller's language. Given on every field that is
      not required, it is drawn only where the worn theme asks for it (`recipes.required: 'optional-word'`, the
      stylesheet's to decide) and replaces the star. It stands beside the label, not in it, so the label's name is the
      same either way; `aria-required` is untouched. */
  optional?: ReactNode;
  /** The label is read, not drawn: a group whose question is the heading above it. */
  labelHidden?: boolean;
  /** Something beside the label on its row: a help tip. */
  labelAside?: ReactNode;
  /** Keep the problem's line in the flow while it is empty, so a problem that arrives moves nothing below it. */
  reserve?: boolean;
  /** Control size for dense rows or standard forms. */
  size?: ControlSize;
  /** What kind of answer the control takes, where it is a short one: the control is only as wide as that answer
      (forms.css) and consecutive short fields share a row. Decided from the data, never measured, so no answer
      resizes its field. Absent for text and for a choice, which take the column. */
  kind?: AnswerKind;
  className?: string;
  ref?: Ref<HTMLDivElement>;
  children: ReactElement<Record<string, unknown>> | ((control: FieldControlProps) => ReactNode);
}

function DefaultField({
  label,
  hint,
  problem,
  required = false,
  id,
  group = false,
  check = false,
  size = 'md',
  kind,
  optional,
  labelAside,
  labelHidden = false,
  reserve = false,
  className,
  ref,
  children,
}: FieldProps) {
  const made = useId();
  const childId = isValidElement(children) ? children.props.id : undefined;
  const controlId = id ?? (typeof childId === 'string' && childId ? childId : `field-${made}`);
  const hintId = hint ? `${controlId}-hint` : undefined;
  const problemId = `${controlId}-problem`;
  const holdsProblem = problem !== undefined && problem !== null && problem !== false && problem !== '';
  const labelId = `${controlId}-label`;
  const control: FieldControlProps = {
    id: controlId,
    ...(hintId || holdsProblem ? { 'aria-describedby': [hintId, holdsProblem ? problemId : undefined].filter(Boolean).join(' ') } : {}),
    ...(holdsProblem ? { 'aria-invalid': true as const } : {}),
    ...(required ? { 'aria-required': true as const } : {}),
    ...(group ? { 'aria-labelledby': labelId } : {}),
  };
  const drawn =
    typeof children === 'function'
      ? children(control)
      : isValidElement(children)
        ? cloneElement(children, { ...control, ...joined(children.props, control) })
        : children;
  const caption = group ? (
    <span id={labelId} data-slot="field-label" data-hidden={labelHidden ? '' : undefined}>
      {label}
    </span>
  ) : (
    <label id={labelId} htmlFor={controlId} data-slot="field-label" data-hidden={labelHidden ? '' : undefined}>
      {label}
    </label>
  );
  /* Beside the label and not in it, so a label's words stay its name, to a query by label as to a screen reader,
     which hears "required" from `aria-required` instead: the mark for what must be answered, and the word for what
     need not, which a theme shows in the mark's place (`recipes.required`). */
  const marks = (
    <>
      {required && (
        <span data-slot="field-required" aria-hidden="true">
          *
        </span>
      )}
      {optional && !required ? <span data-slot="field-optional">{optional}</span> : null}
    </>
  );
  /* `data-kind` is the stylesheet's word for which shape of a slot this is (a check row), so the answer's kind is
     said as `data-answer`. */
  return (
    <div
      ref={ref}
      data-slot="field"
      data-kind={check ? 'check' : undefined}
      data-answer={kind}
      data-size={size === 'sm' || size === 'xs' ? 'compact' : undefined}
      data-invalid={holdsProblem ? '' : undefined}
      data-required={required ? '' : undefined}
      className={className || undefined}
    >
      {check ? (
        <div data-slot="field-check-row">
          {drawn}
          <label id={labelId} htmlFor={controlId} data-slot="field-label">
            {label}
          </label>
          {marks}
        </div>
      ) : (
        <>
          <div data-slot="field-head" data-kind={labelHidden ? 'visually-hidden' : undefined}>
            {caption}
            {marks}
            {labelAside}
          </div>
          {drawn}
        </>
      )}
      {hint ? (
        <p id={hintId} data-slot="field-description">
          {hint}
        </p>
      ) : null}
      {/* Always drawn, hidden while empty, as the command forms' feedback is: a
        problem that arrives lands in a polite region that was already there,
        and the control names it in its description once it is said. */}
      <p
        id={problemId}
        data-slot="field-error"
        aria-live="polite"
        hidden={!holdsProblem && !reserve}
        data-reserve={reserve && !holdsProblem ? '' : undefined}
      >
        {holdsProblem ? problem : null}
      </p>
    </div>
  );
}

/** A control's own description joins the field's rather than being replaced by it. */
function joined(props: Record<string, unknown>, control: FieldControlProps): Partial<FieldControlProps> {
  const own = typeof props['aria-describedby'] === 'string' ? props['aria-describedby'] : '';
  const ids = [own, control['aria-describedby']].join(' ').split(/\s+/).filter(Boolean);
  const described = [...new Set(ids)].join(' ');
  return described ? { 'aria-describedby': described } : {};
}

/** Labeled form field wrapper that wires accessible label, hint, validation error, and required state to its control. */
export const Field = slotted('Field', DefaultField);
