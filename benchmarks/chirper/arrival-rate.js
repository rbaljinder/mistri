// k6 initializes a separate JS runtime per VU. A small shared host can spend
// more time preparing idle VUs than driving a low-rate measurement.
export function allocation(share, requested = __ENV.CHIRPER_PREALLOCATED_VUS ?? '200') {
  const budget = Number(requested);
  if (!Number.isInteger(budget) || budget < 1 || budget > 1000)
    throw new Error('CHIRPER_PREALLOCATED_VUS must be an integer from 1 to 1000');
  return {
    preAllocatedVUs: Math.max(4, Math.round((budget * share) / 100)),
    maxVUs: Math.max(20, Math.round((1000 * share) / 100)),
  };
}
