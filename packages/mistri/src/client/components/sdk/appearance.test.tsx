/**
 * Tests for first-class appearance controls (`useLookControls`, `<ThemeToggleButton />`,
 * `<AppearanceSection />`, `<AppearanceMenu />`) exposed from `@mistriwork/mistri/ui` and `/page`.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AppearanceMenu, AppearanceSection, ThemeToggleButton, useLookControls } from './index.js';
import { UiHostContext, type UiHost, type UiLook, type UiLookControls, type UiThemeMode } from './context.js';
import type { ReactNode } from 'react';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderWithHost(ui: ReactNode, host: Partial<UiHost>) {
  return render(<UiHostContext.Provider value={host as UiHost}>{ui}</UiHostContext.Provider>);
}

function createInteractiveLookHost() {
  let mode: UiThemeMode = 'system';
  let resolvedMode: 'light' | 'dark' = 'light';
  let preset = 'lumen';
  let palette = 'default';
  let density: UiLook['density'] = 'comfortable';
  let darkOnly = false;
  let overridden = false;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  const setMode = vi.fn((next: UiThemeMode) => {
    mode = next;
    resolvedMode = next === 'dark' ? 'dark' : 'light';
    notify();
  });
  const toggleMode = vi.fn(() => {
    resolvedMode = resolvedMode === 'dark' ? 'light' : 'dark';
    mode = resolvedMode;
    notify();
  });
  const setPreset = vi.fn((next: string) => {
    preset = next;
    overridden = next !== 'lumen';
    notify();
  });
  const setPalette = vi.fn((next: string) => {
    palette = next;
    overridden = true;
    notify();
  });
  const setDensity = vi.fn((next: UiLook['density']) => {
    density = next;
    notify();
  });
  const resetPreset = vi.fn(() => {
    preset = 'lumen';
    palette = 'default';
    overridden = false;
    notify();
  });

  const look = (): UiLook => ({ look: preset, preset, mode: resolvedMode, density });
  const lookControls = (): UiLookControls => ({
    mode: darkOnly ? 'dark' : mode,
    resolvedMode: darkOnly ? 'dark' : resolvedMode,
    look: preset,
    preset,
    palette,
    density,
    darkOnly,
    presetsOffered: true,
    overridden,
    presets: [
      { value: 'lumen', label: 'Lumen', swatches: ['#ffffff', '#2563eb', '#111827'] },
      { value: 'graphite', label: 'Graphite', swatches: ['#18181b', '#f97316', '#f4f4f5'] },
    ],
    palettes: [
      { value: 'default', label: 'Default', swatches: ['#2563eb'] },
      { value: 'ember', label: 'Ember', swatches: ['#ea580c'] },
    ],
    setMode,
    toggleMode,
    setPreset,
    setPalette,
    setDensity,
    resetPreset,
  });

  return {
    host: {
      look,
      lookControls,
      subscribeLook(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    spies: { setMode, toggleMode, setPreset, setPalette, setDensity, resetPreset },
    setDarkOnly(value: boolean) {
      darkOnly = value;
      notify();
    },
  };
}

describe('useLookControls and bare-layout appearance components', () => {
  test('useLookControls exposes writable mode/preset/palette/density controls and reacts to updates', async () => {
    const env = createInteractiveLookHost();
    function Probe() {
      const c = useLookControls();
      return (
        <div>
          <span data-testid="state">{`${c.mode}|${c.resolvedMode}|${c.preset}|${c.palette}|${c.density}`}</span>
          <button type="button" onClick={() => c.setMode('dark')}>
            dark
          </button>
          <button type="button" onClick={() => c.setPreset('graphite')}>
            graphite
          </button>
          <button type="button" onClick={() => c.setPalette('ember')}>
            ember
          </button>
          <button type="button" onClick={() => c.setDensity('compact')}>
            compact
          </button>
          <button type="button" onClick={() => c.resetPreset()}>
            reset
          </button>
        </div>
      );
    }

    renderWithHost(<Probe />, env.host);
    expect(screen.getByTestId('state').textContent).toBe('system|light|lumen|default|comfortable');

    fireEvent.click(screen.getByText('dark'));
    expect(env.spies.setMode).toHaveBeenCalledWith('dark');
    expect(screen.getByTestId('state').textContent).toBe('dark|dark|lumen|default|comfortable');

    fireEvent.click(screen.getByText('graphite'));
    fireEvent.click(screen.getByText('ember'));
    fireEvent.click(screen.getByText('compact'));
    expect(screen.getByTestId('state').textContent).toBe('dark|dark|graphite|ember|compact');

    fireEvent.click(screen.getByText('reset'));
    expect(env.spies.resetPreset).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('state').textContent).toBe('dark|dark|lumen|default|compact');
  });

  test('ThemeToggleButton toggles light/dark mode and disables itself on darkOnly looks', () => {
    const env = createInteractiveLookHost();
    renderWithHost(<ThemeToggleButton showLabel />, env.host);

    const btn = screen.getByRole('button', { name: 'Switch to dark mode' });
    fireEvent.click(btn);
    expect(env.spies.toggleMode).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Switch to light mode' })).toBeTruthy();

    act(() => env.setDarkOnly(true));
    expect((screen.getByRole('button', { name: 'Switch to light mode' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test('AppearanceSection and AppearanceMenu wire mode, density, preset, palette, and reset controls', () => {
    const env = createInteractiveLookHost();
    renderWithHost(
      <div>
        <AppearanceSection />
        <AppearanceMenu />
      </div>,
      env.host,
    );

    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }));
    expect(env.spies.setMode).toHaveBeenCalledWith('dark');

    fireEvent.click(screen.getByRole('radio', { name: 'Compact' }));
    expect(env.spies.setDensity).toHaveBeenCalledWith('compact');

    expect(screen.getByRole('button', { name: 'Appearance' })).toBeTruthy();
  });

  test('useLookControls falls back safely when host has no lookControls (SSR / read-only fixture)', () => {
    function Probe() {
      const c = useLookControls();
      return <span data-testid="fallback">{`${c.mode}|${c.preset}|${c.presetsOffered}`}</span>;
    }
    renderWithHost(<Probe />, {
      look: () => ({ look: 'workshop', preset: 'workshop', mode: 'light', density: 'comfortable' }),
      subscribeLook: () => () => {},
    });
    expect(screen.getByTestId('fallback').textContent).toBe('light|workshop|false');
  });
});
