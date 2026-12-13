/** Apply the offline policy to command writes while keeping receipt checks available. */
import { api } from '@mistriwork/kit/client/core.js';
import { requiresConnection } from './commandState.js';

/** Offline policy affects delivery only. A network failure after dispatch remains uncertain. */
export function commandRequest(
  path: '/api/commands/execute' | '/api/commands/status' | '/api/commands/draft' | '/api/commands/proposals/approve',
  body: Record<string, unknown>,
  offline?: 'reject',
) {
  if (offline !== 'reject' || path === '/api/commands/status') return api(path, body);
  const reason = requiresConnection(offline);
  if (reason) throw Object.assign(new Error(reason), { outcome: 'not_applied' });
  return api(path, body, undefined, 'online-only');
}
