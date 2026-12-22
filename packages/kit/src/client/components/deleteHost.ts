/** What the delete button and its confirmation both speak: the server's report, and the host that draws the trigger. */
interface Impact {
  table: string;
  count: number;
  onDelete?: string;
}
export interface Report {
  impact?: Impact[];
  deleted?: boolean | null;
  outcome?: string;
  errors?: Array<{ message: string }>;
  undoId?: unknown;
}
export type DeleteState = 'pending' | 'uncertain' | 'applied' | 'rejected';
export interface DeleteButtonHost {
  /** Supplemental generation/authority predicate. Never replaces URL/session fences. */
  isCurrent: () => boolean;
  onDeleted: () => void;
  /** Store synchronously before confirmation closes. Pending/uncertain must
   * block voluntary host exit/replacement; unmount is NOT settlement. No idle
   * notification is emitted on cleanup. Retirement belongs to the host. */
  onStateChange: (state: DeleteState) => void;
}
export const hostCurrent = (host?: DeleteButtonHost) => {
  try {
    return host === undefined || host.isCurrent() === true;
  } catch {
    return false;
  }
};
