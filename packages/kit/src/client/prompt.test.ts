/** Prompt loader serialization and chunk-failure recovery (prompt.js). */
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

afterEach(() => {
  cleanup();
  vi.resetModules();
  vi.doUnmock('./components/Prompt.js');
});

test('chunk load failure rejects cleanly without leaving subsequent prompt opens stuck', async () => {
  let attempt = 0;
  vi.doMock('./components/Prompt.js', () => {
    attempt += 1;
    if (attempt === 1) throw new Error('chunk failed');
    return {
      ConfirmDialog: ({ onDone, cancelLabel }: { onDone: (ok: boolean) => void; cancelLabel?: string }) => {
        queueMicrotask(() => onDone(cancelLabel === 'Keep'));
        return null;
      },
    };
  });
  const { confirmFor } = await import('./prompt.js');
  await expect(confirmFor({ title: 'Fail', body: 'Chunk offline' })).rejects.toThrow();

  vi.doUnmock('./components/Prompt.js');
  vi.doMock('./components/Prompt.js', () => ({
    ConfirmDialog: ({ onDone, cancelLabel }: { onDone: (ok: boolean) => void; cancelLabel?: string }) => {
      queueMicrotask(() => onDone(cancelLabel === 'Keep'));
      return null;
    },
  }));
  expect(await confirmFor({ title: 'Retry', body: 'Recovered', cancelLabel: 'Keep' })).toBe(true);
});
