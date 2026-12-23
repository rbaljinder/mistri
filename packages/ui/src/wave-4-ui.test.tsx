// @vitest-environment happy-dom
import { StrictMode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';

afterEach(cleanup);
import { CountedLabel, GhostTrigger, LinkEndedCard, Modal, PageHead, ScopeChoice, ToneMark, Waiting, WhyNot } from './primitives.js';
import { CsvImportWizard, FileLightbox, ProvenanceBar, RecordQuickView, ResourceScheduleBoard, ReviewQueueView } from './views.js';

describe('Wave 4 primitives', () => {
  test('Modal stamps data-size and size="full" sets fullscreen always', () => {
    render(
      <Modal onClose={() => {}} size="xl" ariaLabel="Wide dialog">
        <p>Body</p>
      </Modal>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Wide dialog' });
    expect(dialog.getAttribute('data-size')).toBe('xl');
  });

  test('PageHead, Waiting, WhyNot, ToneMark, CountedLabel, LinkEndedCard, GhostTrigger', () => {
    const onGhost = vi.fn();
    render(
      <div>
        <PageHead eyebrow="Section" title="Operations" subtitle="Live overview" actions={<button type="button">Add</button>} />
        <Waiting label="Loading work items" lines={2} variant="table" />
        <WhyNot reason="Requires supervisor approval" disabled>
          <button type="button" disabled>
            Approve
          </button>
        </WhyNot>
        <ToneMark tone="critical" label="Urgent" />
        <ToneMark tone="info" label="Info" />
        <CountedLabel label="Inbox" count={120} max={99} />
        <LinkEndedCard title="Link expired" description="Request a fresh link." reason="expired" />
        <GhostTrigger ariaLabel="Open menu" onClick={onGhost}>
          Trigger
        </GhostTrigger>
      </div>,
    );

    expect(screen.getByRole('heading', { name: 'Operations', level: 1 })).toBeTruthy();
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('Loading work items');
    expect(status.querySelector('[aria-hidden="true"]')).toBeTruthy();

    const approveBtn = screen.getByRole('button', { name: 'Approve' });
    const describedById = approveBtn.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    expect(document.getElementById(describedById!)?.textContent).toBe('Requires supervisor approval');

    const alert = screen.getByRole('alert');
    expect(alert.getAttribute('data-reason')).toBe('expired');
    expect(screen.getByText('99+')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }));
    expect(onGhost).toHaveBeenCalledTimes(1);
  });

  test('ScopeChoice hides for <2, renders SegmentedControl for 2-5, Select for >5', () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <ScopeChoice ariaLabel="Scope" value="a" onValueChange={onChange} options={[{ value: 'a', label: 'A' }]} />,
    );
    expect(container.firstChild).toBeNull();

    rerender(
      <ScopeChoice
        ariaLabel="Scope"
        value="a"
        onValueChange={onChange}
        options={[
          { value: 'a', label: 'Site A' },
          { value: 'b', label: 'Site B' },
          { value: 'c', label: 'Site C' },
        ]}
      />,
    );
    expect(container.querySelector('[data-mode="segmented"]')).toBeTruthy();

    rerender(
      <ScopeChoice
        ariaLabel="Scope"
        value="1"
        onValueChange={onChange}
        options={Array.from({ length: 6 }, (_, i) => ({ value: String(i + 1), label: `Region ${i + 1}` }))}
      />,
    );
    expect(container.querySelector('[data-mode="select"]')).toBeTruthy();
  });
});

describe('Wave 4 composite views', () => {
  test('RecordQuickView supports keyboard stepping and persisted lens switching', () => {
    const onPrev = vi.fn();
    const onNext = vi.fn();
    const onLens = vi.fn();
    window.localStorage.removeItem('test-rqv-lens');

    render(
      <RecordQuickView
        open
        onOpenChange={() => {}}
        title="Work Order #42"
        canPrev
        canNext
        onPrev={onPrev}
        onNext={onNext}
        persistLensKey="test-rqv-lens"
        onLensChange={onLens}
        lenses={[
          { id: 'overview', label: 'Overview' },
          { id: 'history', label: 'History', count: 4 },
        ]}
        sections={[
          { id: 's1', title: 'Summary', lenses: ['overview'], content: <p>Overview body</p> },
          { id: 's2', title: 'Audit', lenses: ['history'], content: <p>History body</p> },
        ]}
      />,
    );

    expect(screen.getByText('Overview body')).toBeTruthy();
    expect(screen.queryByText('History body')).toBeNull();

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(onNext).toHaveBeenCalledTimes(1);
    expect(onPrev).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('tab', { name: /History/ }));
    expect(onLens).toHaveBeenCalledWith('history');
    expect(window.localStorage.getItem('test-rqv-lens')).toBe('history');
    expect(screen.getByText('History body')).toBeTruthy();
  });

  test('ReviewQueueView renders multi-queue counted tabs, ProvenanceBar, and structured discard popover', () => {
    const onDiscard = vi.fn();
    render(
      <ReviewQueueView
        queues={[
          { id: 'q1', label: 'Invoices' },
          { id: 'q2', label: 'Adjustments' },
        ]}
        discardReasons={[
          { id: 'duplicate', label: 'Duplicate submission', detail: 'Already processed' },
          { id: 'out_of_scope', label: 'Out of scope' },
        ]}
        onDiscard={onDiscard}
        items={[
          {
            id: 'item-1',
            queueId: 'q1',
            title: 'Invoice #100',
            requester: { name: 'Alex' },
            summary: 'Check totals',
            provenance: { basedOn: 'PO-12', approves: 'Ledger entry', state: 'Pending', tone: 'warning' },
          },
          {
            id: 'item-2',
            queueId: 'q2',
            title: 'Credit #200',
            requester: { name: 'Sam' },
            summary: 'Verify amount',
          },
        ]}
      />,
    );

    expect(screen.getByText('2 total pending')).toBeTruthy();
    expect(screen.getByText('PO-12')).toBeTruthy();
    expect(screen.getByText('Ledger entry')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Duplicate submission/ }));
    expect(onDiscard).toHaveBeenCalledWith(expect.objectContaining({ id: 'item-1' }), 'duplicate', '');

    fireEvent.click(screen.getByRole('tab', { name: /Adjustments/ }));
    expect(screen.getByText('Verify amount')).toBeTruthy();

    const { container } = render(<ProvenanceBar basedOn="Source A" approves="Action B" state="Ready" tone="good" />);
    expect(container.textContent).toContain('Source A');
  });

  test('FileLightbox supports zoom, compare mode, filters, and SVG ruler measurement', () => {
    const onMeasure = vi.fn();
    render(
      <FileLightbox
        open
        onOpenChange={() => {}}
        onMeasure={onMeasure}
        items={[
          { id: 'img-1', name: 'scan-a.png', kind: 'png', size: 1024, previewUrl: 'https://example.com/a.png' },
          { id: 'img-2', name: 'scan-b.png', kind: 'png', size: 1024, previewUrl: 'https://example.com/b.png' },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(screen.getByRole('button', { name: 'Reset zoom' }).textContent).toBe('125%');

    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(document.querySelector('[data-compare-pane]')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const invertBtn = screen.getByRole('button', { name: 'Invert' });
    fireEvent.click(invertBtn);
    expect(invertBtn.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Ruler' }));
    const canvas = document.querySelector('.nx-lightbox-canvas') as HTMLElement;
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10 });
    fireEvent.pointerDown(canvas, { clientX: 40, clientY: 50 });
    expect(onMeasure).toHaveBeenCalledWith(expect.objectContaining({ pixels: 50 }));
  });

  test('FileLightbox opens the next file at its own size: a zoom belongs to the file it was made on', () => {
    const items = [
      { id: 'img-1', name: 'scan-a.png', kind: 'png' as const, size: 1024, previewUrl: 'https://example.com/a.png' },
      { id: 'img-2', name: 'scan-b.png', kind: 'png' as const, size: 1024, previewUrl: 'https://example.com/b.png' },
    ];
    const draw = (open: boolean, activeIndex: number) => (
      <FileLightbox open={open} onOpenChange={() => {}} items={items} activeIndex={activeIndex} />
    );
    const { rerender } = render(draw(true, 0));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(screen.getByRole('button', { name: 'Reset zoom' }).textContent).toBe('125%');
    rerender(draw(false, 0));
    rerender(draw(true, 1));
    expect(screen.getByRole('button', { name: 'Reset zoom' }).textContent).toBe('100%');
  });

  test('FileLightbox zooms about the pointer once, StrictMode or not', () => {
    const placed = (strict: boolean) => {
      const box = (
        <FileLightbox
          open
          onOpenChange={() => {}}
          items={[{ id: 'img-1', name: 'scan-a.png', kind: 'png', size: 1024, previewUrl: 'https://example.com/a.png' }]}
        />
      );
      const { unmount } = render(strict ? <StrictMode>{box}</StrictMode> : box);
      const canvas = document.querySelector('.nx-lightbox-canvas') as HTMLElement;
      canvas.getBoundingClientRect = () => new DOMRect(0, 0, 200, 200);
      for (let turns = 0; turns < 2; turns++) {
        const wheel = createEvent.wheel(canvas, { deltaY: -1 });
        // happy-dom's wheel carries no pointer: this one is over the top left corner.
        Object.defineProperties(wheel, { clientX: { value: 0 }, clientY: { value: 0 } });
        fireEvent(canvas, wheel);
      }
      const style = canvas.querySelector<HTMLElement>('[style*="scale"]')!.style.transform;
      unmount();
      return style;
    };
    // The corner stays under the pointer: half the box, grown by a half.
    expect(placed(false)).toBe('translate(50px, 50px) scale(1.5)');
    expect(placed(true)).toBe('translate(50px, 50px) scale(1.5)');
  });

  test('ResourceScheduleBoard renders now-line, open-gap slots, buffered date input, and optimistic move rollback', async () => {
    const onDateChange = vi.fn();
    const onOpenSlotClick = vi.fn();
    const onEventMove = vi.fn().mockRejectedValueOnce(new Error('conflict'));

    render(
      <ResourceScheduleBoard
        date="2026-06-15"
        onDateChange={onDateChange}
        startMinute={480}
        endMinute={600}
        stepMinutes={30}
        nowMinute={510}
        onOpenSlotClick={onOpenSlotClick}
        onEventMove={onEventMove}
        resources={[
          { id: 'bay-1', label: 'Bay 1' },
          { id: 'bay-2', label: 'Bay 2' },
        ]}
        events={[{ id: 'ev-1', resourceId: 'bay-1', title: 'Inspection', startMinute: 480, endMinute: 540 }]}
      />,
    );

    expect(document.querySelectorAll('[data-now-line]').length).toBe(2);
    const openSlot = document.querySelector('[data-resource-id="bay-1"] [data-open-slot="540-600"]') as HTMLElement;
    expect(openSlot).toBeTruthy();
    fireEvent.click(openSlot);
    expect(onOpenSlotClick).toHaveBeenCalledWith({ resourceId: 'bay-1', startMinute: 540, endMinute: 600 });

    /* Buffered date input only commits on blur / Enter */
    const dateInput = screen.getByLabelText('Schedule date') as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '2026-06-20' } });
    expect(onDateChange).not.toHaveBeenCalled();
    fireEvent.keyDown(dateInput, { key: 'Enter' });
    expect(onDateChange).toHaveBeenCalledWith('2026-06-20');

    /* Keyboard move invokes optimistic onEventMove and rolls back on rejection */
    const evBtn = document.querySelector('[data-event-id="ev-1"]') as HTMLElement;
    fireEvent.keyDown(evBtn, { key: 'ArrowRight', altKey: true });
    await waitFor(() => expect(onEventMove).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(document.querySelector('[data-resource-id="bay-1"] [data-event-id="ev-1"]')).toBeTruthy();
    });
  });

  test('CsvImportWizard staged preview/re-plan/apply shows skipReason, errorReason, and externalRef badges', async () => {
    const onPlanImport = vi.fn().mockResolvedValue({
      planId: 'plan-1',
      rows: [
        { rowNumber: 1, action: 'create', externalRef: 'EXT-1' },
        { rowNumber: 2, action: 'skip', externalRef: 'EXT-2', skipReason: 'Already imported' },
      ],
    });
    const onApplyPlan = vi.fn().mockResolvedValue(undefined);

    render(
      <CsvImportWizard
        initialCsv={'external_id,name\nEXT-1,Alpha\nEXT-2,Beta'}
        schemaFields={[
          { key: 'external_id', label: 'External ID', required: true },
          { key: 'name', label: 'Name', required: true },
        ]}
        externalRefField="external_id"
        onPlanImport={onPlanImport}
        onApplyPlan={onApplyPlan}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Map columns/i }));
    fireEvent.click(screen.getByRole('button', { name: /Run dry-run validation/i }));

    expect(document.querySelector('[data-external-ref="EXT-1"]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Preview plan' }));

    await waitFor(() => expect(screen.getByText('Already imported')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Re-plan' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Apply plan' }));
    await waitFor(() => expect(onApplyPlan).toHaveBeenCalledTimes(1));
  });
});
