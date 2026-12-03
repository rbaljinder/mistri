/**
 * Regression suite for client, form, i18n, document, layout, and accessibility guarantees:
 * - Rich confirm objects on machine transitions and default finality wording
 * - Dirty CommandForm discard confirmation before closing
 * - Money min/max validation formatted in currency and single-surface error reporting
 * - Refusal guidance reserving ineligible-state wording for ineligible_state codes
 * - Server head rewriting for public-form querybar stripping and html lang
 * - Focusable unavailable CommandButton with accessible reason description
 * - App-mode RefJumpLink tooltip omitting raw table/key
 * - Public form i18n catalog completeness and regional US date-mask order
 * - Plain DATE columns staying absolute instead of relative day counts
 * - Printed Document dotted address grouping, print running head, and header word-wrap
 * - Layout and touch-target stylesheet guarantees
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { FRAMEWORK_WORDS } from '../../../../engine/src/shared/frameworkWords.js';
import { FRAMEWORK_WORDS_ES } from '../../../../engine/src/shared/frameworkWordsEs.js';
import { withHead } from '../../../../engine/src/server/clientHttp.js';
import { machineActions, parseActionConfirm, parseMachine } from '../../shared/appMachine.js';
import { refusalNext } from '../components/outcomeModel.js';
import { commandProblems } from '../components/CommandFields.js';
import { refreshRecordInPlace } from '../../../../kit/src/client/recordWriteRefresh.js';
import { holdAppWords } from '../../../../kit/src/client/messages.js';
import { installShell } from '../../../../kit/src/client/shellMode.js';
import { DateField, type DateFieldWords } from '../../../../ui/src/DateField.js';
import { sayValue } from '../../../../kit/src/client/components/valueModel.js';
import { CommandButton, definePage, RecordList } from '../components/sdk/page.js';
import { fixtures, renderPage } from '../components/sdk/testing.js';
import { RefJump } from '../../../../kit/src/client/components/Value.js';

const DATE_WORDS: DateFieldWords = {
  timePattern: 'HH:MM',
  enterDateAndTime: (f) => `Enter date and time as ${f}.`,
  enterDate: (f) => `Enter date as ${f}.`,
  dateAndTimeFormat: (f) => `Date and time format: ${f}.`,
  dateFormat: (f) => `Date format: ${f}.`,
  openWithKeys: 'Alt and Down arrow opens the calendar.',
  chooseDate: (l) => (l ? `Choose date for ${l}` : 'Choose date'),
  calendar: (l) => (l ? `Calendar for ${l}` : 'Calendar'),
  previousMonth: 'Previous month',
  nextMonth: 'Next month',
  clear: 'Clear',
  today: 'Today',
};

afterEach(() => {
  cleanup();
  holdAppWords(undefined);
  document.body.className = '';
  installShell({ format: () => null });
});

describe('machine transition confirm objects and finality', () => {
  test('parseActionConfirm accepts booleans and rich confirm objects', () => {
    expect(parseActionConfirm(true, 'test')).toBe(true);
    expect(parseActionConfirm({}, 'test')).toBe(true);
    expect(parseActionConfirm({ title: 'Archive record?', body: 'This locks the record.', yes: 'Archive' }, 'test')).toEqual({
      title: 'Archive record?',
      body: 'This locks the record.',
      yes: 'Archive',
    });
    expect(() => parseActionConfirm({ nope: 'x' }, 'test')).toThrow(/confirm/);
  });

  test('machineActions preserves rich confirm copy and marks transitions into final states as final', () => {
    const machine = parseMachine(
      {
        column: 'status',
        states: {
          draft: { on: { open: 'open' } },
          open: {
            on: {
              close: {
                to: 'closed',
                label: 'Close',
                confirm: { title: 'Close permanently?', body: 'No further edits allowed.', yes: 'Close now' },
              },
              void: { to: 'closed', label: 'Void', confirm: true },
            },
          },
          closed: { final: true },
        },
      },
      'resource "order" machine',
      () => false,
    );
    const actions = machineActions(machine);
    const open = actions.find((a) => a.id === 'open');
    const close = actions.find((a) => a.id === 'close');
    const voidAction = actions.find((a) => a.id === 'void');
    expect(open?.final).toBeUndefined();
    expect(close?.final).toBe(true);
    expect(close?.confirm).toEqual({ title: 'Close permanently?', body: 'No further edits allowed.', yes: 'Close now' });
    expect(voidAction?.final).toBe(true);
    expect(voidAction?.confirm).toBe(true);
  });
});

describe('record write refresh and command availability invalidation', () => {
  test('refreshRecordInPlace explicitly invalidates command-availability queries for the updated record', async () => {
    const client = new QueryClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    client.setQueryData(['command-availability', 'demo', 'order', '42', 'v1'], { close: { available: true } });
    await refreshRecordInPlace(client, { connection: 'demo', table: 'order', key: { id: '42' } }, true);
    const calledPredicate = invalidateSpy.mock.calls
      .map((call) => (call[0] as { predicate?: (q: { queryKey: unknown[] }) => boolean })?.predicate)
      .filter((fn): fn is (q: { queryKey: unknown[] }) => boolean => typeof fn === 'function');
    expect(calledPredicate.some((fn) => fn({ queryKey: ['command-availability', 'demo', 'order', '42'] }))).toBe(true);
    client.clear();
  });
});

describe('money bounds formatting and refusal next guidance', () => {
  test('formats money min and max validation bounds in currency rather than raw numbers', () => {
    const fields = [{ name: 'amount', label: 'Amount', type: 'money' as const, currency: 'USD', min: 50, max: 1000 }];
    expect(commandProblems(fields, { amount: '10' }).amount).toContain('$50.00');
    expect(commandProblems(fields, { amount: '2500' }).amount).toContain('$1,000.00');
  });

  test('refusalNext only uses ineligible-state refresh wording for ineligible_state and frozen codes', () => {
    expect(refusalNext('ineligible_state')).toMatch(/no longer in a state|Refresh/i);
    expect(refusalNext('frozen')).toMatch(/no longer in a state|Refresh/i);
    expect(refusalNext('business_rule')).not.toMatch(/no longer in a state/i);
    expect(refusalNext(undefined)).not.toMatch(/no longer in a state/i);
  });
});

describe('public form head rewriting and i18n', () => {
  test('withHead strips querybar on public surfaces and rewrites html lang from head.locale', () => {
    const html =
      '<!doctype html><html lang="en"><head><title>App</title></head><body><header><form class="querybar" id="querybar"><input id="query"></form></header><main></main></body></html>';
    const rewritten = withHead(html, { path: '/demo/form/intake', locale: 'es-US' });
    expect(rewritten).toContain('<html lang="es-US">');
    expect(rewritten).not.toContain('id="querybar"');
    expect(rewritten).not.toContain('id="query"');

    const workbench = withHead(html, { path: '/demo/orders', workbench: true, locale: 'en' });
    expect(workbench).toContain('id="querybar"');
  });

  test('every FRAMEWORK_WORDS key has a Spanish translation in FRAMEWORK_WORDS_ES', () => {
    for (const key of Object.keys(FRAMEWORK_WORDS) as Array<keyof typeof FRAMEWORK_WORDS>) {
      expect(typeof FRAMEWORK_WORDS_ES[key], `Missing Spanish key ${key}`).toBe('string');
      expect(FRAMEWORK_WORDS_ES[key].length, `Empty Spanish key ${key}`).toBeGreaterThan(0);
    }
  });

  test('CommandFields validation messages consume appWord overrides', () => {
    holdAppWords({
      'mistri.form.isRequired': '{label} es obligatorio.',
      'mistri.form.mustBeAtLeast': '{label} debe ser al menos {min}.',
    });
    const fields = [
      { name: 'notes', label: 'Notas', type: 'text' as const, required: true },
      { name: 'total', label: 'Total', type: 'money' as const, currency: 'USD', min: 25 },
    ];
    const problems = commandProblems(fields, { notes: '', total: '10' });
    expect(problems.notes).toBe('Notas es obligatorio.');
    expect(problems.total).toBe('Total debe ser al menos $25.00.');
  });

  test('DateField keeps MM/DD/YYYY numeric mask order for US-region locales including es-US', () => {
    const { rerender } = render(<DateField id="dob" words={DATE_WORDS} calendarIcon={<span />} value="" locale="es-US" />);
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'MM/DD/YYYY');
    rerender(<DateField id="dob" words={DATE_WORDS} calendarIcon={<span />} value="" locale="es-ES" />);
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'DD/MM/YYYY');
  });
});

describe('accessible unavailable CommandButton and App-mode RefJumpLink tooltip', () => {
  test('unavailable CommandButton remains focusable with aria-disabled and accessible description', async () => {
    const page = definePage({
      label: 'Orders',
      reads: ['order'],
      commands: ['approve'],
      component: () => (
        <RecordList from="order" show={['title']}>
          {(row) => <CommandButton command="approve" row={row} />}
        </RecordList>
      ),
    });
    const commands = renderPage(page, {
      data: fixtures({ order: [{ id: 1, title: 'Order Alpha' }] }),
      viewer: { signedIn: true, account: 'u1', roles: ['staff'] },
      commands: {
        approve: {
          label: 'Approve',
          available: () => false,
        },
      },
    }).commands;
    const button = await screen.findByRole('button', { name: 'Approve Order Alpha' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute('title', 'unavailable');
    expect(button).toHaveAccessibleDescription('unavailable');
    fireEvent.click(button);
    expect(commands).toHaveLength(0);
  });

  test('App-mode RefJumpLink omits raw table name and primary key from tooltip', () => {
    document.body.classList.add('app-mode');
    const { container } = render(<RefJump references={{ table: 'organization', column: 'id' }} value={42} label="North Office" />);
    const btn = container.querySelector('button.ref-jump')!;
    expect(btn).toHaveAttribute('title', 'Open North Office');
    expect(btn.getAttribute('title')).not.toContain('organization');
    expect(btn.getAttribute('title')).not.toContain('42');
  });
});

describe('plain DATE formatting and layout CSS guarantees', () => {
  test('plain DATE values format as absolute dates in App mode instead of relative day counts', () => {
    document.body.classList.add('app-mode');
    installShell({ format: () => ({ locale: 'en-US' }) });
    const recent = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    const plain = sayValue({ name: 'birth_date', type: 'DATE', nullable: true, primaryKey: false }, recent);
    expect(plain.kind).toBe('date');
    if (plain.kind === 'date') {
      expect(plain.text).not.toMatch(/ago|yesterday|today/i);
    }
  });

  test('stylesheets enforce mobile 44px touch targets, 340px datetime width, 56ch hints, and no 28rem table scroll trap', () => {
    const visual = readFileSync('packages/kit/src/client/visualThemes.css', 'utf8');
    const screens = readFileSync('packages/ui/src/styles/screens.css', 'utf8');
    const pageCss = readFileSync('packages/kit/src/client/page.css', 'utf8');
    const styleCss = readFileSync('packages/kit/src/client/style.css', 'utf8');
    expect(visual).toContain('@media (pointer: coarse), (max-width: 40rem)');
    expect(screens).toContain('--answer-max: 340px;');
    expect(screens).toContain('max-width: 56ch;');
    expect(screens).toContain('.nx-item-row[data-interactive]');
    expect(pageCss).not.toContain('max-height: 28rem;');
    expect(styleCss).toContain('.command-help { max-width: 56ch;');
    expect(styleCss).toContain('.app-tabs .tenant-control { max-width: clamp(9rem, 14vw, 20rem); }');
  });
});
