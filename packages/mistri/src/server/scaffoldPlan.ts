/**
 * The scaffold's plan AST (`Call`, `Ref`, `filled`, `call`), helper evaluator
 * (`SCAFFOLD_HELPERS`, `evaluate`), and TypeScript source renderer (`render`,
 * `helpersIn`). Kept separate from schema analysis and App drafting so the
 * single-plan dual-reading (code + validated data) stays self-contained.
 */

/* What each helper the draft calls returns: exactly the JSON it stands for,
   as packages/mistri/schema/app.mjs defines it. Restated rather than imported because the
   server build compiles src/ alone; test/scaffold.test.ts holds each one to
   the shipped helper, argument for argument. */
export type Opts = Record<string, unknown>;

export const SCAFFOLD_HELPERS = {
  listView: (label: string, from: string, opts: Opts = {}) => ({ kind: 'list', label, from, ...opts }),
  dashboard: (label: string, sections: unknown[], opts: Opts = {}) => ({ kind: 'dashboard', label, sections, ...opts }),
  metric: (title: string, from: string, opts: Opts = {}) => ({ kind: 'metric', title, from, ...opts }),
  breakdown: (title: string, from: string, by: string, opts: Opts = {}) => ({ kind: 'breakdown', title, from, by, ...opts }),
  chart: (title: string, from: string, by: string, opts: Opts = {}) => ({ kind: 'chart', title, from, by, ...opts }),
  rows: (title: string, from: string, opts: Opts = {}) => ({ kind: 'rows', title, from, ...opts }),
  firstRun: (title: string, steps: unknown[], opts: Opts = {}) => ({ kind: 'firstRun', title, steps, ...opts }),
  page: (base: string, sections: unknown[], opts?: Opts) => ({ base, sections, ...(opts ?? {}) }),
  fields: (show: string[], opts: Opts = {}) => ({ kind: 'fields', show, ...opts }),
  header: (opts: Opts) => ({ kind: 'header', ...opts }),
  history: (title?: string, opts: Opts = {}) => ({ kind: 'history', ...(title === undefined ? {} : { title }), ...opts }),
  related: (title: string, from: string, whose: string, opts: Opts = {}) => ({ kind: 'list', title, from, whose, ...opts }),
  card: (title: string, reference: string, show: string[] = [], opts: Opts = {}) => ({
    kind: 'card',
    title,
    show: [reference, ...show.map((p) => `${reference}.${p}`)],
    ...opts,
  }),
  current: (title: string, from: string, whose: string, opts: Opts = {}) => ({ kind: 'current', title, from, whose, ...opts }),
  action: (label: string, opts: Opts = {}) => ({ ...opts, label }),
  'rollup.count': (from: string, opts: Opts = {}) => ({ fn: 'count', from, ...opts }),
  'rollup.sum': (from: string, column: string, opts: Opts = {}) => ({ fn: 'sum', from, column, ...opts }),
  navGroup: (id: string, label: string, children: unknown[], opts: Opts = {}) => ({ id, label, children, ...opts }),
  machine: (column: string, states: unknown, opts: Opts = {}) => ({ column, states, ...opts }),
  /* A member of an exported namespace, rendered as written and imported by its namespace. */
  'computed.number': (value: string) => ({ type: 'number', value }),
} as const;
const HELPERS = SCAFFOLD_HELPERS;
type Helper = keyof typeof HELPERS;

/** A helper call: rendered as `fn(args)`, evaluated by the helper itself. */
export class Call {
  constructor(
    readonly fn: Helper,
    readonly args: unknown[],
  ) {}
}

/** A name another module exports: rendered bare, evaluated to what it names. */
export class Ref {
  constructor(
    readonly name: string,
    readonly value: unknown,
  ) {}
}

/** A value `@mistriwork/mistri/app` exports — `today`, `now` — rendered bare and imported beside the helpers. */
class Constant extends Ref {}

export const filled = (word: 'today' | 'now') => new Constant(word, { auto: word });
export const call = (fn: Helper, ...args: unknown[]) => new Call(fn, args);

export function evaluate(value: unknown): unknown {
  if (value instanceof Call) return (HELPERS[value.fn] as (...args: unknown[]) => unknown)(...value.args.map(evaluate));
  if (value instanceof Ref) return evaluate(value.value);
  if (Array.isArray(value)) return value.map(evaluate);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, evaluate(v)]));
  return value;
}

/** Every helper a tree calls, for the module's import line. */
export function helpersIn(value: unknown, into = new Set<string>()): Set<string> {
  if (value instanceof Constant) into.add(value.name);
  else if (value instanceof Call) {
    into.add(value.fn.split('.')[0]);
    value.args.forEach((arg) => helpersIn(arg, into));
  } else if (Array.isArray(value)) value.forEach((item) => helpersIn(item, into));
  else if (value && typeof value === 'object' && !(value instanceof Ref)) Object.values(value).forEach((v) => helpersIn(v, into));
  return into;
}

const WIDTH = 100;
const quote = (text: string) => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
const propertyKey = (key: string) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : quote(key));

/** The tree on one line, the way a person writes a short one. */
function inline(value: unknown): string {
  if (value instanceof Ref) return value.name;
  if (value instanceof Call) return `${value.fn}(${value.args.map(inline).join(', ')})`;
  if (typeof value === 'string') return quote(value);
  if (Array.isArray(value)) return `[${value.map(inline).join(', ')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (!entries.length) return '{}';
    return `{ ${entries.map(([k, v]) => (v instanceof Ref && v.name === k ? k : `${propertyKey(k)}: ${inline(v)}`)).join(', ')} }`;
  }
  return String(value);
}

/** The tree as source: one line where it fits in `WIDTH` after `used` characters, else broken at its brackets. */
export function render(value: unknown, indent: string, used: number): string {
  const flat = inline(value);
  if (
    used + flat.length <= WIDTH ||
    !(value instanceof Call || Array.isArray(value) || (value && typeof value === 'object' && !(value instanceof Ref)))
  ) {
    return flat;
  }
  const inner = `${indent}  `;
  if (value instanceof Call) {
    /* Leading arguments stay on the call's line; the one that does not fit
       breaks, and what follows it starts where its closing bracket left off. */
    let text = `${value.fn}(`;
    value.args.forEach((arg, i) => {
      const lastLine = text.slice(text.lastIndexOf('\n') + 1);
      const column = text.includes('\n') ? lastLine.length : used + lastLine.length;
      text += `${i ? ', ' : ''}${render(arg, indent, column + (i ? 2 : 0))}`;
    });
    return `${text})`;
  }
  if (Array.isArray(value)) {
    /* A list of words is packed, the way a person writes `show`; anything else goes one to a line. */
    if (value.every((item) => typeof item === 'string' || typeof item === 'number')) {
      const lines: string[] = [];
      for (const item of value.map(inline)) {
        const last = lines.at(-1);
        if (last !== undefined && inner.length + last.length + item.length + 2 <= WIDTH) lines[lines.length - 1] = `${last}, ${item}`;
        else lines.push(item);
      }
      return `[\n${lines.map((line) => `${inner}${line},\n`).join('')}${indent}]`;
    }
    return `[\n${value.map((item) => `${inner}${render(item, inner, inner.length)},\n`).join('')}${indent}]`;
  }
  return `{\n${Object.entries(value as Record<string, unknown>)
    .map(([k, v]) => {
      if (v instanceof Ref && v.name === k) return `${inner}${k},\n`;
      const lead = `${inner}${propertyKey(k)}: `;
      return `${lead}${render(v, inner, lead.length)},\n`;
    })
    .join('')}${indent}}`;
}
