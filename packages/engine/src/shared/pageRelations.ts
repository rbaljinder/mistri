/**
 * Page relation discovery and numeric metric column selection, extracted from
 * `page.ts`.
 */
import { findTable, type DatabaseSchema } from './schema.js';
import { hopName } from './view.js';
import { pageHop, resolvePath } from './pagePaths.js';

/** One thing a section could be built from, ready to put in a menu. */
export interface Relation {
  /** The table a section would list or count. */
  from: string;
  /** How a row of it names the root. */
  path: string;
  /** What to call it, already disambiguated. */
  label: string;
  /** How many references away, for grouping "direct" from "further out". */
  hops: number;
  /** The foreign keys followed, so a builder can explain the route. */
  via: string[];
  /**
   * Every spelling of this path that resolves to it.
   *
   * A hop can be named by its constraint or by its column, and both are
   * legal — `resolvePath` accepts either. So the path in a hand-written
   * config (`customer_id`) and the path this function generates
   * (`invoice_fk_2`) are different strings for the same relationship, and
   * anything matching on the string alone decides they are different
   * relationships. The builder does exactly that when it looks up the
   * relation a section came from.
   */
  aliases: string[];
}

/**
 * Every way a table could reach this root, within a couple of hops.
 *
 * The one field nobody guesses when writing a page by hand is the path —
 * `invoice_id.customer_id` is obvious only once you already know it. So it is
 * not typed: the schema is asked what actually points here, directly and one
 * table further out, and each answer comes back with the path already
 * written.
 *
 * Two hops rather than the full depth limit. Three is a real relationship and
 * a list nobody can read: on a schema of this size it runs to hundreds of
 * entries, most of them routes no one would choose, and a menu that long is a
 * menu people close.
 */
export function relationsTo(schema: DatabaseSchema, baseId: string, maxHops = 2): Relation[] {
  const base = findTable(schema, baseId);
  if (!base) return [];

  const found: Relation[] = [];
  const seen = new Set<string>();
  /** Every spelling of each path already built, so deeper hops can extend them. */
  const aliasesOf = new Map<string, string[]>([['', ['']]]);

  const walk = (targetId: string, path: string[], via: string[], hops: number) => {
    if (hops > maxHops) return;
    for (const fk of schema.foreignKeys) {
      if (fk.to.table !== targetId) continue;
      const child = findTable(schema, fk.from.table);
      if (!child) continue;

      // Public logical constraint names may contain dots. Forward paths use
      // column-based hops, including all columns of a composite reference.
      const preferred = pageHop(schema, fk);
      if (preferred === undefined) continue;
      const next = [preferred, ...path];
      const route = next.join('.');
      const id = `${child.id}|${route}`;
      if (seen.has(id)) continue;
      seen.add(id);

      const target = findTable(schema, targetId);
      // Advertise only aliases that actually resolve to this exact hop.
      const hopNames = [...new Set([hopName(fk), fk.name])].filter((name) => {
        const resolved = resolvePath(schema, child.id, name).path;
        return resolved?.hops.length === 1 && resolved.hops[0] === fk;
      });
      const tailAliases = aliasesOf.get(path.join('.')) ?? [path.join('.')];
      const aliases = hopNames.flatMap((name) => tailAliases.map((tail) => (tail ? `${name}.${tail}` : name)));
      aliasesOf.set(route, aliases);

      found.push({
        from: child.id,
        path: route,
        aliases,
        label: child.name,
        hops: hops + 1,
        /* Table names and joining columns, innermost first so the description
           reads outward from the root. */
        via: [`${child.name}.${fk.from.columns.join(', ')} \u2192 ${target?.name ?? targetId}`, ...via],
      });

      /* Not through the root, and not through itself. A self-referencing key
         is a real relationship at one hop and an infinite regress past it. */
      if (child.id !== baseId && child.id !== targetId) {
        walk(
          child.id,
          next,
          [`${child.name}.${fk.from.columns.join(', ')} \u2192 ${findTable(schema, targetId)?.name ?? targetId}`, ...via],
          hops + 1,
        );
      }
    }
  };
  walk(base.id, [], [], 0);

  const steps = new Map<Relation, number>(found.map((r) => [r, 0]));
  for (let pass = 0; pass < 4; pass += 1) {
    const groups = new Map<string, Relation[]>();
    for (const r of found) {
      const label = qualify(r, steps.get(r) ?? 0);
      const group = groups.get(label);
      if (group) group.push(r);
      else groups.set(label, [r]);
    }
    let refined = false;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      for (const r of group) {
        steps.set(r, (steps.get(r) ?? 0) + 1);
        refined = true;
      }
    }
    if (!refined) break;
  }
  for (const r of found) r.label = qualify(r, steps.get(r) ?? 0);

  return found.sort((a, b) => a.hops - b.hops || a.label.localeCompare(b.label));
}

const hopColumns = (via: string | undefined) => via?.split(' \u2192 ')[0]?.split('.').slice(1).join('.') ?? '';

const hopTarget = (via: string | undefined) => via?.split('\u2192 ')[1] ?? '\u2026';

function qualify(r: Relation, step: number): string {
  const name = r.label.split(' via ')[0].split(' through ')[0];
  if (step <= 0) return name;
  if (r.hops === 1) {
    return step === 1 ? `${name} via ${hopColumns(r.via[0])}` : `${name} (${r.path})`;
  }
  if (step === 1) return `${name} through ${hopTarget(r.via[0])}`;
  if (step === 2 && r.hops === 2) {
    return `${name} through ${hopTarget(r.via[0])}.${hopColumns(r.via[r.via.length - 1])}`;
  }
  if (step === 2 || step === 3) {
    return `${name} through ${r.via.map((v) => hopColumns(v)).join(' \u2192 ')}`;
  }
  return `${name} (${r.path})`;
}

/** Columns of a table that a metric could summarise. `count` needs none. */
export function metricColumns(schema: DatabaseSchema, tableId: string): string[] {
  const table = findTable(schema, tableId);
  if (!table) return [];
  /* Only the numeric ones. `sum` of a name is not a question, and offering it
     produces a page that fails at run time for a reason the builder knew at
     build time. */
  return table.columns.filter((c) => /int|numeric|decimal|real|double|float|money|serial/i.test(c.type)).map((c) => c.name);
}
