import { describe, expect, test } from 'vitest';
import { chartLimit, windowed } from '../../../../engine/src/shared/dashboardAsks.js';
import {
  CurrencyFigures,
  EXACT,
  figureSayer,
  legendSayer,
  namedGroups,
  ownWindow,
  sayer,
  saysOwnTime,
  type Section,
} from './dashboardModel.js';
import { installShell } from '../shellMode.js';

describe('ownWindow', () => {
  const won = {
    kind: 'metric',
    title: 'Won',
    table: 'deal',
    over: 'closed_on',
    query: 'stage = won and closed_on = last 90 days',
    windowBase: 'stage = won',
  } as Section;

  test("names the window a section's own query sets on its over column", () => {
    expect(ownWindow(won)).toBe('last 90 days');
    expect(ownWindow({ ...won, query: 'closed_on = LAST   2   weeks', windowBase: '' })).toBe('last 2 weeks');
  });

  test('says nothing where the query windows another column, or none', () => {
    expect(ownWindow({ ...won, query: 'stage = won and opened_on = last 90 days' })).toBeUndefined();
    expect(ownWindow({ ...won, windowBase: undefined })).toBeUndefined();
    expect(ownWindow({ ...won, over: undefined })).toBeUndefined();
    expect(ownWindow({ ...won, query: 'stage = won and reclosed_on = last 90 days' })).toBeUndefined();
  });
});

test('a group of a reference is said by the name the answer gives it, and any other group as its key is said', () => {
  const say = (key: unknown) => `key ${String(key)}`;
  const answer = { names: { tenant_id: { 'north-motors': 'North Motors' } } };
  const sayKey = namedGroups(answer, 'tenant_id', say);
  expect(sayKey('north-motors')).toBe('North Motors');
  expect(sayKey('harbor-auto')).toBe('key harbor-auto');
  expect(sayKey(null)).toBe('key null');
  expect(namedGroups(answer, 'status', say)).toBe(say);
  expect(namedGroups(undefined, 'tenant_id', say)).toBe(say);
});

test('a measured fraction is said to a headline precision, not to every digit the database sent', () => {
  const say = sayer({
    kind: 'metric',
    title: 'Resolution SLA met',
    table: 'incident',
    measure: 'avg resolution_met * 100 as met',
  } as Section);
  expect(say('78.2608695652173913')).toBe('78.3');
  expect(say(78.26086956521739)).toBe('78.3');
  expect(say(0.034567)).toBe('0.0346');
  expect(say(1234.5678)).toBe('1,234.6');
  expect(say(42)).toBe('42');
  expect(say('9007199254740993'), 'an integer past 2^53 keeps every digit').toBe('9,007,199,254,740,993');
});

test("a metric's format and unit say its figure where the measure has no column's rule", () => {
  const section = { kind: 'metric', title: 'Resolution SLA met', table: 'incident', measure: 'avg resolution_met * 100 as met' };
  const share = sayer({ ...section, format: 'percent' } as Section);
  expect(share('78.2608695652173913')).toBe('78.3%');
  expect(share(100)).toBe('100%');
  // A share is said from a figure kept 0–100: a win rate of `avg won_flag * 100` is "53.8%", never "5,380%" or "53.8".
  expect(share(53.84615)).toBe('53.8%');
  expect(sayer({ ...section, format: 'number', unit: 'days' } as Section)(4.25)).toBe('4.3 days');
  expect(sayer({ ...section, format: 'money', unit: '/mo' } as Section)(1200)).toMatch(/^\$1,200(\.00)?\/mo$/);
});

test('a measure of seconds is said as a time taken, as a duration column is', () => {
  const taken = sayer({ kind: 'chart', table: 'ticket', by: 'team', measure: 'avg first_response_seconds', format: 'duration' } as Section);
  // An average comes back to every digit; a time taken is its two largest units.
  expect(taken('36120.4166666')).toMatch(/^10\s?h,? 2\s?m(in)?$/);
  expect(taken(183_600)).toMatch(/^2\s?d,? 3\s?h$/);
  expect(taken(45)).toMatch(/^45\s?s(ec)?$/);
  // A measure over a column whose rule says duration is said by that rule, with no format of its own.
  expect(figureSayer({ format: 'duration' })(5400)).toMatch(/^1\s?h,? 30\s?m(in)?$/);
});

test('money summed apart per currency is said per currency; one currency is a figure, its change said in it', () => {
  const section = { kind: 'metric', table: 'deal', format: 'money' } as Section;
  const mixed = new CurrencyFigures([
    ['USD', 1200],
    ['JPY', 5000],
  ]);
  expect(sayer(section)(mixed)).toMatch(/^\$1,200(\.00)? · ¥5,000$/);
  // Several currencies are no one number: a change or a goal against them is not said.
  expect(Number.isNaN(Number(mixed))).toBe(true);
  const yen = new CurrencyFigures([['JPY', 5000]]);
  expect(Number(yen)).toBe(5000);
  expect(sayer(section, yen)(250)).toBe('¥250');
});

test('a metric card says money exact by default, a balance to the cent; compact only where it says so', () => {
  const section = { kind: 'metric', title: 'Available balance', table: 'account', measure: 'sum balance', format: 'money' } as Section;
  const card = sayer(section, undefined, { card: true });
  // A field report's balance read "$28K": a balance is read to the cent, at any size.
  expect(card(28_123.45)).toBe('$28,123.45');
  expect(card(414_100)).toBe('$414,100');
  expect(card(950)).toBe('$950');
  expect(card(0)).toBe('$0');
  expect(card(-12.5)).toBe('-$12.50');
  expect(card('90071992547409931.25')).toBe('$90,071,992,547,409,931.25');
  // Kept in cents, the sum is said by its digits: 9007199254740993 cents, where Number() reads ...409.92.
  expect(figureSayer({ format: 'money', currency: 'USD', minor: true }, undefined, EXACT)('9007199254740993')).toBe(
    '$90,071,992,547,409.93',
  );
  // A revenue card glanced at beside its trend says `figure: 'compact'`, and keeps one rule across a strip.
  const compact = sayer({ ...section, figure: 'compact' } as Section, undefined, { card: true });
  expect(compact(414_100)).toBe('$414.1K');
  expect(compact(27_300)).toBe('$27.3K');
  expect(compact(950)).toBe('$950.00');
  // Its title, and what a screen reader hears, are exact either way.
  expect(sayer({ ...section, figure: 'compact' } as Section, undefined, { whole: true })(28_123.45)).toBe('$28,123.45');
  // A six-figure sum with cents wrapped in a quarter-width card: `figure: 'whole'` rounds to the major unit, at any size.
  const whole = sayer({ ...section, figure: 'whole' } as Section, undefined, { card: true });
  expect(whole(412_380.49)).toBe('$412,380');
  expect(whole(1_250_000.6)).toBe('$1,250,001');
  expect(whole(950.4)).toBe('$950');
  expect(whole(-12.5)).toBe('-$13');
  // Its title and what a screen reader hears keep the cents.
  expect(sayer({ ...section, figure: 'whole' } as Section, undefined, { whole: true })(412_380.49)).toBe('$412,380.49');
  // Outside a card a figure is read against its neighbours: exact to a hundred thousand, compact past it.
  expect(sayer(section)(27_300)).toBe('$27,300.00');
  expect(sayer(section)(414_100)).toBe('$414.1K');
});

test("a window picked replaces the author's on a metric and on the whole it is a share of, so both count one cohort", () => {
  const section = {
    kind: 'metric',
    table: 'application',
    query: 'status = approved and decided_on = last 90 days',
    windowBase: 'status = approved',
    over: 'decided_on',
    target: { table: 'application', measure: 'count', over: 'decided_on', query: 'decided_on = last 90 days', windowBase: '' },
    targetWhole: true,
  } as Section;
  const out = windowed(section, 'this month');
  expect(out.query).toBe('status = approved and decided_on = this month');
  expect(typeof out.target === 'object' && out.target.query).toBe('decided_on = this month');
});

test("a line over two keys asks for every period of every series, not the server's twenty-row default", () => {
  // `month created_on, source` is a row per month per source: twenty rows ended at March and every line fell to zero.
  expect(chartLimit({ shape: 'line', by: 'created_on, source' })).toBe(400);
  // One key keeps the section's own limit.
  expect(chartLimit({ shape: 'line', by: 'created_on', limit: 12 })).toBe(12);
});

test("a stacked chart's figures are one form, the compact threshold held in the major unit of money kept in cents", () => {
  installShell({ display: () => ({ format: 'money', minor: true, currency: 'USD' }) });
  const section = { kind: 'chart', table: 'invoice', measure: 'sum amount', by: 'due_on, status', shape: 'stacked' } as Section;
  // $69,800 and $14,234.74, stored as cents: nothing reaches $100,000, so every figure is exact, as the bars are.
  const exact = legendSayer(section, [6_980_000, 1_423_474]);
  expect(exact(6_980_000)).toBe('$69,800.00');
  expect(exact(1_423_474)).toBe('$14,234.74');
  // One series past $100,000 puts every figure in the compact form, the small ones with it.
  const compact = legendSayer(section, [20_000_000, 1_423_474]);
  expect(compact(20_000_000)).toBe('$200K');
  expect(compact(1_423_474)).toBe('$14.2K');
});

test("a measure counted in cents is said in dollars: the section's `minor`, or the column's own rule under a format", () => {
  // A field report: a cents column drawn by a value component has no money rule, and its sum said a hundred times too large.
  installShell({ display: () => ({ component: 'price' }) });
  const section = { kind: 'metric', title: 'Billed', table: 'invoice', measure: 'sum total_cents' } as Section;
  expect(sayer({ ...section, format: 'money', minor: true } as Section, undefined, { card: true })(41_238_049)).toBe('$412,380.49');
  // `minor` alone says money: cents are never anything else.
  expect(sayer({ ...section, minor: true } as Section)(1_999)).toBe('$19.99');
  // A column whose rule counts cents keeps counting them where the section says money.
  installShell({ display: () => ({ format: 'money', minor: true, currency: 'EUR' }) });
  expect(sayer({ ...section, format: 'money' } as Section, undefined, { card: true })(1_999)).toBe('€19.99');
  // Another word for the figure stands alone.
  expect(sayer({ ...section, format: 'number' } as Section)(1_999)).toBe('1,999');
});

test("a breakdown's figures are one form: every one compact where one reaches a hundred thousand", () => {
  installShell({ display: () => ({ format: 'money', minor: true, currency: 'USD' }) });
  const section = { kind: 'breakdown', table: 'invoice', measure: 'sum amount', by: 'status' } as Section;
  // $412,380.49 beside $27,300 and $512.40, stored as cents.
  const mixed = sayer(section).among([41_238_049, 2_730_000, 51_240]);
  expect(mixed(41_238_049)).toBe('$412.4K');
  expect(mixed(2_730_000)).toBe('$27.3K');
  expect(mixed(51_240)).toBe('$512');
  // Nothing past a hundred thousand: exact, cents where one has some.
  const exact = sayer(section).among([2_730_000, 51_240]);
  expect(exact(2_730_000)).toBe('$27,300.00');
  expect(exact(51_240)).toBe('$512.40');
});

test('a figure whose own query says a time is about that time, so it is never captioned Right now', () => {
  expect(saysOwnTime('placed_at = last 7 days and status != returned')).toBe(true);
  expect(saysOwnTime('due_on = this month')).toBe(true);
  expect(saysOwnTime('reported_on = today')).toBe(true);
  // A state, a count, a word that only looks like a time: what stands now, and is said so.
  expect(saysOwnTime('status = paid')).toBe(false);
  expect(saysOwnTime('note contains "last week"')).toBe(false);
  expect(saysOwnTime(undefined)).toBe(false);
});

test('empty avg, min, max, and median measures render an em-dash without appending a unit, while count and sum keep zero', () => {
  installShell({ display: () => null });
  for (const measure of ['avg resolve_minutes', 'min resolve_minutes', 'max resolve_minutes', 'median resolve_minutes']) {
    const say = sayer({ kind: 'metric', title: 'MTTR', table: 'ticket', measure, unit: 'min' } as Section, null, { card: true });
    expect(say(null)).toBe('—');
    expect(say(undefined)).toBe('—');
    expect(say(12)).toBe('12 min');
  }
  const sayCount = sayer({ kind: 'metric', title: 'Open', table: 'ticket', measure: 'count' } as Section, null, { card: true });
  expect(sayCount(null)).toBe('0');
  const saySum = sayer({ kind: 'metric', title: 'Total', table: 'ticket', measure: 'sum amount' } as Section, null, { card: true });
  expect(saySum(null)).toBe('0');
});

test('a money display rule with round: true rounds fractional amounts to major units on dashboard metrics', () => {
  installShell({ display: () => ({ format: 'money', minor: true, currency: 'USD', round: true }) });
  const section = { kind: 'metric', title: 'Est monthly', table: 'quote', measure: 'sum monthly_cents' } as Section;
  expect(sayer(section, undefined, { card: true })(67_917)).toBe('$679');
  expect(sayer(section, undefined, { card: true })(67_980)).toBe('$680');
});

