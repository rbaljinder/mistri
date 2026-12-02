/**
 * When an App-only shell fails to load `/api/app` (for example a 500 or an empty `app: null` payload),
 * `loadAppNav()` reports the failure back to the boot/switch caller so the shell shows the unavailable screen
 * instead of silently falling back to the raw Workbench.
 */
import { beforeEach, expect, test, vi } from 'vitest';

const api = vi.fn();
vi.mock('../../../kit/src/client/core.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  api,
  state: { activeConnection: 'desk', schema: null, stack: [], page: 0 },
}));
vi.mock('../../../kit/src/client/requestIdentity.js', () => ({
  appRequestScope: () => true,
}));
vi.mock('../../../kit/src/client/messages.js', () => ({
  setMessageScope: vi.fn(async () => {}),
  defineMessages: (m: Record<string, string>) => (k: string) => m[k] ?? k,
}));

const { loadAppNav } = await import('./appNavigation.js');
const { activeApp } = await import('./appState.js');

beforeEach(() => {
  api.mockReset();
});

test('loadAppNav returns the error message when /api/app rejects under App request scope', async () => {
  api.mockRejectedValueOnce(new Error('HTTP 500: Internal server error'));
  const failure = await loadAppNav();
  expect(activeApp()).toBeNull();
  expect(failure).toBe('HTTP 500: Internal server error');
});

test('loadAppNav returns loadError when /api/app returns app: null under App request scope', async () => {
  api.mockResolvedValueOnce({ appId: 'desk', app: null, loadError: 'App configuration failed to load.' });
  const failure = await loadAppNav();
  expect(activeApp()).toBeNull();
  expect(failure).toBe('App configuration failed to load.');
});
