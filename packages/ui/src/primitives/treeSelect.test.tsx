/**
 * TreeSelect with several values: its tree is given only what a search leaves, so what a tick there answers must be
 * put with the values the search hides, and what a search opened is not what the reader left open.
 */
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { TreeSelect } from './dateTimeAndTreePickers.js';

afterEach(cleanup);

const options = [
  {
    value: 'parts',
    label: 'Parts',
    children: [
      { value: 'bolt', label: 'Bolt' },
      { value: 'gasket', label: 'Gasket' },
    ],
  },
  {
    value: 'tools',
    label: 'Tools',
    children: [
      { value: 'wrench', label: 'Wrench' },
      { value: 'hammer', label: 'Hammer' },
    ],
  },
];

async function openTree(checkStrategy: 'cascade' | 'independent', defaultValue: string[], more: object = {}) {
  const user = userEvent.setup();
  const told = vi.fn();
  render(
    <TreeSelect
      multiple
      ariaLabel="Kinds"
      options={options}
      checkStrategy={checkStrategy}
      defaultValue={defaultValue}
      onValueChange={told}
      {...more}
    />,
  );
  await user.click(screen.getByRole('button', { name: /^Kinds/ }));
  const search = await screen.findByRole('searchbox');
  const tick = async (name: string) => {
    const row = screen.getByRole('treeitem', { name: new RegExp(`^${name}`) });
    await user.click(row.querySelector('.nx-tree-select-checkbox')!);
  };
  return { user, search, tick, values: () => told.mock.lastCall?.[0] as string[] | undefined };
}

test.each(['cascade', 'independent'] as const)('%s: a tick in a search keeps the values the search hides', async (strategy) => {
  const { user, search, tick, values } = await openTree(strategy, ['bolt']);
  await user.type(search, 'wrench');
  expect(screen.queryByText('Gasket')).toBeNull();
  await tick('Wrench');
  expect(values()).toEqual(['bolt', 'wrench']);
});

test('cascade: a branch with one child in sight is not chosen whole by it, nor kept whole once it is unticked', async () => {
  const { user, search, tick, values } = await openTree('cascade', []);
  await user.type(search, 'wrench');
  await tick('Wrench');
  expect(values()).toEqual(['wrench']);
  await user.clear(search);
  await user.type(search, 'hammer');
  await tick('Hammer');
  expect(values()).toEqual(['tools']);
  await tick('Hammer');
  expect(values()).toEqual(['wrench']);
});

test('cascade: with no search a branch stands for its leaves, and a value the tree does not hold is kept', async () => {
  const { tick, values } = await openTree('cascade', ['retired', 'bolt']);
  await tick('Gasket');
  expect(values()).toEqual(['retired', 'parts']);
  await tick('Bolt');
  expect(values()).toEqual(['retired', 'gasket']);
});

test('what a search opened is closed again with it, whatever was folded there meanwhile', async () => {
  const { user, search } = await openTree('independent', [], {
    defaultExpandedValues: ['parts'],
    options: [
      { value: 'parts', label: 'Parts', children: [{ value: 'pin', label: 'Wrench pin' }] },
      { value: 'tools', label: 'Tools', children: [{ value: 'wrench', label: 'Wrench' }] },
    ],
  });
  const branch = (name: string) => screen.getByRole('treeitem', { name: new RegExp(`^${name}`) });
  expect(branch('Tools')).toHaveAttribute('aria-expanded', 'false');
  await user.type(search, 'wrench');
  expect(branch('Tools')).toHaveAttribute('aria-expanded', 'true');
  await user.click(branch('Parts').querySelector('.nx-tree-select-chevron')!);
  await user.clear(search);
  expect(branch('Parts')).toHaveAttribute('aria-expanded', 'true');
  expect(branch('Tools')).toHaveAttribute('aria-expanded', 'false');
});
