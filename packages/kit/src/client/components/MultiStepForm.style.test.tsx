/** The intake style's sheets are a request like any other: a form whose sheets did not come can still be filled in. */
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

afterEach(cleanup);

test('a form whose style did not load is drawn without it', async () => {
  vi.resetModules();
  vi.doMock('./intakeStyle.js', () => {
    throw new Error('Failed to fetch dynamically imported module');
  });
  const { MultiStepForm } = await import('./MultiStepForm.js');
  const said = vi.spyOn(console, 'error').mockImplementation(() => {});
  render(
    <MultiStepForm style="intake" steps={[{ id: 'who', label: 'Who you are', fields: ['name'] }]}>
      {() => <input aria-label="Name" />}
    </MultiStepForm>,
  );
  expect(await screen.findByRole('textbox', { name: 'Name' })).toBeInTheDocument();
  expect(said).toHaveBeenCalled();
  said.mockRestore();
  vi.doUnmock('./intakeStyle.js');
});
