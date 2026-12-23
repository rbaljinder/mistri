/**
 * "Copied" is said only once the clipboard has the text. A browser refuses on an insecure origin or a permission
 * denied, and each of these said it had copied anyway.
 */
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { CopyIconButton } from './internal/CopyIconButton.js';
import { CopyField } from './primitives/display.js';
import { CodeEditor } from './primitives/codeAndJsonEditors.js';
import { AiAssistantPanel } from './views/AiAssistantView.js';
import { FileLightbox } from './views/MediaLightbox.js';

const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const clipboard = (value: unknown) => Object.defineProperty(navigator, 'clipboard', { configurable: true, value });
afterEach(() => {
  cleanup();
  if (original) Object.defineProperty(navigator, 'clipboard', original);
  else delete (navigator as { clipboard?: unknown }).clipboard;
});

const buttons: Array<[string, ReactElement, RegExp]> = [
  ['an icon button', <CopyIconButton text="wh_9f8a" />, /^Copy value$/],
  ['a copy field', <CopyField value="wh_9f8a" ariaLabel="Key" />, /^Copy$/],
  ['the code editor', <CodeEditor value="wh_9f8a" onValueChange={() => {}} ariaLabel="Script" />, /^Copy code$/],
  [
    "an assistant's reply",
    <AiAssistantPanel messages={[{ id: 'm1', role: 'assistant', content: 'wh_9f8a' } as never]} />,
    /^Copy response$/,
  ],
  [
    "a file's preview",
    <FileLightbox open onOpenChange={() => {}} items={[{ id: 'f1', name: 'keys.txt', size: 7, codePreview: 'wh_9f8a' } as never]} />,
    /^Copy$/,
  ],
];

test.each(buttons)('%s says Copied only when the clipboard took the text', async (_name, element, copy) => {
  render(element);
  const press = async () => {
    fireEvent.click(screen.getByRole('button', { name: copy }));
    await act(async () => {});
  };
  clipboard(undefined);
  await press();
  expect(screen.queryByRole('button', { name: /^Copied/ })).toBeNull();
  const refuse = vi.fn(() => Promise.reject(new Error('denied')));
  clipboard({ writeText: refuse });
  await press();
  expect(refuse).toHaveBeenCalledWith('wh_9f8a');
  expect(screen.queryByRole('button', { name: /^Copied/ })).toBeNull();
  clipboard({ writeText: async () => {} });
  await press();
  expect(screen.getByRole('button', { name: /^Copied/ })).toBeInTheDocument();
});
