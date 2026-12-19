/** Human checkpoints for a plan from an assistant or a rule. Remount with the plan ID for each new proposal. */
import { useState, useRef } from 'react';

export interface ProposalStep {
  id: string;
  title: string;
  reason: string;
  changes: readonly { field: string; before: string; after: string }[];
}
export interface Receipt {
  step: string;
  status: 'applied' | 'refused' | 'declined';
  message: string;
}
export function PlanReview<T extends ProposalStep>({
  steps,
  apply,
  history = [],
  onReceipt,
  title,
}: {
  title: string;
  steps: readonly T[];
  history?: readonly Receipt[];
  apply: (step: T) => Promise<string>;
  onReceipt?: (entry: Receipt) => void;
}) {
  const [plan] = useState(() => steps.slice());
  const [log, record] = useState(() => history.slice());
  const [working, setWorking] = useState(false);
  const lock = useRef(false);
  const done = new Set(log.filter((r) => r.status === 'applied').map((r) => r.step));
  const next = plan.find((s) => !done.has(s.id));
  const stopped = log.some((r) => r.status === 'declined');
  const latest = log[log.length - 1];
  const receipt = (entry: Receipt) => {
    record((old) => [...old, entry]);
    onReceipt?.(entry);
  };
  if (new Set(plan.map((s) => s.id)).size !== plan.length || plan.some((s) => !s.changes.length || !s.id))
    return <p role="alert">Invalid proposal. Request a new plan.</p>;
  return (
    <section className="mw-plan" aria-label={title}>
      <div className="mw-tools">
        <h3>{title}</h3>
        <span role="status">{stopped ? 'Stopped' : done.size + ' of ' + plan.length + ' applied'}</span>
      </div>
      <ol>
        {plan.map((step, i) => (
          <li key={step.id} aria-current={step === next && !stopped ? 'step' : undefined}>
            <b>{done.has(step.id) ? '✓' : i + 1}</b>
            <div>
              <strong>{step.title}</strong>
              <p>{step.reason}</p>
              {step.changes.map((c, j) => (
                <div key={j} className="mw-diff">
                  <span>{c.field}</span>
                  <del>{c.before}</del>
                  <span aria-hidden="true"> → </span>
                  <ins>{c.after}</ins>
                </div>
              ))}
            </div>
          </li>
        ))}
      </ol>
      {latest?.status === 'refused' && <p role="alert">{latest.message}</p>}
      {next && !stopped && (
        <div className="mw-tools">
          <span>Review each change before it runs.</span>
          <button
            disabled={working}
            type="button"
            onClick={() => {
              if (!lock.current) receipt({ step: next.id, status: 'declined', message: 'Remaining steps declined' });
            }}
          >
            Stop plan
          </button>
          <button
            type="button"
            className="mw-primary"
            disabled={working}
            onClick={async () => {
              if (lock.current) return;
              lock.current = true;
              setWorking(true);
              let result: Receipt;
              try {
                const message = await apply(next);
                result = { step: next.id, status: 'applied', message };
              } catch (e) {
                result = {
                  step: next.id,
                  status: 'refused',
                  message: e instanceof Error ? e.message : 'Step failed. Review before retrying.',
                };
              } finally {
                lock.current = false;
                setWorking(false);
              }
              receipt(result);
            }}
          >
            {working ? 'Applying…' : latest?.status === 'refused' ? 'Retry step' : 'Approve step ' + (done.size + 1)}
          </button>
        </div>
      )}
      {log.length > 0 && (
        <div aria-label="Execution history">
          <h4>Execution history</h4>
          {log.map((entry, i) => (
            <p key={i}>
              {entry.step} · {entry.status} · {entry.message}
            </p>
          ))}
        </div>
      )}
    </section>
  );
}
