/**
 * Predefined views configuration parser (`views` section of `mistri.json` /
 * `tablewalk.json`), extracted from `view.ts`.
 */
import type { Op } from './filter.js';
import { slug } from './slug.js';
import {
  AGGREGATE_FNS,
  type AggregateFn,
  type ViewAggregate,
  type ViewColumn,
  type ViewCondition,
  type ViewDef,
  type ViewFilter,
  type ViewOrder,
} from './viewPaths.js';

export function parseViewsConfig(raw: unknown, where: string): ViewDef[] {
  const views = (raw as { views?: unknown })?.views;
  if (views === undefined) return [];
  if (!Array.isArray(views)) throw new Error(`${where}: "views" must be an array.`);

  const seen = new Set<string>();
  return views.map((entry, i) => {
    const at = `${where}: view ${i + 1}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${at} is not an object.`);
    }
    const v = entry as Record<string, unknown>;
    if (typeof v.name !== 'string' || !v.name.trim()) throw new Error(`${at} has no "name".`);

    /* A view may be written down instead of built out of objects. The text
       form needs a schema to resolve, which a config file does not have, so
       it is carried through and expanded when a connection is open — and any
       error it holds is reported against that view rather than swallowed. */
    const text = v.text === undefined ? undefined : String(v.text).trim();
    if (v.text !== undefined && (typeof v.text !== 'string' || !text)) {
      throw new Error(`${at} ("${v.name}") has a "text" that is not a non-empty string.`);
    }
    if (text && v.base !== undefined) {
      throw new Error(`${at} ("${v.name}") has both "text" and "base". The text form already names its table.`);
    }
    if (!text && (typeof v.base !== 'string' || !v.base.trim())) {
      throw new Error(`${at} ("${v.name}") has no "base" table.`);
    }
    const id = v.id === undefined ? `config-${slug(v.name, 'view')}` : String(v.id);
    if (v.id !== undefined && (typeof v.id !== 'string' || !v.id.trim())) {
      throw new Error(`${at} ("${v.name}") has an "id" that is not a non-empty string.`);
    }
    if (seen.has(id)) throw new Error(`${at} ("${v.name}") repeats the id "${id}".`);
    seen.add(id);

    const columns = parseColumns(v.columns, at, String(v.name));
    const aggregates = parseAggregates(v.aggregates, at, String(v.name));
    const filter = parseFilter(v.filter, at, String(v.name));
    const orderBy = parseOrder(v.orderBy, at, String(v.name));

    if (v.limit !== undefined && (typeof v.limit !== 'number' || !Number.isFinite(v.limit))) {
      throw new Error(`${at} ("${v.name}") has a "limit" that is not a number.`);
    }
    if (v.connection !== undefined && typeof v.connection !== 'string') {
      throw new Error(`${at} ("${v.name}") has a "connection" that is not a string.`);
    }

    return {
      id,
      name: v.name.trim(),
      base: text ? text.trim().split(/\s+/)[0] : (v.base as string).trim(),
      text,
      columns,
      aggregates,
      filter,
      orderBy,
      limit: v.limit as number | undefined,
      connection: v.connection as string | undefined,
      source: 'config' as const,
    };
  });
}

function parseColumns(raw: unknown, at: string, name: string): ViewColumn[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${at} ("${name}") has "columns" that is not an array.`);
  return raw.map((col, j) => {
    const where = `${at} ("${name}"), column ${j + 1}`;
    if (typeof col === 'string') {
      if (!col.trim()) throw new Error(`${where} is empty.`);
      return { path: col.trim() };
    }
    if (!col || typeof col !== 'object') throw new Error(`${where} is not a string or an object.`);
    const c = col as Record<string, unknown>;
    if (typeof c.path !== 'string' || !c.path.trim()) throw new Error(`${where} has no "path".`);
    if (c.alias !== undefined && (typeof c.alias !== 'string' || !c.alias.trim())) {
      throw new Error(`${where} has an "alias" that is not a non-empty string.`);
    }
    return { path: c.path.trim(), alias: c.alias as string | undefined };
  });
}

function parseAggregates(raw: unknown, at: string, name: string): ViewAggregate[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${at} ("${name}") has "aggregates" that is not an array.`);
  return raw.map((entry, j) => {
    const where = `${at} ("${name}"), aggregate ${j + 1}`;
    if (!entry || typeof entry !== 'object') throw new Error(`${where} is not an object.`);
    const a = entry as Record<string, unknown>;
    if (typeof a.fn !== 'string' || !AGGREGATE_FNS.includes(a.fn as AggregateFn)) {
      throw new Error(`${where} has an unknown "fn". Use one of: ${AGGREGATE_FNS.join(', ')}.`);
    }
    if (typeof a.via !== 'string' || !a.via.trim()) throw new Error(`${where} has no "via".`);
    if (a.fn !== 'count' && (typeof a.column !== 'string' || !a.column.trim())) {
      throw new Error(`${where} is a ${a.fn} and needs a "column" to summarize.`);
    }
    if (a.on !== undefined && typeof a.on !== 'string') {
      throw new Error(`${where} has an "on" that is not a string.`);
    }
    if (a.alias !== undefined && (typeof a.alias !== 'string' || !a.alias.trim())) {
      throw new Error(`${where} has an "alias" that is not a non-empty string.`);
    }
    return {
      fn: a.fn as AggregateFn,
      via: a.via.trim(),
      on: a.on as string | undefined,
      column: typeof a.column === 'string' ? a.column.trim() : undefined,
      alias: a.alias as string | undefined,
    };
  });
}

const OPS: Op[] = ['=', '!=', '>', '>=', '<', '<=', 'contains', 'startsWith', 'endsWith', 'like', 'in', 'isNull', 'isNotNull'];

function parseFilter(raw: unknown, at: string, name: string): ViewFilter | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${at} ("${name}") has a "filter" that is not an object.`);
  }
  const groups = (raw as { groups?: unknown }).groups;
  if (!Array.isArray(groups)) throw new Error(`${at} ("${name}") has a "filter" with no "groups" array.`);
  return {
    groups: groups.map((group, g) => {
      if (!Array.isArray(group)) throw new Error(`${at} ("${name}"), filter group ${g + 1} is not an array.`);
      return group.map((cond, c) => {
        const where = `${at} ("${name}"), filter group ${g + 1} condition ${c + 1}`;
        if (!cond || typeof cond !== 'object') throw new Error(`${where} is not an object.`);
        const x = cond as Record<string, unknown>;
        if (typeof x.path !== 'string' || !x.path.trim()) throw new Error(`${where} has no "path".`);
        if (typeof x.op !== 'string' || !OPS.includes(x.op as Op)) {
          throw new Error(`${where} has an unknown operator "${String(x.op)}". Use one of: ${OPS.join(', ')}.`);
        }
        if (x.other !== undefined && (typeof x.other !== 'string' || !x.other.trim())) {
          throw new Error(`${where} has an "other" that is not a path.`);
        }
        return typeof x.other === 'string'
          ? { path: x.path.trim(), op: x.op as Op, other: x.other.trim() }
          : { path: x.path.trim(), op: x.op as Op, value: x.value as ViewCondition['value'] };
      });
    }),
  };
}

function parseOrder(raw: unknown, at: string, name: string): ViewOrder[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${at} ("${name}") has an "orderBy" that is not an array.`);
  return raw.map((entry, j) => {
    const where = `${at} ("${name}"), orderBy ${j + 1}`;
    if (typeof entry === 'string') return { path: entry, direction: 'asc' as const };
    if (!entry || typeof entry !== 'object') throw new Error(`${where} is not a string or an object.`);
    const o = entry as Record<string, unknown>;
    if (typeof o.path !== 'string' || !o.path.trim()) throw new Error(`${where} has no "path".`);
    const direction = o.direction === undefined ? 'asc' : o.direction;
    if (direction !== 'asc' && direction !== 'desc') {
      throw new Error(`${where} has a "direction" that is not "asc" or "desc".`);
    }
    return { path: o.path.trim(), direction };
  });
}
