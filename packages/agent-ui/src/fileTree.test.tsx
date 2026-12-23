/** A directory opened in the file tree is told to the host once, however often React runs the updater behind it. */
import { StrictMode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { DefaultFileTree } from './fileTree.js';

afterEach(cleanup);

test('a host that loads a directory as it opens is asked once, under StrictMode too', async () => {
  const told = vi.fn();
  render(
    <StrictMode>
      <DefaultFileTree paths={['src/index.ts']} onSelect={() => {}} onToggleDirectory={told} />
    </StrictMode>,
  );
  await userEvent.click(screen.getByRole('button', { name: /src/ }));
  expect(screen.getByText('index.ts')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: /src/ }));
  expect(screen.queryByText('index.ts')).toBeNull();
  expect(told.mock.calls).toEqual([
    ['src', true],
    ['src', false],
  ]);
});
