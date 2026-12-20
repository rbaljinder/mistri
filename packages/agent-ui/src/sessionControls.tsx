/** Shared session capability flags, permission evidence shapes, and composer run-control helpers. */
import { DiffView, type DiffFile } from './agentDiffView.js';

/** Omit the map for legacy callbacks. With a map, omitted actions are unavailable. */
export type AgentSessionCapabilities = Readonly<
  Partial<Record<'resume' | 'fork' | 'queue' | 'steer' | 'cancel' | 'reply' | 'review', boolean>>
>;

export interface PermissionDetails {
  /** Display-safe rows, optionally paired with the exact source supplied by the host. */
  readonly details?: readonly { readonly label: string; readonly value: string }[];
  /** Optional command string or structured shell/tool invocation shown directly in the card. */
  readonly command?: string;
  /** Optional proposed file diffs rendered inline with `<DiffView>` inside the approval card. */
  readonly diffs?: readonly DiffFile[];
  /** Optional exact raw request object or string rendered in a collapsible disclosure. */
  readonly rawRequest?: unknown;
  readonly rawInput?: string;
  readonly rawLabel?: string;
  /** Provide only actions that the host can resolve exactly once. An empty list is inspect-only. */
  readonly once?: readonly ('allow' | 'deny')[];
  readonly scope?: string;
  readonly checkout?: string;
  readonly patch?: string;
}

export function PermissionReview({
  approval,
  rawRequestLabel,
}: {
  approval: PermissionDetails & { readonly input?: Readonly<Record<string, unknown>> };
  readonly rawRequestLabel?: string;
}) {
  const raw =
    approval.rawRequest !== undefined
      ? typeof approval.rawRequest === 'string'
        ? approval.rawRequest
        : JSON.stringify(approval.rawRequest, null, 2)
      : (approval.rawInput ?? (approval.input ? JSON.stringify(approval.input, null, 2) : undefined));
  const code =
    raw !== undefined ? (
      <pre className="kit-agent-code">
        <code>{raw}</code>
      </pre>
    ) : null;
  const fields = [...(approval.details ?? [])];
  if (approval.scope !== undefined) fields.push({ label: 'Scope', value: approval.scope });
  if (approval.checkout !== undefined) fields.push({ label: 'Checkout', value: approval.checkout });
  const hasStructured =
    fields.length > 0 ||
    approval.command !== undefined ||
    (approval.diffs !== undefined && approval.diffs.length > 0) ||
    approval.rawRequest !== undefined ||
    approval.rawInput !== undefined ||
    approval.patch !== undefined;
  if (!hasStructured) return code;
  const defaultRawSummary = approval.rawRequest !== undefined ? (rawRequestLabel ?? 'Exact raw request') : (rawRequestLabel ?? 'Raw input');
  return (
    <>
      {approval.command !== undefined ? (
        <pre className="kit-agent-code aui-approval-command">
          <code>{approval.command}</code>
        </pre>
      ) : null}
      {approval.diffs && approval.diffs.length > 0 ? (
        <div className="aui-approval-diffs">
          <DiffView files={approval.diffs} />
        </div>
      ) : null}
      {approval.patch !== undefined ? (
        <details>
          <summary>Full diff</summary>
          <pre className="kit-agent-code">
            <code>{approval.patch}</code>
          </pre>
        </details>
      ) : null}
      {fields.length ? (
        <dl className="aui-permission-fields">
          {fields.map(({ label, value }, i) => (
            <div key={i}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {code ? (
        <details className="aui-approval-raw">
          <summary>{approval.rawLabel ?? defaultRawSummary}</summary>
          {code}
        </details>
      ) : null}
    </>
  );
}
