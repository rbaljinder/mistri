import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CommandPalette } from './shell.js';

afterEach(cleanup);

const monitor = { id: 'monitor', label: 'Monitor', group: 'Agents' };
const review = { id: 'review', label: 'Review', group: 'Delivery' };
const discovery = { id: 'discover projects', label: 'Discovery', group: 'Agents', keywords: ['harnesses', 'handoffs'] };
const items = [monitor, review, discovery];
const base = { open: true, items, onSelect: () => {}, onOpenChange: () => {} };
function selected(name: string) {
  const option = screen.getByRole('option', { name, selected: true });
  expect(screen.getByRole('combobox').getAttribute('aria-activedescendant')).toBe(option.id);
}

test('navigation follows visible groups, skips disabled commands and retains the active ID after inserts', () => {
  const onSelect = vi.fn();
  const { rerender } = render(<CommandPalette {...base} onSelect={onSelect} />);
  const input = screen.getByRole('combobox');
  expect(input.getAttribute('aria-controls')).toBe(screen.getByRole('listbox').id);
  expect(input.getAttribute('aria-expanded')).toBe('true');
  selected('Monitor');
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  selected('Discovery');
  const before = input.getAttribute('aria-activedescendant');
  rerender(
    <CommandPalette
      {...base}
      onSelect={onSelect}
      items={[{ id: 'new', label: 'New' }, monitor, { ...review, disabled: true }, { ...discovery }]}
    />,
  );
  selected('Discovery');
  expect(input.getAttribute('aria-activedescendant')).toBe(before);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  selected('New');
  fireEvent.keyDown(input, { key: 'ArrowUp' });
  selected('Discovery');
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(discovery);
});

test('filtering removes empty groups and inactive descendants, with optional all-word search', () => {
  const { rerender } = render(<CommandPalette {...base} />);
  const input = screen.getByRole('combobox');
  fireEvent.change(input, { target: { value: 'agents handoffs' } });
  expect(screen.queryByRole('option')).toBeNull();
  expect(input.hasAttribute('aria-activedescendant')).toBe(false);
  rerender(<CommandPalette {...base} filterMode="words" />);
  selected('Discovery');
  expect(screen.queryByText('Delivery')).toBeNull();
  const onSelect = vi.fn();
  rerender(<CommandPalette {...base} filterMode="words" items={[{ ...discovery, disabled: true }]} onSelect={onSelect} />);
  expect(input.hasAttribute('aria-activedescendant')).toBe(false);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onSelect).not.toHaveBeenCalled();
});

test('a ranked host can own the query and order, including pointer selection', () => {
  const onQueryChange = vi.fn(),
    onSelect = vi.fn();
  render(<CommandPalette {...base} query="recent" onQueryChange={onQueryChange} filterMode="manual" grouped={false} onSelect={onSelect} />);
  const input = screen.getByRole('combobox');
  fireEvent.change(input, { target: { value: 'other' } });
  expect(onQueryChange).toHaveBeenCalledWith('other');
  expect(screen.getByDisplayValue('recent')).toBe(input);
  expect(screen.getAllByRole('option').map((el) => el.textContent)).toEqual(items.map((i) => i.label));
  fireEvent.mouseMove(screen.getByRole('option', { name: 'Discovery' }));
  selected('Discovery');
  fireEvent.keyDown(input, { key: 'ArrowUp' });
  selected('Review');
  fireEvent.click(screen.getByRole('option', { name: 'Discovery' }));
  expect(onSelect).toHaveBeenCalledWith(discovery);
  expect(onQueryChange).toHaveBeenLastCalledWith('');
});

test('independent roots never share a list or option ID', () => {
  render(<CommandPalette {...base} />);
  render(<CommandPalette {...base} />);
  const inputs = screen.getAllByRole('combobox');
  for (const attr of ['aria-controls', 'aria-activedescendant']) {
    const ids = inputs.map((el) => el.getAttribute(attr));
    expect(new Set(ids).size).toBe(2);
    ids.forEach((id, i) => expect(inputs[i].closest('[role="dialog"]')?.contains(globalThis.document.getElementById(id!))).toBe(true));
  }
});

test('changing scope keeps the search query and leaves manual ranking to the host', () => {
  const onScopeChange = vi.fn();
  const props = {
    ...base,
    scopes: [
      { id: '', label: 'All' },
      { id: 'Delivery', label: 'Ship' },
    ],
    onScopeChange,
  };
  const { rerender } = render(<CommandPalette {...props} />);
  const input = screen.getByRole('combobox') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'i' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ship' }));
  expect(input.value).toBe('i');
  expect(onScopeChange).toHaveBeenCalledWith('Delivery');
  selected('Review');
  expect(screen.getAllByRole('option')).toHaveLength(1);
  rerender(<CommandPalette {...props} filterMode="manual" scope="Delivery" />);
  expect(screen.getAllByRole('option')).toHaveLength(3);
  expect(screen.getByRole('button', { name: 'Ship', pressed: true })).toBeTruthy();
});
