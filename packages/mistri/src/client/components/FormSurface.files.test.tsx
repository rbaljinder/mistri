/**
 * A form filled in while a file of it is still being sent. The file is laid over the answers as they stand when it is
 * held, not as they stood when it was picked: what was typed meanwhile, a row taken away and a step gone on to are the
 * person's. Nothing is sent while a file is on its way, since what was sent would not hold it.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render as mount, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import type { AppCommandField } from '../../shared/command.js';
import { FormSurface, formArrives, type FormPresentation } from './FormSurface.js';

class FakeXhr {
  static sent: FakeXhr[] = [];
  upload = {};
  onload: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 0;
  responseText = '';
  open() {}
  setRequestHeader() {}
  send() {
    FakeXhr.sent.push(this);
  }
  abort() {
    this.onabort?.();
  }
}
const png = (name: string) => new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });
const ID = (n: number) => String(n).repeat(43);
/** The nth file's upload is answered: held, under an id of its own. */
const held = async (n: number) => {
  const xhr = FakeXhr.sent[n - 1]!;
  xhr.status = 200;
  xhr.responseText = JSON.stringify({ id: ID(n), name: `${n}.png`, type: 'image/png', size: 4 });
  await act(async () => xhr.onload?.());
};
const pick = async (input: Element, n: number) => {
  fireEvent.change(input, { target: { files: [png(`${n}.png`)] } });
  await waitFor(() => expect(FakeXhr.sent).toHaveLength(n));
};
const pickers = async (count: number) => {
  await waitFor(() => expect(document.querySelectorAll('input[type=file]')).toHaveLength(count));
  return [...document.querySelectorAll('input[type=file]')];
};

const note: AppCommandField = { name: 'note', label: 'Note', type: 'text' };
const photos = { name: 'photos', label: 'Photos', type: 'files', max: 5 } as AppCommandField;
const rooms = {
  name: 'rooms',
  label: 'Rooms',
  type: 'group',
  repeat: { min: 0, max: 5 },
  fields: [{ name: 'room', label: 'Room', type: 'text' }, photos],
} as unknown as AppCommandField;
const submit = vi.fn(async () => ({ receipt: { id: 'r1', status: 'applied' as const } }));
const draw = async (form: Partial<FormPresentation>) => {
  const whole = { id: 'repair', label: 'Repair', input: [photos, note], ...form } as FormPresentation;
  await formArrives(whole);
  const ui: ReactElement = (
    <FormSurface form={whole} appName="Lintel" submit={submit as never} visitor={{ app: 'lintel' }} held={{ form: 'repair' }} />
  );
  mount(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
};
const type = (label: string | RegExp, value: string, at = 0) =>
  fireEvent.change(screen.getAllByLabelText(label)[at]!, { target: { value } });
const input = () => (submit.mock.calls as unknown as [string, Record<string, unknown>][])[0]![1];

beforeEach(() => {
  FakeXhr.sent = [];
  submit.mockClear();
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('what is typed while a file is being sent stays typed once it is held', async () => {
  await draw({});
  await pick((await pickers(1))[0]!, 1);
  type(/Note/, 'The tap drips at night');
  await held(1);
  expect(screen.getByLabelText(/Note/)).toHaveValue('The tap drips at night');
  fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
  await waitFor(() => expect(submit).toHaveBeenCalled());
  expect(input()).toEqual({ photos: [ID(1)], note: 'The tap drips at night' });
});

test('a form is not sent while a file of it is on its way, and says so', async () => {
  await draw({});
  await pick((await pickers(1))[0]!, 1);
  fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
  await act(async () => {});
  expect(submit).not.toHaveBeenCalled();
  expect(screen.getByText(/still being sent/)).toBeInTheDocument();
  await held(1);
  fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
  await waitFor(() => expect(submit).toHaveBeenCalled());
  expect(input()).toMatchObject({ photos: [ID(1)] });
});

test('a file cancelled, or refused, no longer holds the form back', async () => {
  await draw({});
  await pick((await pickers(1))[0]!, 1);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('progressbar')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
  await waitFor(() => expect(submit).toHaveBeenCalled());
});

test('two rows’ files sent at once each land in their own row, and a row taken away stays away', async () => {
  await draw({ input: [rooms] });
  for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole('button', { name: 'Add row to Rooms' }));
  const inputs = await pickers(3);
  ['Hall', 'Bath', 'Attic'].forEach((name, i) => type(/Room/, name, i));
  await pick(inputs[1]!, 1);
  await pick(inputs[2]!, 2);
  fireEvent.click(screen.getByRole('button', { name: 'Remove row 1 of Rooms' }));
  await held(2);
  await held(1);
  fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
  await waitFor(() => expect(submit).toHaveBeenCalled());
  expect(input()).toEqual({
    rooms: [
      { room: 'Bath', photos: [ID(1)] },
      { room: 'Attic', photos: [ID(2)] },
    ],
  });
});

test('a file of a row taken away lands nowhere', async () => {
  await draw({ input: [rooms] });
  for (let i = 0; i < 2; i++) fireEvent.click(screen.getByRole('button', { name: 'Add row to Rooms' }));
  const inputs = await pickers(2);
  ['Hall', 'Bath'].forEach((name, i) => type(/Room/, name, i));
  await pick(inputs[0]!, 1);
  fireEvent.click(screen.getByRole('button', { name: 'Remove row 1 of Rooms' }));
  await held(1);
  fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
  await waitFor(() => expect(submit).toHaveBeenCalled());
  expect((input().rooms as unknown[]).length).toBe(1);
  expect(input()).toMatchObject({ rooms: [{ room: 'Bath' }] });
  expect(JSON.stringify(input())).not.toContain(ID(1));
});

test('a file still being sent when the next step opens is on the form, and the next step’s answers with it', async () => {
  await draw({
    steps: [
      { id: 'what', label: 'What', fields: ['photos'] },
      { id: 'more', label: 'More', fields: ['note'] },
    ],
  });
  await pick((await pickers(1))[0]!, 1);
  fireEvent.click(screen.getByRole('button', { name: /Next|Continue/ }));
  type(await screen.findByLabelText(/Note/).then(() => /Note/), 'Upstairs');
  await held(1);
  expect(screen.getByLabelText(/Note/)).toHaveValue('Upstairs');
  fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
  await waitFor(() => expect(submit).toHaveBeenCalled());
  expect(input()).toEqual({ photos: [ID(1)], note: 'Upstairs' });
});

test('a step whose needed file is still on its way says that, not that the file is missing', async () => {
  await draw({
    input: [{ name: 'photos', label: 'Photos', type: 'files', max: 5, required: true } as unknown as AppCommandField, note],
    steps: [
      { id: 'what', label: 'What', fields: ['photos'] },
      { id: 'more', label: 'More', fields: ['note'] },
    ],
  });
  fireEvent.click(screen.getByRole('button', { name: /Next|Continue/ }));
  expect(await screen.findByText(/Photos is required/)).toBeInTheDocument();
  await pick((await pickers(1))[0]!, 1);
  fireEvent.click(screen.getByRole('button', { name: /Next|Continue/ }));
  expect(await screen.findByText(/still being sent/)).toBeInTheDocument();
  expect(screen.queryByText(/Photos is required/)).toBeNull();
  await held(1);
  await waitFor(() => expect(screen.queryByText(/still being sent/)).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: /Next|Continue/ }));
  expect(await screen.findByLabelText(/Note/)).toBeInTheDocument();
});
