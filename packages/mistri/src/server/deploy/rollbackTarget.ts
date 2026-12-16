/** Select the last compatible deployment for rollback and for recovery advice after a failed rollout. */
import type { DeployRow } from './types.js';

/** Both the failure message and the rollback command use this newest-first ledger. */
export function rollbackTarget(
  rows: readonly DeployRow[],
  wanted: string | undefined,
  versionLabel = 'Worker version',
): { target: DeployRow } | { refusal: string } {
  const deploys = rows.filter((row) => !row.rollbackOf);
  let target: DeployRow | undefined;
  if (wanted) {
    const matches = deploys.filter((row) => row.id.startsWith(wanted));
    target = matches.find((row) => row.id === wanted);
    if (!target && matches.length > 1) return { refusal: `ambiguous deploy id "${wanted}". Supply the full deploy id.` };
    target ??= matches[0];
    if (!target) return { refusal: `no recorded deploy "${wanted}".` };
  } else {
    if (rows[0]?.result === 'running') return { refusal: 'the latest deployment is still running. Verify its status before rolling back.' };
    const good = rows.find((row) => row.result === 'ok');
    // After failure recover the last working version. After success step back from
    // the active original deploy, including when a rollback made it active.
    const index = good ? deploys.findIndex((row) => row.id === (good.rollbackOf ?? good.id)) : -1;
    if (index >= 0) {
      target = rows[0].result === 'failed' ? deploys[index] : deploys.slice(index + 1).find((row) => row.result === 'ok');
    }
    if (!target) return { refusal: 'there is no earlier successful deploy recorded to roll back to.' };
  }
  if (target.result !== 'ok')
    return { refusal: `deploy ${target.id.slice(0, 8)} did not succeed (${target.result}), so it is not a version to return to.` };
  if (!target.workerVersion)
    return { refusal: `deploy ${target.id.slice(0, 8)} recorded no ${versionLabel}, so rollback cannot return to it.` };
  // Timestamps have millisecond precision. A tie cannot prove that the target is safe.
  const barrier = rows.find((row) => row.id !== target.id && row.startedAt >= target.startedAt && row.contract);
  if (barrier) {
    const detail = barrier.migrations.length
      ? `applied a contract migration (${barrier.migrations.join(', ')})`
      : 'may have applied a contract migration. Check migration history';
    return {
      refusal: `deploy ${barrier.id.slice(0, 8)} ${detail}. Migrations only go forward. Roll forward with a fix instead.`,
    };
  }
  return { target };
}
