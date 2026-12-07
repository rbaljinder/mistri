/**
 * Wave C (C6) kit tests: `mount.tsx` observer lifecycle on explicit unmount and `gridArrange.ts` persistence/visibility/reset.
 */
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, unmount, unmountAll } from './mount.js';
import {
  applyVisibleColumns,
  clearGridArrangement,
  isCustomArrangement,
  readGridArrangement,
  writeGridArrangement,
} from './gridArrange.js';

afterEach(() => {
  unmountAll();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('C6: mount observer lifecycle and gridArrange persistence', () => {
  it('disconnects MutationObserver once all explicitly mounted roots unmount', () => {
    const disconnectSpy = vi.spyOn(MutationObserver.prototype, 'disconnect');
    const observeSpy = vi.spyOn(MutationObserver.prototype, 'observe');

    const host = document.createElement('div');
    document.body.append(host);
    const stop = mount(host, createElement('span', null, 'Hello'));
    expect(observeSpy).toHaveBeenCalledTimes(1);

    stop();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    const host2 = document.createElement('div');
    document.body.append(host2);
    mount(host2, createElement('span', null, 'Again'));
    expect(observeSpy).toHaveBeenCalledTimes(2);
    unmount(host2);
    expect(disconnectSpy).toHaveBeenCalledTimes(2);

    host.remove();
    host2.remove();
  });

  it('persists, filters, and resets grid column arrangements safely', () => {
    expect(applyVisibleColumns(['id', 'name', 'status'], ['status'])).toEqual(['id', 'name']);
    // Never hides the last remaining column.
    expect(applyVisibleColumns(['id', 'name'], ['id', 'name'])).toEqual(['id']);

    expect(isCustomArrangement({ order: null, widths: {}, hidden: [] })).toBe(false);
    expect(isCustomArrangement({ order: ['name', 'id'], widths: {}, hidden: [] })).toBe(true);

    writeGridArrangement('compass:leads', { order: ['name', 'id'], widths: { name: 220 }, hidden: ['status'] });
    expect(readGridArrangement('compass:leads')).toEqual({
      order: ['name', 'id'],
      widths: { name: 220 },
      hidden: ['status'],
    });

    clearGridArrangement('compass:leads');
    expect(readGridArrangement('compass:leads')).toEqual({ order: null, widths: {}, hidden: [] });
  });
});
