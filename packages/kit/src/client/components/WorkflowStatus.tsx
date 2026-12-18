/**
 * The workflow strip: where a record stands in its status vocabulary. Only
 * the current state is known. Where the author says the steps are an order
 * (`ordered`), the steps before it are drawn as passed — the order written
 * down, not a history of the record — and a state outside the steps passes
 * none. A step one of the record's own edits can move it to now is marked
 * as reachable; the strip still moves nothing, the record's actions do.
 *
 * An ordered strip reads as a way travelled: a passed step's mark is filled
 * in the ink, the current one in the accent, the steps ahead hollow, and a
 * hairline joins each step to the next — in the ink where it has been walked.
 *
 * With one or two states there is no way to show: the head's chip already says where the record is, so the strip is
 * drawn from three states up and a shorter one is left out. A look may leave every strip out (`recipes.workflow: 'none'`).
 */
import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { workflowLabel, type ResolvedWorkflowStatus as WorkflowDefinition } from '@mistriwork/engine/shared/pageModel.js';
import { say } from '../copy/record/components/WorkflowStatus.js';
import { addHostListener, shellRoot } from '../shellHost.js';
import { VISUAL_THEME_EVENT } from '../visualTheme.js';

/* A look may draw no strip at all (`recipes.workflow: 'none'`, themeRecipes.ts): the head's chip says the state, and
   a long workflow's strip under it said it twice. Left out here rather than hidden by a rule, so nothing of it is in
   the tree to be read aloud; a look put on while the record is open is heard through the theme's own event. */
const whenLookChanges = (notify: () => void) => addHostListener(window, VISUAL_THEME_EVENT, notify);
const stripLeftOut = () => shellRoot().dataset.lookWorkflow === 'none';

export function WorkflowStatus({
  definition,
  value,
  reachable,
}: {
  definition: WorkflowDefinition;
  value: unknown;
  reachable?: ReadonlySet<string>;
}) {
  /* The road, and the ways off it: an outcome is never the next numbered step. */
  const road = definition.steps.filter((step) => !step.outcome);
  const outcomes = definition.steps.filter((step) => step.outcome);
  const current = road.findIndex((step) => step.value === value);
  const ended = outcomes.some((step) => step.value === value);
  const known = current !== -1;
  /* On a narrow screen the strip is one line that scrolls sideways (page.css); the current step is brought into
     view by moving the strip alone, never the page, so a record opened at "Negotiation" shows Negotiation. */
  const strip = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    const ol = strip.current;
    const step = ol?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!ol || !step || ol.scrollWidth <= ol.clientWidth) return;
    /* The strip starts at the step before the current one, whole, so the way in reads "Proposal — Negotiation"
       rather than from the middle of a word. */
    const from = (step.previousElementSibling as HTMLElement | null) ?? step;
    const offset = from.offsetLeft - ol.offsetLeft;
    ol.scrollLeft =
      ol.closest('[dir]')?.getAttribute('dir') === 'rtl' ? Math.min(0, offset + from.offsetWidth - ol.clientWidth) : Math.max(0, offset);
    edges(ol);
  }, [current]);
  const leftOut = useSyncExternalStore(whenLookChanges, stripLeftOut, () => false);
  if (road.length < 3 || leftOut) return null;
  return (
    <div className="workflow-status">
      <ol
        ref={strip}
        onScroll={(event) => edges(event.currentTarget)}
        aria-label={say('workflowStatus')}
        className="workflow-steps"
        data-scrolls=""
        data-ordered={definition.ordered === true || undefined}
      >
        {road.map((step, index) => {
          const passed = definition.ordered === true && known && index < current;
          const next = index !== current && reachable?.has(String(step.value)) === true;
          return (
            <li
              key={step.value}
              aria-current={index === current ? 'step' : undefined}
              data-passed={passed || undefined}
              data-reachable={next || undefined}
            >
              <span className="workflow-marker" aria-hidden="true" />
              {step.label}
              {passed && <span className="visually-hidden"> {say('passed')}</span>}
              {next && <span className="visually-hidden"> {say('availableFromHere')}</span>}
            </li>
          );
        })}
      </ol>
      {outcomes.length > 0 && (
        <ul className="workflow-outcomes" aria-label={say('otherOutcomes')}>
          {outcomes.map((step) => (
            <li key={step.value} aria-current={step.value === value ? 'step' : undefined}>
              {step.label}
            </li>
          ))}
        </ul>
      )}
      {!known && !ended && (
        <p className="workflow-unmapped" role="status">
          {say('currentState')} {value === null || value === undefined || value === '' ? say('notSet') : workflowLabel(String(value))}
        </p>
      )}
    </div>
  );
}

/* Which ends of a scrolling strip have more beyond them, for its fade (page.css). */
function edges(ol: HTMLOListElement) {
  const offset = Math.abs(ol.scrollLeft);
  ol.toggleAttribute('data-more-before', offset > 1);
  ol.toggleAttribute('data-more-after', offset + ol.clientWidth < ol.scrollWidth - 1);
}
