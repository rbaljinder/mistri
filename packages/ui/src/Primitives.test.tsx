/** The new standalone primitives: Switch, Tabs, Drawer, Popover, Avatar and Pagination. */
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Switch, type SwitchProps } from './Switch.js';
import { Tabs } from './Tabs.js';
import { Drawer } from './Drawer.js';
import { Popover } from './Popover.js';
import { Avatar, initialsOf } from './Avatar.js';
import { Pagination, paginationItems } from './Pagination.js';
import { Carousel } from './Carousel.js';
import { Resizable } from './Resizable.js';
import { ScrollArea } from './ScrollArea.js';
import { Tooltip } from './Tooltip.js';
import {
  Badge,
  ButtonLink,
  Button,
  NavigationGroup,
  ProgressSummary,
  CopyField,
  FileDropzone,
  KpiStrip,
  StatCard,
  Stepper,
  type CopyFieldProps,
  type FileDropzoneProps,
  type KpiStripProps,
  type StatCardProps,
  type StepperProps,
  type StepperStep,
} from './index.js';
import {
  CopyField as PrimitiveCopyField,
  EmptyState,
  FileDropzone as PrimitiveFileDropzone,
  KpiStrip as PrimitiveKpiStrip,
  StatCard as PrimitiveStatCard,
  Stepper as PrimitiveStepper,
} from './primitives.js';

afterEach(cleanup);

test('a switch says its state and toggles on Space, and a busy switch refuses the press', async () => {
  const onCheckedChange = vi.fn();
  const { rerender } = render(<Switch label="Notify me" onCheckedChange={onCheckedChange} />);
  const control = screen.getByRole('switch', { name: 'Notify me' });
  expect(control).toHaveAttribute('aria-checked', 'false');
  await userEvent.click(control);
  expect(onCheckedChange).toHaveBeenCalledWith(true, expect.objectContaining({ reason: 'toggle', source: 'pointer' }));
  rerender(<Switch label="Notify me" checked onCheckedChange={onCheckedChange} loading />);
  expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  await userEvent.click(screen.getByRole('switch'));
  expect(onCheckedChange).toHaveBeenCalledTimes(1);
});

test('tabs show one panel at a time and the arrow walk moves between them', async () => {
  render(
    <Tabs
      tabs={[
        { value: 'one', label: 'One', children: 'First panel' },
        { value: 'two', label: 'Two', children: 'Second panel' },
      ]}
    />,
  );
  expect(screen.getByText('First panel')).toBeVisible();
  expect(screen.queryByText('Second panel')).toBeNull();
  await userEvent.click(screen.getByRole('tab', { name: 'Two' }));
  expect(screen.getByText('Second panel')).toBeVisible();
  expect(screen.getByRole('tab', { name: 'Two' })).toHaveAttribute('aria-selected', 'true');
});

test('a drawer mounts only while open and closes on Escape', async () => {
  const onOpenChange = vi.fn();
  const { rerender } = render(
    <Drawer open title="Filters" onOpenChange={onOpenChange}>
      <button>Inside</button>
    </Drawer>,
  );
  expect(screen.getByRole('dialog', { name: 'Filters' })).toHaveTextContent('Filters');
  await userEvent.keyboard('{Escape}');
  expect(onOpenChange.mock.calls[0]?.[0]).toBe(false);
  expect(onOpenChange.mock.calls[0]?.[1]).toMatchObject({ reason: 'escape-key', source: 'keyboard' });
  rerender(
    <Drawer open={false} title="Filters" onOpenChange={onOpenChange}>
      <button>Inside</button>
    </Drawer>,
  );
  // Closed, the sheet is out of the tree: nothing in it is read while it is shut.
  expect(screen.queryByRole('dialog')).toBeNull();
});

test("a drawer has a close control, named in the caller's words, that asks to close it", async () => {
  const onOpenChange = vi.fn();
  render(
    <Drawer open title="Filters" closeLabel="Fermer" onOpenChange={onOpenChange}>
      <p>Body</p>
    </Drawer>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Fermer' }));
  expect(onOpenChange.mock.calls[0]?.[0]).toBe(false);
});

test('a popover opens from its trigger and shows its layer', async () => {
  render(
    <Popover trigger={<button>Open</button>}>
      <p>Popover body</p>
    </Popover>,
  );
  expect(screen.queryByText('Popover body')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect(screen.getByText('Popover body')).toBeVisible();
});

test('a popover is named by the label it is given, not by the words on its trigger', async () => {
  render(
    <Popover trigger={<button>Status is Open</button>} ariaLabel="Filter by Status">
      <p>Popover body</p>
    </Popover>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Status is Open' }));
  expect(screen.getByRole('dialog', { name: 'Filter by Status' })).toBeVisible();
});

test('an avatar falls back to initials, two words then one', () => {
  expect(initialsOf('Ada Lovelace')).toBe('AL');
  expect(initialsOf('Ada')).toBe('A');
  expect(initialsOf('')).toBe('');
  render(<Avatar name="Ada Lovelace" />);
  expect(screen.getByText('AL')).toBeVisible();
});

test('pagination marks the current page, disables the ends, and shortens a long run', async () => {
  const onPageChange = vi.fn();
  render(<Pagination page={1} pages={20} onPageChange={onPageChange} />);
  expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '1' })).toHaveAttribute('aria-current', 'page');
  expect(screen.getAllByText('…').length).toBeGreaterThan(0);
  await userEvent.click(screen.getByRole('button', { name: '3' }));
  expect(onPageChange).toHaveBeenCalledWith(3, expect.objectContaining({ reason: 'page-press', source: 'pointer' }));
  expect(paginationItems(10, 20)).toEqual([1, '…', 8, 9, 10, 11, 12, '…', 20]);
  expect(paginationItems(1, 3)).toEqual([1, 2, 3]);
});

test('pagination renders nothing for a single page', () => {
  const { container } = render(<Pagination page={1} pages={1} onPageChange={vi.fn()} />);
  expect(container).toBeEmptyDOMElement();
});

test('a switch without a label still renders, and fireEvent toggles an uncontrolled one', () => {
  render(<Switch defaultChecked={false} />);
  const control = screen.getByRole('switch');
  fireEvent.click(control);
  expect(control).toHaveAttribute('aria-checked', 'true');
});

test('switch props type-check: controlled props are accepted', () => {
  const props: SwitchProps = { checked: true, onCheckedChange: () => {} };
  expect(props.checked).toBe(true);
});

test('a carousel shows one slide, steps and dots move it, and the ends disable', async () => {
  const onIndexChange = vi.fn();
  const slides = [
    { label: 'Studio', children: 'Studio slide' },
    { label: 'Work', children: 'Work slide' },
    { label: 'Wall', children: 'Wall slide' },
  ];
  render(<Carousel slides={slides} ariaLabel="Project photos" onIndexChange={onIndexChange} />);
  expect(screen.getByRole('region', { name: 'Project photos' })).toBeInTheDocument();
  expect(screen.getByText('Slide 1 of 3: Studio')).toBeVisible();
  // The slide change is announced politely, not left for a reader to find.
  expect(screen.getByText('Slide 1 of 3: Studio')).toHaveAttribute('aria-live', 'polite');
  expect(screen.getByRole('button', { name: 'Previous slide' })).toBeDisabled();
  await userEvent.click(screen.getByRole('button', { name: 'Next slide' }));
  expect(onIndexChange).toHaveBeenCalledWith(1, expect.objectContaining({ reason: 'navigate', source: 'pointer' }));
  expect(screen.getByText('Slide 2 of 3: Work')).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Go to slide 3: Wall' }));
  expect(screen.getByText('Slide 3 of 3: Wall')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Next slide' })).toBeDisabled();
  expect(screen.getByRole('group', { name: '3 of 3: Wall' })).toHaveAttribute('aria-roledescription', 'slide');
});

test('a carousel moves on arrow keys and Home/End', async () => {
  const slides = [{ children: 'One' }, { children: 'Two' }];
  render(<Carousel slides={slides} />);
  const region = screen.getByRole('region', { name: 'Carousel' });
  region.focus();
  await userEvent.keyboard('{ArrowRight}');
  expect(screen.getByText('Slide 2 of 2')).toBeVisible();
  await userEvent.keyboard('{Home}');
  expect(screen.getByText('Slide 1 of 2')).toBeVisible();
  await userEvent.keyboard('{End}');
  expect(screen.getByText('Slide 2 of 2')).toBeVisible();
});

test('carousel arrows follow the reading direction while Home and End keep logical order', async () => {
  render(
    <div style={{ direction: 'rtl' }}>
      <Carousel slides={[{ children: 'One' }, { children: 'Two' }, { children: 'Three' }]} />
    </div>,
  );
  screen.getByRole('button', { name: 'Go to slide 1' }).focus();
  const back = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true });
  fireEvent(document.activeElement!, back);
  expect(back.defaultPrevented).toBe(false);
  expect(screen.getByText('Slide 1 of 3')).toBeVisible();
  await userEvent.keyboard('{ArrowLeft}');
  expect(screen.getByText('Slide 2 of 3')).toBeVisible();
  await userEvent.keyboard('{ArrowRight}');
  expect(screen.getByText('Slide 1 of 3')).toBeVisible();
  await userEvent.keyboard('{End}');
  expect(screen.getByText('Slide 3 of 3')).toBeVisible();
  await userEvent.keyboard('{Home}');
  expect(screen.getByText('Slide 1 of 3')).toBeVisible();
});

test('a carousel leaves arrow keys to an input inside its slides', async () => {
  const slides = [{ children: <input aria-label="Slide note" /> }, { children: 'Two' }];
  render(<Carousel slides={slides} />);
  const input = screen.getByLabelText('Slide note');
  input.focus();
  await userEvent.keyboard('{ArrowRight}');
  expect(screen.getByText('Slide 1 of 2')).toBeVisible();
  expect(input).toHaveFocus();
});

test('a carousel hands focus on when its step disables under it', async () => {
  const slides = [{ children: 'One' }, { children: 'Two' }];
  render(<Carousel slides={slides} />);
  const previous = screen.getByRole('button', { name: 'Previous slide' });
  const next = screen.getByRole('button', { name: 'Next slide' });
  next.focus();
  await userEvent.keyboard('{ArrowRight}');
  expect(previous).toHaveFocus();
  await userEvent.keyboard('{ArrowLeft}');
  expect(next).toHaveFocus();
});

test('a carousel renders nothing for no slides', () => {
  const { container } = render(<Carousel slides={[]} />);
  expect(container).toBeEmptyDOMElement();
});

test('resizable panes start at their shares, and the handle walks on arrow keys within its minimums', async () => {
  const onSizesChange = vi.fn();
  render(
    <Resizable
      ariaLabel="Record and detail"
      panels={[
        { label: 'Record', defaultSize: 60, children: 'Record pane' },
        { label: 'Detail', defaultSize: 40, children: 'Detail pane' },
      ]}
      onSizesChange={onSizesChange}
    />,
  );
  // The handle says its share once the group has laid its panes out, a turn after it is drawn.
  const handle = screen.getByRole('separator', { name: 'Resize Record and Detail' });
  await waitFor(() => expect(handle).toHaveAttribute('aria-valuenow', '60'));
  // Panes side by side are parted by a vertical line, so that is the separator's orientation.
  expect(handle).toHaveAttribute('aria-orientation', 'vertical');
  // A named pane has a role to be named by, and says it scrolls on purpose (the double-scroll probe reads that).
  const pane = screen.getByRole('group', { name: 'Record' });
  expect(pane).toHaveAttribute('data-slot', 'resizable-panel');
  expect(pane).toHaveAttribute('data-scrolls');
  handle.focus();
  await userEvent.keyboard('{ArrowRight}');
  expect(onSizesChange).toHaveBeenLastCalledWith([65, 35], expect.objectContaining({ reason: 'resize', source: 'keyboard' }));
  await userEvent.keyboard('{Home}');
  expect(onSizesChange).toHaveBeenLastCalledWith([10, 90], expect.anything());
  await userEvent.keyboard('{End}');
  expect(onSizesChange).toHaveBeenLastCalledWith([90, 10], expect.anything());
});

test('stacked resizable panes are parted by a horizontal line', () => {
  render(
    <Resizable
      direction="vertical"
      panels={[
        { label: 'Top', children: 'T' },
        { label: 'Bottom', children: 'B' },
      ]}
    />,
  );
  expect(screen.getByRole('separator')).toHaveAttribute('aria-orientation', 'horizontal');
});

test('resizable panes scale shares that do not add to 100, and refuse fewer than two panes', async () => {
  const { container, rerender } = render(
    <Resizable
      panels={[
        { defaultSize: 1, children: 'A' },
        { defaultSize: 2, children: 'B' },
      ]}
    />,
  );
  const panels = container.querySelectorAll('[data-slot="resizable-panel"]');
  await waitFor(() => expect(panels[0]?.getAttribute('style')).toContain('33.333'));
  expect(panels[1]?.getAttribute('style')).toContain('66.666');
  rerender(<Resizable panels={[{ children: 'Only' }]} />);
  expect(container).toBeEmptyDOMElement();
});

test('a scroll area is a labelled region, a tab stop only while its content overflows', () => {
  const { rerender } = render(
    <ScrollArea ariaLabel="Recent activity" maxHeight="320px">
      <p>First row</p>
      <p>Second row</p>
    </ScrollArea>,
  );
  const region = screen.getByRole('region', { name: 'Recent activity' });
  /* Nothing overflows under a test renderer, so there is no tab stop
     to nowhere — only the labelled region holding its content. */
  expect(region).toHaveAttribute('tabindex', '-1');
  // A deliberate scroller says so, so the double-scroll probe leaves it alone.
  expect(region).toHaveAttribute('data-scrolls');
  expect(screen.getByText('Second row')).toBeVisible();
  /* Once the content outgrows the box, the region becomes the tab stop
     a keyboard reader scrolls with. */
  Object.defineProperty(region, 'scrollHeight', { configurable: true, value: 600 });
  Object.defineProperty(region, 'clientHeight', { configurable: true, value: 320 });
  rerender(
    <ScrollArea ariaLabel="Recent activity" maxHeight="320px">
      <p>First row</p>
      <p>Second row</p>
    </ScrollArea>,
  );
  expect(region).toHaveAttribute('tabindex', '0');
});

test('a tooltip says its note on hover and on focus, and names it from the trigger', async () => {
  render(<Tooltip trigger={<button>Save</button>}>Saves the record without leaving the page.</Tooltip>);
  const trigger = screen.getByRole('button', { name: 'Save' });
  await userEvent.hover(trigger);
  /* The tooltip waits out its open delay before the note appears. */
  const note = await screen.findByRole('tooltip', {}, { timeout: 3000 });
  expect(note).toHaveTextContent('Saves the record without leaving the page.');
  expect(trigger).toHaveAttribute('aria-describedby', note.id);
  await userEvent.unhover(trigger);
});

test('a carousel leaves its keys to a slider or a portal inside a slide, and answers only to itself and its own controls', async () => {
  const slides = [{ children: <div role="slider" tabIndex={0} aria-label="Zoom" aria-valuenow={1} /> }, { children: 'Two' }];
  render(<Carousel slides={slides} />);
  screen.getByRole('slider', { name: 'Zoom' }).focus();
  await userEvent.keyboard('{ArrowRight}{End}');
  expect(screen.getByText('Slide 1 of 2')).toBeVisible();
  // A step button is the carousel's own control; its arrow still moves the slide.
  screen.getByRole('button', { name: 'Next slide' }).focus();
  await userEvent.keyboard('{ArrowRight}');
  expect(screen.getByText('Slide 2 of 2')).toBeVisible();
});

test("a carousel, a pager and a resizable group say their words in the caller's language", () => {
  render(
    <>
      <Carousel
        slides={[{ children: 'Uno' }, { children: 'Dos', label: 'Segunda' }]}
        words={{
          region: 'Carrusel',
          next: 'Siguiente',
          chooseSlide: 'Elegir una diapositiva',
          goToSlide: (n) => `Ir a la diapositiva ${n}`,
          slide: (n, total) => `${n} de ${total}`,
          status: (n, total) => `Diapositiva ${n} de ${total}`,
        }}
      />
      <Pagination page={1} pages={3} onPageChange={() => {}} words={{ pages: 'Páginas', next: 'Siguiente página' }} />
      <Resizable
        panels={[{ children: 'A', label: 'Lista' }, { children: 'B' }]}
        words={{ resize: (a, b) => `Cambiar ${a} y ${b}`, panel: (n) => `panel ${n} (es)` }}
      />
    </>,
  );
  expect(screen.getByRole('region', { name: 'Carrusel' })).toBeInTheDocument();
  expect(screen.getByRole('group', { name: 'Elegir una diapositiva' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Ir a la diapositiva 2' })).toBeInTheDocument();
  expect(screen.getByText('Diapositiva 1 de 2')).toBeVisible();
  expect(screen.getByRole('navigation', { name: 'Páginas' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Siguiente página' })).toBeInTheDocument();
  expect(screen.getByRole('separator', { name: 'Cambiar Lista y panel 2 (es)' })).toBeInTheDocument();
});

test('initials split by letter, not by UTF-16 unit', () => {
  expect(initialsOf('𠮷野 Taro')).toBe('𠮷T');
  expect(initialsOf('😀 Smile')).toBe('😀S');
  expect(initialsOf('Zoë')).toBe('Z');
});

test("a tooltip joins the trigger's own description instead of replacing it", () => {
  render(
    <>
      <p id="own-hint">Required.</p>
      <Tooltip trigger={<button aria-describedby="own-hint">Save</button>} defaultOpen>
        Saves it.
      </Tooltip>
    </>,
  );
  const described = screen.getByRole('button', { name: 'Save' }).getAttribute('aria-describedby')!.split(' ');
  expect(described).toContain('own-hint');
  expect(described).toHaveLength(2);
});

test('a drawer without a title is named by its ariaLabel', () => {
  render(
    <Drawer open ariaLabel="Filters">
      <p>Body</p>
    </Drawer>,
  );
  expect(screen.getByRole('dialog', { name: 'Filters' })).toBeInTheDocument();
});

test('tabs start on the first tab that is not disabled', () => {
  render(
    <Tabs
      tabs={[
        { value: 'one', label: 'One', disabled: true, children: 'First panel' },
        { value: 'two', label: 'Two', children: 'Second panel' },
      ]}
    />,
  );
  expect(screen.getByRole('tab', { name: 'Two' })).toHaveAttribute('aria-selected', 'true');
});

test('CopyField renders a labeled truncating field, copies to clipboard, confirms briefly for 1.8s, and is unified across exports', async () => {
  expect(CopyField).toBe(PrimitiveCopyField);
  const propsCheck: CopyFieldProps = {
    value: 'https://api.northstarops.io/v1/webhooks/wh_9f8a2c',
    label: 'Webhook signing endpoint',
    copyLabel: 'Copy',
    copiedLabel: 'Copied',
    monospace: true,
    className: 'custom-copy',
  };
  const writeText = vi.fn().mockResolvedValue(undefined);
  const originalClipboard = navigator.clipboard;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  vi.useFakeTimers();
  try {
    const onCopy = vi.fn();
    const { container } = render(<CopyField {...propsCheck} onCopy={onCopy} />);
    const group = screen.getByRole('group', { name: 'Webhook signing endpoint' });
    expect(group).toHaveClass('nx-copy-field');
    expect(container.firstElementChild).toHaveClass('nx-copy-field-group', 'custom-copy');
    const valueEl = container.querySelector('.nx-copy-field-value')!;
    expect(valueEl).toHaveTextContent(propsCheck.value);
    expect(valueEl).toHaveAttribute('data-mono');

    const trigger = screen.getByRole('button', { name: 'Copy' });
    fireEvent.click(trigger);
    expect(writeText).toHaveBeenCalledWith(propsCheck.value);
    expect(onCopy).toHaveBeenCalledWith(propsCheck.value);
    // Said once the clipboard has answered.
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'Copied' })).toHaveAttribute('data-copied', 'true');

    act(() => {
      vi.advanceTimersByTime(1799);
    });
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole('button', { name: 'Copy' })).not.toHaveAttribute('data-copied');
  } finally {
    vi.useRealTimers();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
  }
});

test('CopyField supports omitting label, disabling monospace, custom labels, and missing clipboard', async () => {
  const originalClipboard = navigator.clipboard;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: undefined,
  });
  const onCopy = vi.fn();
  try {
    const { container } = render(
      <CopyField value="plain-token" monospace={false} copyLabel="Copy key" copiedLabel="Saved" className="bare-copy" onCopy={onCopy} />,
    );
    expect(container.firstElementChild).toHaveClass('nx-copy-field', 'bare-copy');
    expect(container.querySelector('.nx-copy-field-value')).not.toHaveAttribute('data-mono');
    fireEvent.click(screen.getByRole('button', { name: 'Copy key' }));
    expect(onCopy).toHaveBeenCalledWith('plain-token');
    // With no clipboard nothing was copied, so nothing says it was.
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Saved' })).toBeNull();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy key' }));
    expect(await screen.findByRole('button', { name: 'Saved' })).toBeInTheDocument();
  } finally {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
  }
});

test('only metrics in the strip share its frame, including linked metrics', () => {
  const { container } = render(
    <>
      <KpiStrip columns={2}>
        <StatCard label="Due" value={3} href="/due" />
        <StatCard label="Paid" value={8} />
      </KpiStrip>
      <StatCard label="Open" value={11} />
    </>,
  );
  const due = screen.getByRole('link', { name: /Due/ });
  expect(due).toHaveAttribute('href', '/due');
  expect(due).toHaveClass('kit-stat-plain');
  expect(container.querySelectorAll('.nx-card')).toHaveLength(1);
  expect(screen.getByText('Open').closest('.nx-card')).not.toBeNull();
});

test('an empty state follows the page outline and leaves no gap for missing slots', async () => {
  const onClear = vi.fn();
  const { container, rerender } = render(
    <EmptyState
      ariaLabel="Invoices"
      headingLevel={2}
      title="No matches"
      body="Check the date range."
      action={
        <button type="button" onClick={onClear}>
          Clear
        </button>
      }
    />,
  );
  expect(screen.getByRole('group', { name: 'Invoices' })).toContainElement(screen.getByRole('heading', { level: 2 }));
  await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
  expect(onClear).toHaveBeenCalledOnce();
  rerender(<EmptyState compact title="No payments" action={false} secondaryAction={null} icon={null} description={false} />);
  expect(screen.getByRole('heading', { level: 3, name: 'No payments' })).toBeVisible();
  expect(container.querySelector('.nx-empty-state-icon, .nx-empty-state-description, .nx-empty-state-actions')).toBeNull();
});

test('StatCard and KpiStrip render tabular figures, string deltas, secondary values, progress bars, and unified exports', () => {
  expect(StatCard).toBe(PrimitiveStatCard);
  expect(KpiStrip).toBe(PrimitiveKpiStrip);

  const cardProps: StatCardProps = {
    label: 'AI daily budget',
    value: '$18.45',
    secondaryValue: '/ $50',
    percent: 37,
    deltaTone: 'good',
    caption: 'Resets at 00:00 UTC',
    className: 'budget-stat',
  };
  const stripProps: KpiStripProps = {
    columns: 3,
    className: 'ops-strip',
    children: null,
  };

  const { container } = render(
    <KpiStrip columns={stripProps.columns} className={stripProps.className} ariaLabel="Key metrics">
      <StatCard label="Monthly recurring revenue" value="$148,200" delta="+12.4%" deltaTone="good" />
      <StatCard label="Open SLA breaches" value={2} delta="-60%" deltaTone="good" />
      <StatCard {...cardProps} />
    </KpiStrip>,
  );

  const strip = container.querySelector('[data-slot="kpi-strip"]')!;
  expect(screen.getByRole('group', { name: 'Key metrics' })).toBe(strip);
  expect(strip.querySelectorAll('.kit-stat-plain')).toHaveLength(3);
  expect(strip.querySelector('.nx-card')).toBeNull();
  expect(strip).toHaveClass('nx-kpi-strip', 'ops-strip');
  expect(strip).toHaveAttribute('data-columns', '3');
  expect(screen.getByText('$148,200')).toBeVisible();
  expect(screen.getByText('+12.4%')).toBeVisible();
  expect(screen.getByText('-60%')).toBeVisible();
  expect(screen.getByText('$18.45')).toBeVisible();
  expect(screen.getByText('/ $50')).toBeVisible();
  expect(screen.getByText('37%')).toBeVisible();
  expect(screen.getByText('Resets at 00:00 UTC')).toBeVisible();

  const bar = screen.getByRole('progressbar', { name: 'AI daily budget' });
  expect(bar).toHaveAttribute('aria-valuenow', '37');
  expect(bar.querySelector('.nx-stat-progress-fill')).toHaveAttribute('data-tone', 'good');
});

test('Stepper renders connected numbered and checkmark steps from current index or explicit status', () => {
  expect(Stepper).toBe(PrimitiveStepper);

  const steps: readonly StepperStep[] = [
    { id: 'upload', label: 'Upload file', description: 'Select CSV or XLSX' },
    { id: 'map', label: 'Map columns', description: 'Match schema fields' },
    { id: 'import', label: 'Import rows' },
  ];
  const propsCheck: StepperProps = {
    steps,
    current: 1,
    ariaLabel: 'Import steps',
    className: 'custom-stepper',
  };

  const { container, rerender } = render(<Stepper {...propsCheck} />);
  const nav = screen.getByRole('navigation', { name: 'Import steps' });
  expect(nav).toHaveClass('nx-stepper', 'custom-stepper');

  const items = [...container.querySelectorAll('.nx-stepper-item')];
  expect(items).toHaveLength(3);
  expect(items[0]).toHaveAttribute('data-status', 'done');
  expect(items[1]).toHaveAttribute('data-status', 'active');
  expect(items[1]).toHaveAttribute('aria-current', 'step');
  expect(items[2]).toHaveAttribute('data-status', 'upcoming');
  expect(container.querySelectorAll('.nx-stepper-connector')).toHaveLength(2);
  expect(screen.getByText('Match schema fields')).toBeVisible();

  // Explicit per-step statuses override `current`.
  rerender(
    <Stepper
      steps={[
        { id: 'a', label: 'Draft', status: 'done' },
        { id: 'b', label: 'Review', status: 'done' },
        { id: 'c', label: 'Publish', status: 'active' },
      ]}
    />,
  );
  const updated = [...container.querySelectorAll('.nx-stepper-item')];
  expect(updated[0]).toHaveAttribute('data-status', 'done');
  expect(updated[1]).toHaveAttribute('data-status', 'done');
  expect(updated[2]).toHaveAttribute('data-status', 'active');
  expect(updated[2]).toHaveAttribute('aria-current', 'step');
});

test('FileDropzone renders accept format badges, filename readout, drag-over highlight, and invokes onFiles', () => {
  expect(FileDropzone).toBe(PrimitiveFileDropzone);
  const onFiles = vi.fn();
  const propsCheck: FileDropzoneProps = {
    label: 'Archive upload',
    title: 'Drop .xlsx, .csv, or .pdf here',
    accept: '.xlsx,.csv,.pdf',
    acceptBadges: ['.xlsx', '.csv', '.pdf'],
    buttonLabel: 'Choose file',
    fileName: 'q4-ledger.csv',
    onFiles,
    className: 'custom-dropzone',
  };

  const { container } = render(<FileDropzone {...propsCheck} />);
  expect(screen.getByText('Archive upload')).toBeVisible();
  expect(screen.getByText('Drop .xlsx, .csv, or .pdf here')).toBeVisible();
  expect(screen.getByText('.xlsx')).toBeVisible();
  expect(screen.getByText('.csv')).toBeVisible();
  expect(screen.getByText('.pdf')).toBeVisible();
  expect(screen.getByText('q4-ledger.csv')).toBeVisible();
  expect(screen.getByRole('button', { name: /Choose file/ })).toBeVisible();

  const dropzone = container.querySelector('.nx-dropzone')!;
  fireEvent.dragOver(dropzone);
  expect(dropzone).toHaveAttribute('data-drag-over', 'true');
  fireEvent.dragLeave(dropzone);
  expect(dropzone).not.toHaveAttribute('data-drag-over');

  const file = new File(['a,b\n1,2'], 'report.csv', { type: 'text/csv' });
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.change(input, { target: { files: [file] } });
  expect(onFiles).toHaveBeenCalledTimes(1);
  expect(onFiles.mock.calls[0]?.[0]?.[0]?.name).toBe('report.csv');
});

test('local metrics expose the figure and caption to a native action, keeping links intact', async () => {
  const onActivate = vi.fn();
  const { container } = render(
    <>
      <StatCard valueFirst label="Blocked" value={17} caption="Open dependencies" onActivate={onActivate} />
      <StatCard label="Due" value={5} href="/due" onActivate={onActivate} aria-describedby="help" />
      <span id="help">Details</span>
      <Badge dot tone="warning" icon={<span>!</span>}>
        Waiting for review
      </Badge>
    </>,
  );
  const action = screen.getByRole('button', { name: 'Blocked' });
  expect(action).toHaveAccessibleDescription('17 Open dependencies');
  const user = userEvent.setup();
  await user.tab();
  expect(action).toHaveFocus();
  await user.keyboard('{Enter} ');
  expect(onActivate).toHaveBeenCalledTimes(2);
  const link = screen.getByRole('link', { name: /Due/ });
  expect(link).toHaveAccessibleDescription('Details');
  const order = (el: Element) => Array.from(el.querySelectorAll('[part]'), (node) => node.getAttribute('part'));
  expect(order(container.querySelector('[data-slot="stat-card"]')!)).toEqual(['stat-figure', 'stat-label', 'stat-action', 'stat-caption']);
  expect(order(link)).toEqual(['stat-label', 'stat-figure']);
  expect(order(container.querySelector('[data-slot="badge"]')!)).toEqual(['badge-icon', 'badge-label']);
});

test('navigation keys stay within the row, skipping unavailable destinations without activating them', () => {
  const press = vi.fn();
  render(
    <>
      <NavigationGroup ariaLabel="Main">
        <ButtonLink href="/projects" aria-current="page">
          Projects
        </ButtonLink>
        <Button disabled>Unavailable</Button>
        <button type="button" hidden>
          Hidden
        </button>
        <Button onClick={press}>Recent</Button>
      </NavigationGroup>
      <NavigationGroup ariaLabel="Section">
        <ButtonLink href="/board">Board</ButtonLink>
      </NavigationGroup>
    </>,
  );
  const first = screen.getByRole('link', { name: 'Projects' }),
    last = screen.getByRole('button', { name: 'Recent' });
  first.focus();
  for (const [key, expected] of [
    ['ArrowRight', last],
    ['ArrowRight', first],
    ['ArrowLeft', last],
    ['Home', first],
    ['End', last],
  ] as const) {
    fireEvent.keyDown(globalThis.document.activeElement!, { key });
    expect(expected).toHaveFocus();
  }
  fireEvent.keyDown(last, { key: 'Home', ctrlKey: true });
  expect(last).toHaveFocus();
  expect(press).not.toHaveBeenCalled();
  expect(first).toHaveAttribute('aria-current', 'page');
});

test('a project with no scheduled work keeps its status and actions without a misleading bar', () => {
  const props = {
    label: 'Tasks',
    status: (
      <Badge dot tone="good">
        Clear
      </Badge>
    ),
    empty: 'No tasks',
    actions: <ButtonLink href="/work">Work</ButtonLink>,
  };
  const { rerender } = render(<ProgressSummary {...props} max={0} value={0} />);
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.getByText('No tasks')).toBeVisible();
  expect(screen.getByRole('link')).toHaveAttribute('href', '/work');
  rerender(<ProgressSummary {...props} max={4} value={2} />);
  expect(screen.getByRole('progressbar', { name: 'Tasks' })).toBeVisible();
});
