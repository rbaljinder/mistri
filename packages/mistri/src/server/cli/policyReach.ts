/**
 * What a policy gave a principal, said as text a person reviews, and policy.lock, which holds that text.
 *
 * A row policy is code: nothing can read off it that `ticket: true` was meant for the desk and not for customers.
 * What `mistri policy verify` can do is run it, say which rows came back (`rows where account_id = <account id>`,
 * `every row`), and refuse a difference from what somebody reviewed and committed. The lock is that review, as
 * authority.lock is a grant's (app/authorityLock.ts), and is only ever written on purpose (`--write-lock`).
 */
import type { Condition } from '@mistriwork/engine/shared/filter.js';
import type { RowScope, RowScopeFilter, ViaCondition } from '@mistriwork/engine/shared/rowScope.js';

export const POLICY_LOCK = 'policy.lock';

type Rule = RowScope[string] | undefined;

/** The values that are one principal's and nobody else's, each with the word the text says in its place. */
export type OwnValues = ReadonlyArray<readonly [value: string, word: string]>;

export const EVERY_ROW = 'every row';
export const NO_ROW = 'no row';

/* A lock is compared on another day than it was written: a policy that reads the clock says a new moment each run. */
const DATE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const YEAR = 366 * 24 * 60 * 60 * 1000;
const LISTED = 12;

function sayValue(value: unknown, own: OwnValues): string {
  if (typeof value === 'string') {
    for (const [mine, word] of own) if (value === mine) return word;
    if (DATE.test(value)) return '<a date>';
    let text = value;
    // `user:<account id>`: a value made from the principal's is still the principal's.
    for (const [mine, word] of own) text = text.replaceAll(mine, word);
    return JSON.stringify(text);
  }
  if (typeof value === 'number' && Math.abs(value - Date.now()) < YEAR) return '<a moment>';
  return JSON.stringify(value) ?? 'nothing';
}

const sayColumns = (column: string | readonly string[]) => (typeof column === 'string' ? column : `(${column.join(', ')})`);

function sayCondition(given: Condition | ViaCondition, own: OwnValues): string {
  if (given.via !== undefined) {
    const via = given.via as ViaCondition['via'];
    const where = via.where?.length ? ` where ${sayGroups(via.where, own)}` : '';
    return `${sayColumns(given.column)} is the ${sayColumns(via.column)} of a ${via.resource} row it may see${where}`;
  }
  const test = given as Condition;
  if (test.op === 'isNull') return `${test.column} is null`;
  if (test.op === 'isNotNull') return `${test.column} is not null`;
  if (test.other !== undefined) return `${test.column} ${test.op} ${test.other}`;
  if (Array.isArray(test.value)) {
    const values = test.value.map((value) => sayValue(value, own)).sort();
    const more = values.length - LISTED;
    return `${test.column} ${test.op} (${values.slice(0, LISTED).join(', ')}${more > 0 ? `, and ${more} more` : ''})`;
  }
  return `${test.column} ${test.op} ${sayValue(test.value, own)}`;
}

const sayGroups = (groups: ReadonlyArray<ReadonlyArray<Condition | ViaCondition>>, own: OwnValues): string =>
  groups
    .map((group) => group.map((condition) => sayCondition(condition, own)).join(' and '))
    .sort()
    .join(', or ');

/** The rows a rule gives, in words that are the same for every principal it treats alike. */
export function sayReach(rule: Rule, own: OwnValues): string {
  if (rule === true) return EVERY_ROW;
  if (!rule || !rule.groups.length) return NO_ROW;
  // A group of no conditions holds for every row, whatever stands beside it.
  if (rule.groups.some((group) => !group.length)) return EVERY_ROW;
  return `rows where ${sayGroups(rule.groups, own)}`;
}

/** The columns a rule compares with one of the principal's own values, where a real owner's value can be read. */
export function ownedBy(rule: Rule, value: string): string[] {
  if (!rule || rule === true) return [];
  return [
    ...new Set(
      rule.groups
        .flat()
        .filter((test) => test.via === undefined && test.op === '=' && (test as Condition).value === value)
        .map((test) => test.column as string),
    ),
  ];
}

/* ---------- a row judged apart from the SQL that read it ---------- */

type Row = Readonly<Record<string, unknown>>;

const plain = (value: unknown) => (typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
const folded = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase();

/** `undefined` where only the database can say: a pattern, an order, a collation, another table's rows. */
function equal(held: unknown, wanted: unknown): boolean | undefined {
  if (held === null || held === undefined) return false;
  if (typeof held === 'object') return undefined;
  const [a, b] = [plain(held), plain(wanted)];
  if (a === b) return true;
  // A column's collation may hold these the same, and a number has more than one spelling (10 and 10.00).
  if (folded(a) === folded(b) || (a.trim() !== '' && b.trim() !== '' && Number(a) === Number(b))) return undefined;
  return DATE.test(a) || DATE.test(b) ? undefined : false;
}

function holds(given: Condition | ViaCondition, row: Row): boolean | undefined {
  if (given.via !== undefined) return undefined;
  const test = given as Condition;
  if (test.other !== undefined || !Object.hasOwn(row, test.column)) return undefined;
  const held = row[test.column];
  switch (test.op) {
    case 'isNull':
      return held === null;
    case 'isNotNull':
      return held !== null;
    case '=':
      return equal(held, test.value);
    case '!=': {
      if (held === null) return false;
      const same = equal(held, test.value);
      return same === undefined ? undefined : !same;
    }
    case 'in': {
      const found = (Array.isArray(test.value) ? test.value : []).map((value) => equal(held, value));
      return found.includes(true) ? true : found.includes(undefined) ? undefined : false;
    }
    default:
      return undefined;
  }
}

/**
 * Whether a rule gives this row, worked out here rather than by the SQL that returned it: false is a row the reader was
 * handed and the policy does not give. `undefined` where a condition is one only the database can judge.
 */
export function givesRow(rule: Rule, row: Row): boolean | undefined {
  if (rule === true) return true;
  if (!rule) return false;
  const groups = (rule as RowScopeFilter).groups.map((group) => {
    const tests = group.map((test) => holds(test, row));
    return tests.includes(false) ? false : tests.includes(undefined) ? undefined : true;
  });
  return groups.includes(true) ? true : groups.includes(undefined) ? undefined : false;
}

/* ---------- policy.lock ---------- */

/** One fact of a lock: whose rows of which table (`subject`), and which they are. */
export interface ReachFact {
  readonly subject: string;
  readonly reach: string;
  /** A principal `--as` named: judged only on a run that names them again. */
  readonly named?: true;
}

const HEAD = [
  "# policy.lock: the rows this App's policy gives each reader, one fact per line, as it answered when it was run.",
  '# Written by `mistri policy verify --app <dir> --db <database> --write-lock`. `mistri policy verify` fails while the',
  '# policy answers otherwise: read the difference, and write it again only if it is what you mean.',
];

const factLine = (fact: ReachFact) => `${fact.subject}: ${fact.reach}`;

export const policyLockText = (facts: readonly ReachFact[]): string => `${[...HEAD, '', ...facts.map(factLine).sort()].join('\n')}\n`;

export interface PolicyLockDiff {
  /** What the lock does not say, or says otherwise: `was` is what it said, absent for a fact it never held. */
  readonly changed: ReadonlyArray<{
    readonly subject: string;
    readonly was?: string;
    readonly now?: string;
  }>;
  /** The `--as` principals the lock holds and this run did not name. */
  readonly unnamed: readonly string[];
}

const lineOf = (line: string): [string, string] => {
  const at = line.indexOf(': ');
  return at < 0 ? [line, ''] : [line.slice(0, at), line.slice(at + 2)];
};
/** ` as <who> reads `: how a named principal's subject is spelled (`namedSubject`). */
const NAMED = /^\S+ \S+ as (\S+) (?:reads|commands reach) /;

export function comparePolicyLock(text: string, facts: readonly ReachFact[]): PolicyLockDiff {
  const locked = new Map(
    text
      .split(/\r?\n/)
      .filter((line) => line.trim() && !line.startsWith('#'))
      .map(lineOf),
  );
  const changed: Array<{ subject: string; was?: string; now?: string }> = [];
  for (const { subject, reach, named } of facts) {
    const was = locked.get(subject);
    locked.delete(subject);
    // Naming one more person to look at is not a change of the policy.
    if (was === reach || (named && was === undefined)) continue;
    changed.push({
      subject,
      ...(was === undefined ? {} : { was }),
      now: reach,
    });
  }
  const ran = new Set(facts.filter((fact) => fact.named).map((fact) => NAMED.exec(fact.subject)?.[1]));
  const unnamed = new Set<string>();
  for (const [subject, was] of locked) {
    const who = NAMED.exec(subject)?.[1];
    if (who !== undefined && !ran.has(who)) unnamed.add(who);
    else changed.push({ subject, was });
  }
  return { changed, unnamed: [...unnamed].sort() };
}
