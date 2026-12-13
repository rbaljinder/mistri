import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.removeItem('mistri:live-tab');
});

test('a reload keeps tab identity, a copied session and denied storage do not', async () => {
  async function open(type: string) {
    vi.resetModules();
    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type } as PerformanceNavigationTiming]);
    const { liveTabId, liveDocumentId } = await import('./liveState.js');
    const tab = liveTabId();
    expect(liveTabId()).toBe(tab);
    return { tab, liveDocumentId };
  }
  const first = await open('navigate');
  const next = await open('reload');
  expect(next.tab).toBe(first.tab);
  expect(next.liveDocumentId).not.toBe(first.liveDocumentId);
  expect((await open('navigate')).tab).not.toBe(first.tab);
  vi.stubGlobal('sessionStorage', {
    getItem() {
      throw new Error('denied');
    },
  });
  expect((await open('reload')).tab).toMatch(/^tab-/);
});
