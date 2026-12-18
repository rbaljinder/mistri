/** Omit the map for legacy callbacks. With a map, omitted actions are unavailable. */
export type AgentSessionCapabilities = Readonly<Partial<Record<'resume' | 'queue' | 'steer' | 'cancel' | 'reply' | 'review', boolean>>>;

export interface PermissionDetails {
  /** Display-safe rows, optionally paired with the exact source supplied by the host. */
  readonly details?: readonly { readonly label: string; readonly value: string }[];
  readonly rawInput?: string;
  readonly rawLabel?: string;
  /** Provide only actions that the host can resolve exactly once. An empty list is inspect-only. */
  readonly once?: readonly ('allow' | 'deny')[];
  readonly scope?: string;
  readonly checkout?: string;
  readonly patch?: string;
}

export function PermissionReview({ approval }: { approval: PermissionDetails & { readonly input?: Readonly<Record<string, unknown>> } }) {
  const raw = approval.rawInput ?? (approval.input ? JSON.stringify(approval.input, null, 2) : undefined);
  const code =
    raw !== undefined ? (
      <pre className="kit-agent-code">
        <code>{raw}</code>
      </pre>
    ) : null;
  const fields = [...(approval.details ?? [])];
  if (approval.scope !== undefined) fields.push({ label: 'Scope', value: approval.scope });
  if (approval.checkout !== undefined) fields.push({ label: 'Checkout', value: approval.checkout });
  if (!fields.length && approval.rawInput === undefined && approval.patch === undefined) return code;
  return (
    <>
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
        <details>
          <summary>{approval.rawLabel ?? 'Raw input'}</summary>
          {code}
        </details>
      ) : null}
    </>
  );
}
