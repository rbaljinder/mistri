/** Omit the map for legacy callbacks. With a map, omitted actions are unavailable. */
export type AgentSessionCapabilities = Readonly<Partial<Record<'resume' | 'queue' | 'steer' | 'cancel' | 'reply', boolean>>>;

export interface PermissionDetails {
  /** Display-safe rows, optionally paired with the exact source supplied by the host. */
  readonly details?: readonly { readonly label: string; readonly value: string }[];
  readonly rawInput?: string;
  readonly rawLabel?: string;
}

export function PermissionReview({ approval }: { approval: PermissionDetails & { readonly input?: Readonly<Record<string, unknown>> } }) {
  const raw = approval.rawInput ?? (approval.input ? JSON.stringify(approval.input, null, 2) : undefined);
  const code =
    raw !== undefined ? (
      <pre className="kit-agent-code">
        <code>{raw}</code>
      </pre>
    ) : null;
  if (!approval.details?.length && approval.rawInput === undefined) return code;
  return (
    <>
      {approval.details?.length ? (
        <dl className="aui-permission-fields">
          {approval.details.map(({ label, value }, i) => (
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
