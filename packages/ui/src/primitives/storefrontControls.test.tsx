import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button, ButtonLink } from '../Button.js';
import { Select } from '../Select.js';
import { TextField } from '../TextField.js';
import { Chip } from './actions.js';
import { Input } from './inputs.js';
import { SplitLayout } from './layout.js';

afterEach(cleanup);

describe('Wave A storefront controls', () => {
  it('applies data-shape="pill" across Button, ButtonLink, Select, TextField, and Input', () => {
    render(
      <div>
        <Button shape="pill">Pill Button</Button>
        <ButtonLink href="/catalog" shape="pill">
          Pill Link
        </ButtonLink>
        <Select ariaLabel="Sort" shape="pill" value="newest" options={[{ value: 'newest', label: 'Newest' }]} />
        <TextField label="Search" value="" shape="pill" />
        <Input ariaLabel="Keyword" shape="pill" />
      </div>,
    );

    expect(screen.getByRole('button', { name: 'Pill Button' }).getAttribute('data-shape')).toBe('pill');
    expect(screen.getByRole('link', { name: 'Pill Link' }).getAttribute('data-shape')).toBe('pill');
    expect(screen.getByRole('button', { name: /Sort/ }).getAttribute('data-shape')).toBe('pill');
    expect(screen.getByLabelText('Search').getAttribute('data-shape')).toBe('pill');
    expect(screen.getByLabelText('Keyword').getAttribute('data-shape')).toBe('pill');
  });

  it('reserves inline error height on primitive Input when reserve={true}', () => {
    const { container } = render(<Input label="ZIP code" reserve />);
    expect(container.querySelector('.nx-field-error-reserve')).not.toBeNull();
  });

  it('supports toggleable and removable Chip controls', () => {
    const onSelectedChange = vi.fn();
    const onRemove = vi.fn();
    render(
      <div>
        <Chip selected={false} count={14} onSelectedChange={onSelectedChange}>
          Electric
        </Chip>
        <Chip selected onRemove={onRemove} removeLabel="Remove AWD filter">
          AWD
        </Chip>
      </div>,
    );

    const toggle = screen.getByRole('button', { name: /Electric/ });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.textContent).toContain('14');
    fireEvent.click(toggle);
    expect(onSelectedChange).toHaveBeenCalledWith(true);

    const removeBtn = screen.getByRole('button', { name: 'Remove AWD filter' });
    fireEvent.click(removeBtn);
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it('renders SplitLayout with sticky side rail and mobile drawer trigger', () => {
    const { container } = render(
      <SplitLayout
        side={<div data-testid="filter-rail">Filter Controls</div>}
        sidePosition="start"
        stickySide
        drawerLabel="Filters"
        drawerCount={3}
      >
        <main>Results Grid</main>
      </SplitLayout>,
    );

    const root = container.querySelector('[data-slot="split-layout"]');
    expect(root?.getAttribute('data-side-position')).toBe('start');
    expect(root?.hasAttribute('data-sticky')).toBe(true);
    expect(root?.hasAttribute('data-has-drawer')).toBe(true);

    const trigger = screen.getByRole('button', { name: /Filters/ });
    expect(trigger.textContent).toContain('3');
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});
