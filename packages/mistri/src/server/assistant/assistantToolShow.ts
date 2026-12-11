/**
 * The assistant's `show` tool and progressive partial-block preview parser
 * (`partialBlockFromJson`).
 *
 * Extracted from `assistantTools.ts` as a leaf module: builds display blocks
 * (custom blocks, callouts, tabs, metrics strips, record cards, timelines,
 * galleries, calendars, funnels, boards, tables, charts and breakdowns) from
 * viewer-scoped loopback queries.
 */
import type { AppAssistant } from '../../shared/appAssistant.js';
import { propValue } from '@mistriwork/engine/shared/appComponents.js';
import { primaryKey } from '@mistriwork/engine/shared/schema.js';
import { dashboardListQuery } from '@mistriwork/engine/shared/dashboardAsks.js';
import { lookupsOf } from '../http/firstPaintRooms.js';
import {
  MAX_ROWS,
  TABLE_ROWS_TO_MODEL,
  ToolRefusal,
  clipped,
  plain,
  type AssistantBlock,
  type ToolContext,
  type ToolSession,
} from './assistantToolTypes.js';

const SORT = /^[A-Za-z_][\w.]*(?: (?:asc|desc))?$/;
const CHART_SHAPES = new Set(['bar', 'line', 'donut', 'waterfall', 'treemap', 'heatmap', 'scatter']);
const CALLOUT_TONES = new Set(['info', 'good', 'warning', 'critical'] as const);
type CalloutTone = 'info' | 'good' | 'warning' | 'critical';

/** Answer the assistant's `show` tool call, returning a model summary and optional visual block. */
export async function show(
  context: ToolContext,
  session: ToolSession,
  input: Record<string, unknown>,
  depth = 0,
): Promise<{ result: Record<string, unknown>; label: string; block?: AssistantBlock }> {
  const kind = String(input.kind ?? '');
  const customDecls = session.assistant.customBlocks;
  const hasCustom = Boolean(customDecls && Object.keys(customDecls).length);
  const allowedKinds = [...(session.assistant.blocks as string[]), ...(hasCustom ? ['custom'] : [])];
  if (!allowedKinds.includes(kind)) throw new ToolRefusal(`show draws ${allowedKinds.join(', ')}.`);
  const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 120) : undefined;

  if (kind === 'custom') {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const decl = name && customDecls ? customDecls[name] : undefined;
    if (!decl) {
      throw new ToolRefusal(
        `show(custom) names "${name}", which is not a declared custom block. Available: ${Object.keys(customDecls ?? {}).join(', ') || 'none'}.`,
      );
    }
    const rawProps = input.props;
    if (rawProps !== undefined && (!rawProps || typeof rawProps !== 'object' || Array.isArray(rawProps))) {
      throw new ToolRefusal(`custom block "${name}" expects props to be an object.`);
    }
    const given = (rawProps ?? {}) as Record<string, unknown>;
    const validated: Record<string, unknown> = {};
    if (decl.props) {
      for (const propName of Object.keys(given)) {
        if (!Object.hasOwn(decl.props, propName)) {
          throw new ToolRefusal(
            `custom block "${name}" does not declare prop "${propName}". Declared props: ${Object.keys(decl.props).join(', ') || 'none'}.`,
          );
        }
      }
      for (const [propName, propDecl] of Object.entries(decl.props)) {
        const value = Object.hasOwn(given, propName) ? given[propName] : propDecl.default;
        if (value !== undefined) {
          try {
            validated[propName] = propValue(propDecl, value, `custom block "${name}", prop "${propName}"`);
          } catch (error) {
            throw new ToolRefusal(error instanceof Error ? error.message : `Invalid value for prop "${propName}".`);
          }
        }
      }
    } else {
      for (const [propName, value] of Object.entries(given).slice(0, 16)) {
        if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          validated[propName] = typeof value === 'string' ? value.slice(0, 500) : value;
        } else if (Array.isArray(value)) {
          validated[propName] = value.slice(0, 24);
        } else if (value && typeof value === 'object') {
          validated[propName] = value;
        }
      }
    }
    const resolvedTitle = title ?? decl.title;
    return {
      result: { shown: 'custom', name, ...(resolvedTitle ? { title: resolvedTitle } : {}), props: validated },
      label: `Showed ${resolvedTitle ?? name}`,
      block: {
        kind: 'custom',
        name,
        ...(resolvedTitle ? { title: resolvedTitle } : {}),
        props: validated,
        ...(decl.component ? { componentId: decl.component.id } : {}),
      },
    };
  }

  if (kind === 'callout') {
    const body = typeof input.body === 'string' && input.body.trim() ? input.body.trim().slice(0, 1000) : '';
    if (!body) throw new ToolRefusal('A callout takes body, the text to show.');
    const rawTone = typeof input.tone === 'string' ? input.tone : 'info';
    const tone: CalloutTone = CALLOUT_TONES.has(rawTone as CalloutTone) ? (rawTone as CalloutTone) : 'info';
    return {
      result: { shown: 'callout', tone, ...(title ? { title } : {}) },
      label: `Showed ${title ?? 'note'}`,
      block: { kind: 'callout', tone, ...(title ? { title } : {}), body },
    };
  }

  if (kind === 'tabs') {
    if (depth > 0) throw new ToolRefusal('tabs cannot be nested inside tabs.');
    const rawItems = Array.isArray(input.items) ? input.items : [];
    if (rawItems.length < 2 || rawItems.length > 4) throw new ToolRefusal('tabs takes items: 2 to 4 entries of { label, block }.');
    const tabs: Array<{ id: string; label: string; block: AssistantBlock }> = [];
    const summaries: Array<Record<string, unknown>> = [];
    for (let i = 0; i < rawItems.length; i++) {
      const entry = rawItems[i] as Record<string, unknown> | null;
      const tabLabel = typeof entry?.label === 'string' && entry.label.trim() ? entry.label.trim().slice(0, 48) : '';
      const subInput =
        entry?.block && typeof entry.block === 'object' && !Array.isArray(entry.block)
          ? (entry.block as Record<string, unknown>)
          : undefined;
      if (!tabLabel || !subInput) throw new ToolRefusal('Each tabs item takes { label, block }.');
      const resolved = await show(context, session, subInput, depth + 1);
      if (resolved.block) {
        tabs.push({ id: `tab-${i + 1}`, label: tabLabel, block: resolved.block });
        summaries.push({ label: tabLabel, ...resolved.result });
      }
    }
    if (!tabs.length) {
      return {
        result: { shown: 'nothing', note: 'None of the tab blocks matched any data, so nothing was drawn.' },
        label: `Found nothing for ${title ?? 'tabs'}`,
      };
    }
    return {
      result: { shown: 'tabs', tabs: summaries },
      label: `Showed ${title ?? `${tabs.length} tabs`}`,
      block: { kind: 'tabs', ...(title ? { title } : {}), tabs },
    };
  }

  if (kind === 'metrics') {
    const rawItems = Array.isArray(input.items) ? input.items : [];
    if (rawItems.length < 1 || rawItems.length > 4)
      throw new ToolRefusal('metrics takes items: 1 to 4 entries of { title, resource, measure, query }.');
    const sections: Array<Record<string, unknown>> = [];
    const values: Array<Record<string, unknown>> = [];
    for (const rawItem of rawItems) {
      const item = (rawItem ?? {}) as Record<string, unknown>;
      const resName = String(item.resource ?? input.resource ?? '');
      const itemTable = await context.tableOf(resName);
      const itemCond = typeof item.query === 'string' && item.query.trim() ? item.query.trim() : undefined;
      if (itemCond && /^\s*(show|sort|limit)\b/i.test(itemCond))
        throw new ToolRefusal('query holds conditions only; show, sort and limit are their own keys.');
      const itemMeasure = typeof item.measure === 'string' && item.measure.trim() ? item.measure.trim() : undefined;
      const itemTitle = typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 80) : itemTable.id;
      const { rows, columns } = await context.measure(
        `${itemTable.id}${itemCond ? ` where ${itemCond}` : ''} ${itemMeasure ?? 'count'}`,
        10,
      );
      if (!rows.length || rows.every((row) => Object.values(row).every((value) => value === null || value === undefined))) continue;
      sections.push({
        kind: 'metric',
        title: itemTitle,
        table: itemTable.id,
        ...(itemCond ? { query: itemCond } : {}),
        ...(itemMeasure ? { measure: itemMeasure } : {}),
      });
      const formats = context.formatsOf(itemTable.id, columns.length ? columns : Object.keys(rows[0] ?? {}));
      values.push({ title: itemTitle, value: rows[0], ...(formats ? { formats } : {}) });
    }
    if (!sections.length) {
      return {
        result: { shown: 'nothing', note: 'Nothing to measure, so no metrics strip was drawn.' },
        label: `Found nothing to measure for ${title ?? 'metrics'}`,
      };
    }
    return {
      result: { shown: 'metrics', metrics: values },
      label: `Showed ${title ?? `${sections.length} metrics`}`,
      block: { kind: 'metrics', ...(title ? { title } : {}), sections },
    };
  }

  const resource = String(input.resource ?? '');
  const table = await context.tableOf(resource);
  if (kind === 'record') {
    const found = await context.record(table, input.id, undefined, true);
    if (!found) throw new ToolRefusal(`No ${resource} with that id is visible to this person.`);
    const formats = context.formatsOf(table.id, Object.keys(found.row));
    const block: AssistantBlock = {
      kind: 'record',
      table: table.id,
      key: found.key,
      title: title ?? found.title,
      values: found.row,
      ...(found.address ? { address: found.address } : {}),
    };
    return {
      // One record is small: the model reads its values (clipped) to say anything about it.
      result: {
        shown: 'record',
        title: found.title,
        ...(found.address ? { address: found.address } : {}),
        values: Object.fromEntries(Object.entries(found.row).map(([name, value]) => [name, clipped(value)])),
        ...(formats ? { formats } : {}),
      },
      label: `Showed ${found.title}`,
      block,
    };
  }
  const condition = typeof input.query === 'string' && input.query.trim() ? input.query.trim() : undefined;
  if (condition && /^\s*(show|sort|limit)\b/i.test(condition))
    throw new ToolRefusal('query holds conditions only; show, sort and limit are their own keys.');

  if (kind === 'timeline') {
    const [pk] = primaryKey(table);
    const labelCol = await context.naming(table);
    const dateCol =
      (typeof input.date === 'string' && input.date.trim()) ||
      table.columns.find((col) => /date|time|timestamp/i.test(col.type) || /(?:_at|_on|_date)$/i.test(col.name))?.name;
    if (!dateCol) throw new ToolRefusal(`timeline needs a date column on ${table.id}; pass date.`);
    const extraCols = Array.isArray(input.show) ? (input.show as unknown[]).map(String).filter((c) => c && c !== pk && c !== dateCol) : [];
    const cols = [...new Set([pk, labelCol, dateCol, ...extraCols].filter((c): c is string => Boolean(c)))].slice(0, 6);
    const limit = Math.max(1, Math.min(20, Number.isInteger(input.limit) ? (input.limit as number) : 12));
    const sort = typeof input.sort === 'string' && SORT.test(input.sort.trim()) ? input.sort.trim() : `${dateCol} desc`;
    const qLine = `${table.id}${condition ? ` where ${condition}` : ''} show ${cols.join(', ')} sort ${sort} limit ${limit}`;
    const { rows, total } = await context.run(qLine, limit, 'exact');
    if (!rows.length) {
      return {
        result: { shown: 'nothing', total: 0, note: 'No rows match, so no timeline was drawn.' },
        label: `Found no ${table.id} for ${title ?? 'timeline'}`,
      };
    }
    const items = await Promise.all(
      rows.map(async (row) => {
        const rawLabel =
          labelCol && row[labelCol] != null && row[labelCol] !== '' ? String(row[labelCol]) : `${table.id} ${String(row[pk] ?? '')}`;
        const when = row[dateCol] != null ? String(row[dateCol]) : '';
        const detailCol = extraCols[0];
        const badgeCol = extraCols[1];
        const detail = detailCol && row[detailCol] != null && row[detailCol] !== '' ? String(clipped(row[detailCol])) : undefined;
        const badge = badgeCol && row[badgeCol] != null && row[badgeCol] !== '' ? String(row[badgeCol]) : undefined;
        const address = pk && row[pk] !== undefined ? await context.addressOf(table.id, { [pk]: row[pk] }) : undefined;
        if (pk && row[pk] !== undefined) context.read(table.id, { [pk]: row[pk] }, rawLabel);
        return {
          label: plain(rawLabel, 120),
          when: plain(when, 64),
          ...(detail ? { detail: plain(detail, 160) } : {}),
          ...(badge ? { badge: plain(badge, 40) } : {}),
          ...(address ? { address } : {}),
        };
      }),
    );
    return {
      result: { shown: 'timeline', total: total ?? rows.length, drawn: items.length, first: items.slice(0, 5) },
      label: `Showed ${title ?? `${table.id} timeline`}: ${items.length}`,
      block: { kind: 'timeline', ...(title ? { title } : {}), table: table.id, items },
    };
  }

  if (kind === 'gallery') {
    const [pk] = primaryKey(table);
    const labelCol = await context.naming(table);
    const imageCol = typeof input.image === 'string' && input.image.trim() ? input.image.trim() : undefined;
    if (!imageCol) throw new ToolRefusal('A gallery takes image: the column holding the image or photo URL.');
    if (!table.columns.some((c) => c.name === imageCol)) {
      throw new ToolRefusal(`"${imageCol}" is not a visible column on ${table.id}.`);
    }
    const extraCols = Array.isArray(input.show)
      ? (input.show as unknown[])
          .map(String)
          .filter((c) => c !== pk && c !== imageCol && c !== labelCol)
          .slice(0, 2)
      : [];
    const cols = [...new Set([pk, labelCol, imageCol, ...extraCols].filter(Boolean) as string[])];
    const limit = Math.max(1, Math.min(12, Number.isInteger(input.limit) ? (input.limit as number) : 8));
    const q = `${table.id}${condition ? ` where ${condition}` : ''} show ${cols.join(', ')} limit ${limit}`;
    const { rows, total } = await context.run(q, limit, 'exact');
    const safeImageUrl = (raw: unknown): string | undefined => {
      if (typeof raw !== 'string') return undefined;
      const trimmed = raw.trim();
      if (!trimmed || trimmed.length > 2048) return undefined;
      if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
      if (/^https?:\/\//i.test(trimmed)) return trimmed;
      if (/^data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml);base64,/i.test(trimmed)) return trimmed;
      return undefined;
    };
    const items = (
      await Promise.all(
        rows.map(async (row) => {
          const image = safeImageUrl(row[imageCol]);
          if (!image) return null;
          const rawLabel =
            labelCol && row[labelCol] != null && row[labelCol] !== '' ? String(row[labelCol]) : `${table.id} ${String(row[pk] ?? '')}`;
          const detailCol = extraCols[0];
          const badgeCol = extraCols[1];
          const detail = detailCol && row[detailCol] != null && row[detailCol] !== '' ? String(clipped(row[detailCol])) : undefined;
          const badge = badgeCol && row[badgeCol] != null && row[badgeCol] !== '' ? String(row[badgeCol]) : undefined;
          const address = pk && row[pk] !== undefined ? await context.addressOf(table.id, { [pk]: row[pk] }) : undefined;
          if (pk && row[pk] !== undefined) context.read(table.id, { [pk]: row[pk] }, rawLabel);
          return {
            label: plain(rawLabel, 120),
            image,
            ...(detail ? { detail: plain(detail, 140) } : {}),
            ...(badge ? { badge: plain(badge, 40) } : {}),
            ...(address ? { address } : {}),
          };
        }),
      )
    ).filter((item): item is NonNullable<typeof item> => item !== null);
    if (!items.length) {
      return {
        result: { shown: 'nothing', total: 0, note: 'No rows with valid images match, so no gallery was drawn.' },
        label: `Found no ${table.id} images for ${title ?? 'gallery'}`,
      };
    }
    return {
      result: { shown: 'gallery', total: total ?? items.length, drawn: items.length, first: items.slice(0, 5) },
      label: `Showed ${title ?? `${table.id} gallery`}: ${items.length}`,
      block: { kind: 'gallery', ...(title ? { title } : {}), table: table.id, items },
    };
  }

  if (kind === 'calendar') {
    const [pk] = primaryKey(table);
    const labelCol = await context.naming(table);
    const dateCol = typeof input.date === 'string' && input.date.trim() ? input.date.trim() : undefined;
    if (!dateCol) throw new ToolRefusal('A calendar takes date: the date or timestamp column to schedule by.');
    if (!table.columns.some((c) => c.name === dateCol)) {
      throw new ToolRefusal(`"${dateCol}" is not a visible column on ${table.id}.`);
    }
    const extraCols = Array.isArray(input.show)
      ? (input.show as unknown[])
          .map(String)
          .filter((c) => c !== pk && c !== dateCol && c !== labelCol)
          .slice(0, 2)
      : [];
    const cols = [...new Set([pk, labelCol, dateCol, ...extraCols].filter(Boolean) as string[])];
    const limit = Math.max(1, Math.min(24, Number.isInteger(input.limit) ? (input.limit as number) : 12));
    const q = `${table.id}${condition ? ` where ${condition}` : ''} show ${cols.join(', ')} sort ${dateCol} asc limit ${limit}`;
    const { rows, total } = await context.run(q, limit, 'exact');
    const items = (
      await Promise.all(
        rows.map(async (row) => {
          const dateVal = row[dateCol] != null ? String(row[dateCol]).trim() : '';
          if (!dateVal) return null;
          const rawLabel =
            labelCol && row[labelCol] != null && row[labelCol] !== '' ? String(row[labelCol]) : `${table.id} ${String(row[pk] ?? '')}`;
          const detailCol = extraCols[0];
          const badgeCol = extraCols[1];
          const detail = detailCol && row[detailCol] != null && row[detailCol] !== '' ? String(clipped(row[detailCol])) : undefined;
          const badge = badgeCol && row[badgeCol] != null && row[badgeCol] !== '' ? String(row[badgeCol]) : undefined;
          const address = pk && row[pk] !== undefined ? await context.addressOf(table.id, { [pk]: row[pk] }) : undefined;
          if (pk && row[pk] !== undefined) context.read(table.id, { [pk]: row[pk] }, rawLabel);
          return {
            label: plain(rawLabel, 120),
            date: plain(dateVal, 64),
            ...(detail ? { detail: plain(detail, 140) } : {}),
            ...(badge ? { badge: plain(badge, 40) } : {}),
            ...(address ? { address } : {}),
          };
        }),
      )
    ).filter((item): item is NonNullable<typeof item> => item !== null);
    if (!items.length) {
      return {
        result: { shown: 'nothing', total: 0, note: 'No dated rows match, so no calendar was drawn.' },
        label: `Found no ${table.id} dates for ${title ?? 'calendar'}`,
      };
    }
    return {
      result: { shown: 'calendar', total: total ?? items.length, drawn: items.length, first: items.slice(0, 5) },
      label: `Showed ${title ?? `${table.id} calendar`}: ${items.length}`,
      block: { kind: 'calendar', ...(title ? { title } : {}), table: table.id, dateField: dateCol, items },
    };
  }

  if (kind === 'funnel') {
    const rawItems = Array.isArray(input.items) ? input.items : [];
    if (rawItems.length < 2 || rawItems.length > 8) throw new ToolRefusal('funnel takes items: 2 to 8 stage objects { label, query }.');
    const stages = rawItems.map((raw) => {
      const s = (raw ?? {}) as Record<string, unknown>;
      const stageLabel = typeof s.label === 'string' && s.label.trim() ? s.label.trim().slice(0, 60) : '';
      const stageQuery = typeof s.query === 'string' && s.query.trim() ? s.query.trim() : '';
      if (!stageLabel || !stageQuery) throw new ToolRefusal('Each funnel stage takes { label, query }.');
      return { label: stageLabel, query: stageQuery };
    });
    const counts: Array<{ label: string; count: number }> = [];
    for (const stage of stages) {
      const combined = condition ? `(${condition}) and (${stage.query})` : stage.query;
      const { rows } = await context.measure(`${table.id} where ${combined} count`, 5);
      const value = rows[0] ? Number(Object.values(rows[0])[0]) || 0 : 0;
      counts.push({ label: stage.label, count: value });
    }
    if (counts.every((c) => c.count === 0)) {
      return {
        result: { shown: 'nothing', note: 'No rows reached any funnel stage, so no funnel was drawn.' },
        label: `Found nothing for ${title ?? `${table.id} funnel`}`,
      };
    }
    const section = {
      kind: 'funnel',
      title: title ?? '',
      table: table.id,
      ...(condition ? { query: condition } : {}),
      stages,
    };
    return {
      result: { shown: 'funnel', stages: counts },
      label: `Showed ${title ?? `${table.id} funnel`}`,
      block: { kind: 'section', section } as AssistantBlock,
    };
  }

  if (kind === 'board') {
    const by = typeof input.by === 'string' && input.by.trim() ? input.by.trim() : undefined;
    if (!by) throw new ToolRefusal('A board takes by: the status or stage column to group lanes by.');
    const { rows } = await context.measure(`${table.id}${condition ? ` where ${condition}` : ''} count by ${by}`, 50);
    if (!rows.length) {
      return {
        result: { shown: 'nothing', note: 'No rows match, so no board was drawn.' },
        label: `Found no ${table.id} for ${title ?? 'board'}`,
      };
    }
    const showCols = Array.isArray(input.show) && input.show.length ? (input.show as unknown[]).map(String).slice(0, 4) : undefined;
    const lanes = Array.isArray(input.lanes) && input.lanes.length ? (input.lanes as unknown[]).map(String).slice(0, 8) : undefined;
    const section = {
      kind: 'board',
      title: title ?? '',
      table: table.id,
      by,
      ...(condition ? { query: condition } : {}),
      ...(showCols ? { show: showCols } : {}),
      ...(lanes ? { lanes } : {}),
    };
    return {
      result: { shown: 'board', lanes: rows.slice(0, 8) },
      label: `Showed ${title ?? `${table.id} board`}`,
      block: { kind: 'section', section } as AssistantBlock,
    };
  }

  if (kind === 'table') {
    /* Unasked, a table is the App's own list of these records: what names the row first, then the list view's
       columns, and only for a table no list shows its first columns. The model's own `show` is drawn as asked. */
    const [pk] = primaryKey(table);
    const label = await context.naming(table);
    const listed = Object.values(session.payload.views as Record<string, { kind?: string; table?: string; show?: string[] }>).find(
      (view) => (view.kind ?? 'list') === 'list' && view.table === table.id && view.show?.length,
    )?.show;
    const asked = Array.isArray(input.show) && input.show.length ? (input.show as unknown[]).map(String) : undefined;
    let showCols =
      asked ??
      [
        ...new Set(
          [label, ...(listed ?? table.columns.filter((column) => !column.primaryKey).map((column) => column.name))].filter(
            (name) => name && name !== pk,
          ) as string[],
        ),
      ].slice(0, 5);
    const sort = typeof input.sort === 'string' && input.sort.trim() ? input.sort.trim() : undefined;
    if (sort && !SORT.test(sort)) throw new ToolRefusal('sort is one column, then asc or desc: "created_on desc".');
    const limit = Math.max(1, Math.min(MAX_ROWS, Number.isInteger(input.limit) ? (input.limit as number) : 10));
    const sectionOf = (columns: string[]) => ({
      kind: 'rows',
      title: title ?? '',
      table: table.id,
      ...(condition ? { query: condition } : {}),
      show: columns,
      ...(sort ? { sort } : {}),
      limit,
    });
    /* Read as the panel will read it: the dashboard's own question for this section (shared/dashboardAsks.ts), the
       names of its references and its keys with it. A block is drawn only over a read that answered, so a question
       the panel's table could not ask is the model's to correct, never a table that says "No rows match." */
    const rules = { schema: await context.catalogSchema(), resources: session.payload.resources };
    const { rows, total } = await context.run(dashboardListQuery(lookupsOf(rules), sectionOf(showCols)).query, limit, 'exact');
    /* A column with nothing in any row drawn says nothing and takes a fifth of the table: it is left out, unless
       that would leave no column at all. The panel reads these same rows, so what is empty here is empty there. */
    const filled = showCols.filter((name) => rows.some((row) => row[name] !== null && row[name] !== undefined && row[name] !== ''));
    const dropped = rows.length && filled.length ? showCols.filter((name) => !filled.includes(name)) : [];
    if (dropped.length) showCols = filled;
    const section = sectionOf(showCols);
    const told = await Promise.all(
      rows.slice(0, TABLE_ROWS_TO_MODEL).map(async (row) => {
        const out: Record<string, unknown> = Object.fromEntries(
          [...new Set([...(pk ? [pk] : []), ...showCols])].filter((name) => name in row).map((name) => [name, clipped(row[name])]),
        );
        const address = pk && row[pk] !== undefined ? await context.addressOf(table.id, { [pk]: row[pk] }) : undefined;
        if (address) out.address = address;
        return out;
      }),
    );
    const matched = total ?? rows.length;
    const formats = context.formatsOf(table.id, showCols);
    /* An empty table is not an answer: "No rows match." under a title said less than one sentence does, and sent
       the model looking again. Nothing is drawn; the model says so. */
    if (!rows.length)
      return {
        result: {
          shown: 'nothing',
          total: 0,
          note: 'No rows match, so no table was drawn. Say so in a sentence; if that is unexpected, check the condition with describe.',
        },
        label: `Found no ${table.id} for ${title ?? 'that'}`,
      };
    return {
      result: {
        shown: 'table',
        total: matched,
        drawn: rows.length,
        columns: showCols,
        ...(formats ? { formats } : {}),
        ...(dropped.length ? { empty: `${dropped.join(', ')}: empty in every row, so not drawn` } : {}),
        first: told,
      },
      label: `Showed ${title ?? table.id}: ${matched} ${matched === 1 ? 'row' : 'rows'}`,
      block: { kind: 'section', section } as AssistantBlock,
    };
  }
  const measure = typeof input.measure === 'string' && input.measure.trim() ? input.measure.trim() : undefined;
  const by = typeof input.by === 'string' && input.by.trim() ? input.by.trim() : undefined;
  if (kind !== 'metric' && !by) throw new ToolRefusal(`A ${kind} takes by: the column it is drawn by.`);
  const shape = kind === 'chart' && typeof input.shape === 'string' && CHART_SHAPES.has(input.shape) ? input.shape : undefined;
  const { rows, columns } = await context.measure(
    `${table.id}${condition ? ` where ${condition}` : ''} ${measure ?? 'count'}${by ? ` by ${by}` : ''}`,
    50,
  );
  /* A figure, a chart or a breakdown over no rows is "Nothing to count yet" above the answer, as an empty table was
     "No rows match.": nothing is drawn, and the model says so. A count of none still answers with its one row, 0. */
  if (!rows.length || (!by && rows.every((row) => Object.values(row).every((value) => value === null || value === undefined))))
    return {
      result: {
        shown: 'nothing',
        note: `Nothing to measure, so no ${kind} was drawn. Say so in a sentence; if that is unexpected, check the condition with describe.`,
      },
      label: `Found nothing to measure for ${title ?? table.id}`,
    };
  const section = {
    kind,
    title: title ?? '',
    table: table.id,
    ...(condition ? { query: condition } : {}),
    ...(measure ? { measure } : {}),
    ...(by ? { by } : {}),
    /* Asked for, the shape is kept; unasked, groups of a kind are bars and a calendar bucket ("month close_date") a line. */
    ...(kind === 'chart' ? { shape: shape ?? (by && /^(day|week|month|quarter|year)\s/.test(by) ? 'line' : 'bar') } : {}),
  };
  /* The figures are what the measured column is in: a sum of money kept in cents is cents, said as such. */
  const formats = context.formatsOf(table.id, columns.length ? columns : Object.keys(rows[0] ?? {}));
  return {
    result: { shown: kind, values: rows.slice(0, 12), ...(formats ? { formats } : {}) },
    label: `Showed ${title ?? `${kind} of ${table.id}`}`,
    block: { kind: 'section', section } as AssistantBlock,
  };
}

/**
 * Best-effort parser for an in-flight JSON object string streamed from a model's tool input deltas.
 * Closes unclosed strings/brackets/braces and strips trailing dangling keys/commas/colons so progressive
 * custom blocks and callouts can hydrate smoothly before the final tool_use payload lands.
 */
function parsePartialJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const whole = JSON.parse(trimmed) as unknown;
    return whole && typeof whole === 'object' && !Array.isArray(whole) ? (whole as Record<string, unknown>) : undefined;
  } catch {
    /* Fall through to incremental repair. */
  }
  let inString = false;
  let escape = false;
  const stack: string[] = [];
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      stack.push('}');
    } else if (ch === '[') {
      stack.push(']');
    } else if (ch === '}' || ch === ']') {
      stack.pop();
    }
  }
  let candidate = trimmed;
  if (inString) {
    if (escape) candidate = candidate.slice(0, -1);
    candidate += '"';
  }
  // Strip trailing incomplete separator or key-without-value.
  candidate = candidate.replace(/,\s*$/, '');
  candidate = candidate.replace(/,\s*"[^"]*"\s*:\s*$/, '');
  candidate = candidate.replace(/\{\s*"[^"]*"\s*:\s*$/, '{');
  candidate = candidate.replace(/,\s*"[^"]*"\s*$/, '');
  candidate = candidate.replace(/\{\s*"[^"]*"\s*$/, '{');
  // Recalculate open containers after cleanup.
  const closers: string[] = [];
  inString = false;
  escape = false;
  for (let i = 0; i < candidate.length; i++) {
    const ch = candidate[i]!;
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') closers.push('}');
    else if (ch === '[') closers.push(']');
    else if (ch === '}' || ch === ']') closers.pop();
  }
  try {
    const parsed = JSON.parse(candidate + closers.reverse().join('')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract a previewable progressive `AssistantBlock` from a partially streamed `show` tool input JSON string.
 * Only surfaces declared `custom` blocks (filtered to known props) and `callout` blocks; returns undefined
 * until enough structure has arrived to draw meaningfully.
 */
export function partialBlockFromJson(assistant: AppAssistant, inputJson: string): AssistantBlock | undefined {
  const parsed = parsePartialJsonObject(inputJson);
  if (!parsed) return undefined;
  const kind = parsed.kind;
  const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim().slice(0, 120) : undefined;
  if (kind === 'custom') {
    const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
    const decl = name ? assistant.customBlocks?.[name] : undefined;
    if (!decl) return undefined;
    const rawProps =
      parsed.props && typeof parsed.props === 'object' && !Array.isArray(parsed.props) ? (parsed.props as Record<string, unknown>) : {};
    const props: Record<string, unknown> = {};
    if (decl.props) {
      for (const [propName, propDecl] of Object.entries(decl.props)) {
        if (Object.hasOwn(rawProps, propName)) {
          const val = rawProps[propName];
          if (
            (propDecl.type === 'text' && typeof val === 'string') ||
            (propDecl.type === 'number' && typeof val === 'number' && Number.isFinite(val)) ||
            (propDecl.type === 'boolean' && typeof val === 'boolean') ||
            (propDecl.type === 'choice' && typeof val === 'string')
          ) {
            props[propName] = val;
          }
        } else if (propDecl.default !== undefined) {
          props[propName] = propDecl.default;
        }
      }
    } else {
      for (const [k, v] of Object.entries(rawProps).slice(0, 16)) props[k] = v;
    }
    const resolvedTitle = title ?? decl.title;
    return {
      kind: 'custom',
      name,
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      props,
      ...(decl.component ? { componentId: decl.component.id } : {}),
    };
  }
  if (kind === 'callout' && (assistant.blocks as string[]).includes('callout')) {
    const body = typeof parsed.body === 'string' && parsed.body.trim() ? parsed.body.trim().slice(0, 1000) : '';
    if (!body) return undefined;
    const rawTone = typeof parsed.tone === 'string' ? parsed.tone : 'info';
    const tone: CalloutTone = CALLOUT_TONES.has(rawTone as CalloutTone) ? (rawTone as CalloutTone) : 'info';
    return { kind: 'callout', tone, ...(title ? { title } : {}), body };
  }
  return undefined;
}
