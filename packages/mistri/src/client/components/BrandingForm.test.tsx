import { Activity } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { THEME_PRESETS, themePreset } from '../../../../engine/src/shared/themePresets.js';

const api = vi.hoisted(() => vi.fn());
vi.mock('../../../../kit/src/client/core.js', () => ({ api }));

const app = vi.hoisted(() => ({ name: 'Depot' }));
vi.mock('../appState.js', async (original) => ({ ...(await original<typeof import('../appState.js')>()), activeApp: () => app }));

import { BrandingForm } from './BrandingForm.js';

const state = (editor: boolean, branding: Record<string, unknown> = {}) => ({
  branding,
  revision: 0,
  editor,
  allow: ['name', 'logo', 'accent', 'density'],
  themes: [themePreset('mono')],
});

beforeEach(() => api.mockReset());
afterEach(() => cleanup());

test('a member who is not an editor reads the branding and cannot change it', async () => {
  api.mockResolvedValueOnce(state(false, { name: 'North Co' }));
  render(<BrandingForm />);
  expect(await screen.findByText("Only this organization's admins can change its branding.")).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: /Name/ })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  expect(api).toHaveBeenCalledWith('/api/branding', {});
});

test('an editor sees the draft in the preview, an unreadable accent holds the save, and a save sends only what the App allows', async () => {
  api.mockResolvedValueOnce(state(true));
  render(<BrandingForm />);
  const name = await screen.findByRole('textbox', { name: /Name/ });
  fireEvent.change(name, { target: { value: 'North Co' } });
  const preview = screen.getByRole('region', { name: 'Preview' });
  expect(within(preview).getAllByText('North Co').length).toBeGreaterThan(0);

  const [, typed] = screen.getAllByLabelText('Accent color');
  fireEvent.change(typed!, { target: { value: '#f5f5f5' } });
  expect(await screen.findByText(/This accent is too light/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

  fireEvent.change(typed!, { target: { value: '#1d4ed8' } });
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  expect(preview.style.getPropertyValue('--bp-accent')).toBe('#1d4ed8');

  api.mockResolvedValueOnce({ ...state(true, { name: 'North Co', accent: { light: '#1d4ed8', dark: '#9db8f2' } }), revision: 1 });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(2));
  const [address, body] = api.mock.calls[1]!;
  expect(address).toBe('/api/branding/save');
  expect(body).toEqual({ branding: { name: 'North Co', accent: expect.objectContaining({ light: '#1d4ed8' }) }, revision: 0 });
  expect(await screen.findByText('Saved. Your people see it on their next page.')).toBeInTheDocument();
});

test("the server's refusal is said beside the field it names", async () => {
  api.mockResolvedValueOnce(state(true));
  render(<BrandingForm />);
  fireEvent.change(await screen.findByRole('textbox', { name: /Name/ }), { target: { value: 'North Co' } });
  api.mockResolvedValueOnce({
    error: 'The name must be one line of at most 80 characters, without < or >.',
    errors: [{ field: 'name', message: 'The name must be one line of at most 80 characters, without < or >.' }],
    code: 'branding_refused',
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect((await screen.findAllByText('The name must be one line of at most 80 characters, without < or >.')).length).toBeGreaterThan(0);
});

test('the dark logo is offered only beside a logo, and removing it sends null for it alone', async () => {
  const light = { hash: 'a'.repeat(64), type: 'image/png' };
  api.mockResolvedValueOnce(state(true));
  const bare = render(<BrandingForm />);
  await screen.findByRole('textbox', { name: /Name/ });
  expect(screen.queryByText('For a dark bar')).toBeNull();
  bare.unmount();

  api.mockResolvedValueOnce(state(true, { logo: light, logoDark: { hash: 'b'.repeat(64), type: 'image/png' } }));
  render(<BrandingForm />);
  expect(await screen.findByText('For a dark bar')).toBeInTheDocument();
  // The logo's Remove comes first, the dark logo's after it.
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[1]!);
  api.mockResolvedValueOnce({ ...state(true, { logo: light }), revision: 1 });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(3));
  const [, body] = api.mock.calls[2]!;
  expect(body).toEqual({ branding: {}, revision: 0, darkLogo: null });
});

test("the preview's record is called by the App's own name, not a stock company", async () => {
  api.mockResolvedValueOnce(state(true, {}));
  render(<BrandingForm />);
  await screen.findByRole('textbox', { name: /Name/ });
  const preview = screen.getByRole('region', { name: 'Preview' });
  expect(within(preview).getAllByText('Depot').length).toBeGreaterThan(1);
  expect(within(preview).queryByText('Acme Corporation')).toBeNull();
});

test('a font is offered where the App allows it, from the closed set, and a save sends its name alone', async () => {
  api.mockResolvedValueOnce({ ...state(true), allow: ['font'] });
  render(<BrandingForm />);
  const trigger = await screen.findByRole('button', { name: /^Font\b/ });
  expect(trigger).toHaveTextContent('The App’s');
  await userEvent.click(trigger);
  expect(screen.getAllByRole('option').map((option) => option.textContent?.replace('✓', ''))).toEqual(['The App’s', 'Inter', 'Barlow']);
  await userEvent.click(screen.getByRole('option', { name: 'Inter' }));
  api.mockResolvedValueOnce({ ...state(true, { font: 'Inter' }), allow: ['font'], revision: 1 });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(2));
  expect(api.mock.calls[1]![1]).toEqual({ branding: { font: 'Inter' }, revision: 0 });
});

test('a form whose App does not allow a font shows none', async () => {
  api.mockResolvedValueOnce(state(true));
  render(<BrandingForm />);
  await screen.findByRole('textbox', { name: /Name/ });
  expect(screen.queryByRole('button', { name: /^Font\b/ })).toBeNull();
});

test('the live mini-preview toggles between Desktop and Sign-in modes and reflects draft swatches and themes before saving', async () => {
  const user = userEvent.setup();
  const [firstTheme, secondTheme] = THEME_PRESETS;
  api.mockResolvedValueOnce({
    ...state(true),
    allow: ['name', 'accent', 'preset'],
    themes: [firstTheme!, secondTheme!],
  });
  render(<BrandingForm />);
  const name = await screen.findByRole('textbox', { name: /Name/ });
  fireEvent.change(name, { target: { value: 'Northstar Ops' } });

  const preview = screen.getByRole('region', { name: 'Preview' });
  expect(within(preview).getByText('Northstar Ops')).toBeInTheDocument();
  expect(within(preview).getByRole('button', { name: 'Desktop' })).toHaveAttribute('aria-pressed', 'true');

  await user.click(screen.getByRole('button', { name: 'Use accent color #1d4ed8' }));
  expect(preview.style.getPropertyValue('--bp-accent')).toBe('#1d4ed8');

  await user.click(within(preview).getByRole('button', { name: 'Sign-in' }));
  expect(within(preview).getByRole('button', { name: 'Sign-in' })).toHaveAttribute('aria-pressed', 'true');
  expect(within(preview).getByText('Sign in to Northstar Ops')).toBeInTheDocument();

  const secondBtn = screen.getByRole('button', { name: secondTheme!.label });
  await user.click(secondBtn);
  expect(secondBtn).toHaveAttribute('aria-pressed', 'true');
  expect(within(preview).getByText(new RegExp(`Theme: ${secondTheme!.label}`))).toBeInTheDocument();
});

test('a draft and its unsaved logo are kept when the page is hidden and shown again', async () => {
  const live = new Set<string>();
  let made = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    const url = `blob:logo-${++made}`;
    live.add(url);
    return url;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => void live.delete(url));
  try {
    api.mockImplementation(async () => state(true, { name: 'North Co' }));
    const page = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <BrandingForm />
      </Activity>
    );
    const { container, rerender, unmount } = render(page('visible'));
    fireEvent.change(await screen.findByRole('textbox', { name: /Name/ }), { target: { value: 'North & Co' } });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(['logo'], 'a.png')] } });
    const drawn = () => container.querySelector<HTMLImageElement>('.branding-form-logo-box img')?.getAttribute('src') ?? '';
    await vi.waitFor(() => expect(live.has(drawn())).toBe(true));
    await act(async () => rerender(page('hidden')));
    await act(async () => rerender(page('visible')));
    expect(screen.getByRole('textbox', { name: /Name/ })).toHaveValue('North & Co');
    expect(live.has(drawn())).toBe(true);
    unmount();
    expect(live.size).toBe(0);
  } finally {
    vi.restoreAllMocks();
  }
});

test('the logo chosen last is the one kept, however long an earlier one takes to read', async () => {
  vi.spyOn(URL, 'createObjectURL').mockImplementation((file) => `blob:${(file as File).name}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  try {
    api.mockResolvedValueOnce(state(true));
    const { container } = render(<BrandingForm />);
    await screen.findByRole('textbox', { name: /Name/ });
    const input = container.querySelector('input[type="file"]')!;
    const slow = new File(['slow'], 'slow.png');
    let read!: (bytes: ArrayBuffer) => void;
    slow.arrayBuffer = () => new Promise((done) => (read = done));
    fireEvent.change(input, { target: { files: [slow] } });
    fireEvent.change(input, { target: { files: [new File(['quick'], 'quick.png')] } });
    const drawn = () => container.querySelector('.branding-form-logo-box img')?.getAttribute('src');
    await vi.waitFor(() => expect(drawn()).toBe('blob:quick.png'));
    await act(async () => read(new TextEncoder().encode('slow').buffer as ArrayBuffer));
    expect(drawn()).toBe('blob:quick.png');
  } finally {
    vi.restoreAllMocks();
  }
});

test("a save somebody else's beat keeps this person's changes over theirs, and goes on from what is stored", async () => {
  const accent = (light: string) => ({ light, dark: '#9db8f2' });
  const changed = Object.assign(new Error('Someone else changed this branding.'), { status: 409, code: 'branding_changed' });
  api.mockResolvedValueOnce({ ...state(true, { name: 'North', accent: accent('#1d4ed8') }), revision: 4 });
  render(<BrandingForm />);
  const name = await screen.findByRole('textbox', { name: /Name/ });
  fireEvent.change(name, { target: { value: 'North & Co' } });

  api.mockRejectedValueOnce(changed);
  api.mockResolvedValueOnce({ ...state(true, { name: 'Northern', accent: accent('#6d28d9'), density: 'compact' }), revision: 5 });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText(/Someone else saved this branding first/)).toBeInTheDocument();
  expect(name).toHaveValue('North & Co');

  api.mockResolvedValueOnce({ ...state(true, { name: 'North & Co' }), revision: 6 });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(4));
  expect(api.mock.calls[1]).toEqual(['/api/branding/save', expect.objectContaining({ revision: 4 })]);
  expect(api.mock.calls[3]).toEqual([
    '/api/branding/save',
    { branding: { name: 'North & Co', accent: accent('#6d28d9'), density: 'compact' }, revision: 5 },
  ]);
});

test('a refused save whose newer branding cannot be read says why, with the draft kept', async () => {
  api.mockResolvedValueOnce(state(true, { name: 'North' }));
  render(<BrandingForm />);
  const name = await screen.findByRole('textbox', { name: /Name/ });
  fireEvent.change(name, { target: { value: 'North & Co' } });
  api.mockRejectedValueOnce(Object.assign(new Error('Someone else changed this branding.'), { code: 'branding_changed' }));
  api.mockRejectedValueOnce(new Error('Offline.'));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Someone else changed this branding.')).toBeInTheDocument();
  expect(name).toHaveValue('North & Co');
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
});
