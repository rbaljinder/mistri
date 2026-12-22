/**
 * Lazy-loaded Nested Boolean Filter Builder and Saved View Repair banner.
 *
 * Loaded via `onDemand()` so non-filter-builder views pay zero first-paint JS/CSS bytes.
 * Compiles arbitrarily nested `Match all / any` groups into Mistri's query grammar.
 */
import { useMemo, useState } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import {
  compileNestedFilterToQuery,
  findBrokenViewColumns,
  stripBrokenViewColumns,
  type FilterColumnOption,
  type FilterCombinator,
  type FilterGroup,
  type FilterOperator,
  type FilterRule,
} from '../../shared/nestedFilterModel.js';
import { say } from '../copy/filters/components/NestedFilterBuilder.js';
import './NestedFilterBuilder.css';

interface NestedFilterBuilderProps {
  readonly columns: readonly FilterColumnOption[];
  readonly initialGroup?: FilterGroup;
  readonly onApply: (compiledQuery: string, group: FilterGroup) => void;
  readonly onClose?: () => void;
  readonly brokenColumns?: readonly string[];
  readonly savedViewQuery?: string;
  readonly onRepairSavedView?: (repairedQuery: string) => void;
}

function operatorsFor(type: FilterColumnOption['type']): readonly { value: FilterOperator; label: string }[] {
  switch (type) {
    case 'number':
      return [
        { value: 'eq', label: '=' },
        { value: 'neq', label: '!=' },
        { value: 'gt', label: '>' },
        { value: 'gte', label: '>=' },
        { value: 'lt', label: '<' },
        { value: 'lte', label: '<=' },
        { value: 'between', label: say('opBetween') },
        { value: 'empty', label: say('opEmpty') },
        { value: 'not_empty', label: say('opNotEmpty') },
      ];
    case 'date':
      return [
        { value: 'eq', label: say('opOn') },
        { value: 'gte', label: say('opOnOrAfter') },
        { value: 'lte', label: say('opOnOrBefore') },
        { value: 'between', label: say('opBetween') },
        { value: 'relative_date', label: say('opInRange') },
        { value: 'empty', label: say('opEmpty') },
        { value: 'not_empty', label: say('opNotEmpty') },
      ];
    case 'boolean':
      return [
        { value: 'eq', label: say('opIs') },
        { value: 'empty', label: say('opEmpty') },
      ];
    default:
      return [
        { value: 'eq', label: say('opEq') },
        { value: 'neq', label: say('opNeq') },
        { value: 'contains', label: say('opContains') },
        { value: 'empty', label: say('opEmpty') },
        { value: 'not_empty', label: say('opNotEmpty') },
      ];
  }
}

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}`;
}

function makeRule(columns: readonly FilterColumnOption[]): FilterRule {
  const first = columns[0];
  return {
    kind: 'rule',
    id: nextId('rule'),
    column: first?.name ?? '',
    op: first?.type === 'date' ? 'gte' : 'eq',
    value: first?.allowed?.[0] ?? (first?.type === 'boolean' ? 'true' : ''),
  };
}

function makeGroup(columns: readonly FilterColumnOption[], combinator: FilterCombinator = 'all'): FilterGroup {
  return {
    kind: 'group',
    id: nextId('grp'),
    combinator,
    items: [makeRule(columns)],
  };
}

export function NestedFilterBuilder({
  columns,
  initialGroup,
  onApply,
  onClose,
  brokenColumns,
  savedViewQuery,
  onRepairSavedView,
}: NestedFilterBuilderProps) {
  const [root, setRoot] = useState<FilterGroup>(() => initialGroup ?? makeGroup(columns, 'all'));
  const colByName = useMemo(() => new Map(columns.map((c) => [c.name, c])), [columns]);
  const compiled = useMemo(() => compileNestedFilterToQuery(root, columns), [root, columns]);
  const detectedBroken = useMemo(() => {
    if (brokenColumns?.length) return brokenColumns;
    if (!savedViewQuery) return [];
    return findBrokenViewColumns(savedViewQuery, new Set(columns.map((c) => c.name)));
  }, [brokenColumns, savedViewQuery, columns]);

  const updateGroup = (targetId: string, updater: (group: FilterGroup) => FilterGroup) => {
    const walk = (g: FilterGroup): FilterGroup => {
      if (g.id === targetId) return updater(g);
      return { ...g, items: g.items.map((item) => (item.kind === 'group' ? walk(item) : item)) };
    };
    setRoot(walk);
  };

  const renderGroup = (group: FilterGroup, depth: number, onRemove?: () => void) => (
    <div key={group.id} className="nfb-group" data-depth={depth}>
      <div className="nfb-group-head">
        <label className="nfb-combinator-label">
          <span>{say('match')}</span>
          <select
            aria-label={say('groupCombinator')}
            className="nfb-select"
            value={group.combinator}
            onChange={(e) => updateGroup(group.id, (g) => ({ ...g, combinator: e.target.value === 'any' ? 'any' : 'all' }))}
          >
            <option value="all">{say('allRules')}</option>
            <option value="any">{say('anyRule')}</option>
          </select>
        </label>
        <div className="nfb-group-actions">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => updateGroup(group.id, (g) => ({ ...g, items: [...g.items, makeRule(columns)] }))}
          >
            {say('addRule')}
          </Button>
          {depth < 2 && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                updateGroup(group.id, (g) => ({
                  ...g,
                  items: [...g.items, makeGroup(columns, g.combinator === 'all' ? 'any' : 'all')],
                }))
              }
            >
              {say('addGroup')}
            </Button>
          )}
          {onRemove && (
            <Button size="sm" variant="ghost" ariaLabel={say('removeGroup')} onClick={onRemove}>
              ×
            </Button>
          )}
        </div>
      </div>

      <div className="nfb-items">
        {group.items.map((item, idx) =>
          item.kind === 'group'
            ? renderGroup(item, depth + 1, () => updateGroup(group.id, (g) => ({ ...g, items: g.items.filter((_, i) => i !== idx) })))
            : (() => {
                const col = colByName.get(item.column) ?? columns[0];
                const ops = operatorsFor(col?.type ?? 'text');
                const needsValue = item.op !== 'empty' && item.op !== 'not_empty';
                const updateRule = (patch: Partial<FilterRule>) =>
                  updateGroup(group.id, (g) => ({
                    ...g,
                    items: g.items.map((entry, i) => (i === idx && entry.kind === 'rule' ? { ...entry, ...patch } : entry)),
                  }));
                return (
                  <div key={item.id} className="nfb-rule">
                    <select
                      aria-label={say('filterColumn')}
                      className="nfb-select"
                      value={item.column}
                      onChange={(e) => {
                        const nextCol = colByName.get(e.target.value);
                        const nextOps = operatorsFor(nextCol?.type ?? 'text');
                        const keepOp = nextOps.some((o) => o.value === item.op) ? item.op : nextOps[0]!.value;
                        updateRule({ column: e.target.value, op: keepOp, value: nextCol?.allowed?.[0] ?? '' });
                      }}
                    >
                      {columns.map((c) => (
                        <option key={c.name} value={c.name}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={say('filterOperator')}
                      className="nfb-select"
                      value={item.op}
                      onChange={(e) => updateRule({ op: e.target.value as FilterOperator })}
                    >
                      {ops.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                    {needsValue &&
                      (item.op === 'relative_date' ? (
                        <select
                          aria-label={say('relativeDatePreset')}
                          className="nfb-select"
                          value={item.value || 'last_7_days'}
                          onChange={(e) => updateRule({ value: e.target.value })}
                        >
                          <option value="today">{say('today')}</option>
                          <option value="last_7_days">{say('last7Days')}</option>
                          <option value="last_30_days">{say('last30Days')}</option>
                          <option value="this_month">{say('thisMonth')}</option>
                        </select>
                      ) : col?.allowed?.length ? (
                        <select
                          aria-label={say('filterValue')}
                          className="nfb-select"
                          value={item.value ?? ''}
                          onChange={(e) => updateRule({ value: e.target.value })}
                        >
                          {col.allowed.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      ) : col?.type === 'boolean' ? (
                        <select
                          aria-label={say('filterValue')}
                          className="nfb-select"
                          value={item.value ?? 'true'}
                          onChange={(e) => updateRule({ value: e.target.value })}
                        >
                          <option value="true">{say('boolTrue')}</option>
                          <option value="false">{say('boolFalse')}</option>
                        </select>
                      ) : (
                        <>
                          <input
                            type={col?.type === 'date' ? 'date' : col?.type === 'number' ? 'number' : 'text'}
                            aria-label={say('filterValue')}
                            className="nfb-input"
                            value={item.value ?? ''}
                            placeholder={say('valuePlaceholder')}
                            onChange={(e) => updateRule({ value: e.target.value })}
                          />
                          {item.op === 'between' && (
                            <input
                              type={col?.type === 'date' ? 'date' : 'number'}
                              aria-label={say('filterUpperValue')}
                              className="nfb-input"
                              value={item.valueTo ?? ''}
                              placeholder={say('toPlaceholder')}
                              onChange={(e) => updateRule({ valueTo: e.target.value })}
                            />
                          )}
                        </>
                      ))}
                    {group.items.length > 1 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        ariaLabel={say('removeRule')}
                        onClick={() => updateGroup(group.id, (g) => ({ ...g, items: g.items.filter((_, i) => i !== idx) }))}
                      >
                        ×
                      </Button>
                    )}
                  </div>
                );
              })(),
        )}
      </div>
    </div>
  );

  return (
    <section className="nfb-root" aria-label={say('builderLabel')}>
      {detectedBroken.length > 0 && (
        <div className="nfb-repair" role="alert">
          <span>
            {say('missingColumnsNote', { count: detectedBroken.length })} <strong>{detectedBroken.join(', ')}</strong>.
          </span>
          {onRepairSavedView && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => onRepairSavedView(stripBrokenViewColumns(savedViewQuery ?? '', new Set(detectedBroken)))}
            >
              {say('repairAndSave')}
            </Button>
          )}
        </div>
      )}
      {renderGroup(root, 0)}
      <div className="nfb-footer">
        <code className="nfb-preview">{compiled || say('emptyPreview')}</code>
        <div className="nfb-footer-actions">
          {onClose && (
            <Button size="sm" variant="ghost" onClick={onClose}>
              {say('cancel')}
            </Button>
          )}
          <Button size="sm" variant="primary" disabled={!compiled} onClick={() => onApply(compiled, root)}>
            {say('applyRules')}
          </Button>
        </div>
      </div>
    </section>
  );
}
