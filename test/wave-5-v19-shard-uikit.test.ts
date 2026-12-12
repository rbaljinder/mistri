/**
 * Wave 5 (v1.9.0) verification suite:
 *   1. PostgreSQL sharding operator CLI (`mistri shard`: provision, status, rebalance-plan)
 *      with deterministic non-destructive planning, exit code 2 argument validation, and
 *      live PostgreSQL coverage gated by `liveSkip`.
 *   2. Complete external `uiKit` reference adapter constructed with `defineUiKit` covering
 *      every slot in `UiKitSlots` (all 46 slots in `SLOT_NAMES`) and verified end-to-end
 *      against `@mistriwork/ui/conformance`.
 */
import assert from 'node:assert/strict';
import { after, describe, it, test } from 'node:test';
import { createElement, useId, type ReactNode } from 'react';
import { Window } from 'happy-dom';
import { SHARD_USAGE, runShardCommand, type ShardCommandDeps } from '../packages/mistri/src/server/cli/shardCommand.js';
import { MemoryShardDirectory, type ShardDirectoryBinding } from '../packages/mistri/src/adapters/sharding/shardDirectory.js';
import { openPostgresShardDirectory } from '../packages/mistri/src/adapters/sharding/postgresShardDirectory.js';
import { LIVE_PG, ownedPostgresDatabase } from './support/jobStoreEngines.js';
import { liveSkip } from './live.js';

/* ---- Happy DOM global setup for running `@mistriwork/ui/conformance` under `node:test` ---- */
const domWindow = new Window({ url: 'http://localhost/', width: 1000, height: 800 });
const DOM_GLOBAL_RE =
  /^(?:HTML\w+|SVG\w+|DOM\w+|Node\w*|Element|Document\w*|ShadowRoot|CharacterData|Text|Comment|Range|Selection|TreeWalker|Event|UIEvent|MouseEvent|KeyboardEvent|PointerEvent|FocusEvent|InputEvent|CustomEvent|CompositionEvent|WheelEvent|AnimationEvent|TransitionEvent|ClipboardEvent|DragEvent|TouchEvent|ErrorEvent|SubmitEvent|HashChangeEvent|PopStateEvent|StorageEvent|MutationObserver|ResizeObserver|IntersectionObserver|CSS\w*|StyleSheet\w*|MediaQueryList\w*|File|FileList|DataTransfer|FormData)$/;
const EXPLICIT_DOM_KEYS = [
  'window',
  'self',
  'document',
  'navigator',
  'location',
  'history',
  'getComputedStyle',
  'matchMedia',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'innerWidth',
  'innerHeight',
  'devicePixelRatio',
];

const winRecord = domWindow as unknown as Record<string, unknown>;
const allWinKeys = new Set<string>(EXPLICIT_DOM_KEYS);
for (let proto: object | null = domWindow; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (DOM_GLOBAL_RE.test(key)) allWinKeys.add(key);
  }
}

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
for (const key of allWinKeys) {
  const value = winRecord[key];
  if (value === undefined) continue;
  savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, {
    value: typeof value === 'function' && EXPLICIT_DOM_KEYS.includes(key) ? value.bind(domWindow) : value,
    configurable: true,
    writable: true,
  });
}

after(async () => {
  await domWindow.happyDOM.close();
  for (const [key, desc] of savedGlobals) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete (globalThis as unknown as Record<string, unknown>)[key];
  }
});

const { defineUiKit, dress, SLOT_NAMES, uiKitProblems } = await import('@mistriwork/ui');
const { uiKitConformance } = await import('@mistriwork/ui/conformance.js');
type UiKitSlots = import('@mistriwork/ui').UiKitSlots;
type SlotName = import('@mistriwork/ui').SlotName;

/* ============================================================================
 * 1. PostgreSQL sharding operator CLI (`mistri shard`)
 * ============================================================================ */

describe('Wave 5.3 — mistri shard operator CLI', () => {
  it('prints SHARD_USAGE on --help/-h (exit 0) and rejects invalid arguments with exit code 2', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const deps: ShardCommandDeps = { writeError: (line) => err.push(line) };

    assert.equal(await runShardCommand(['--help'], (l) => out.push(l), deps), 0);
    assert.ok(out.join('\n').includes(SHARD_USAGE));

    out.length = 0;
    assert.equal(await runShardCommand(['status', '-h'], (l) => out.push(l), deps), 0);
    assert.ok(out.join('\n').includes('rebalance-plan'));

    // Missing subcommand -> exit 2
    assert.equal(await runShardCommand([], () => {}, deps), 2);
    // Unknown subcommand -> exit 2
    assert.equal(await runShardCommand(['destroy', '--url', 'postgres://localhost/db'], () => {}, deps), 2);
    // Missing --url -> exit 2
    assert.equal(await runShardCommand(['status'], () => {}, deps), 2);
    // Non-postgres --url -> exit 2
    assert.equal(await runShardCommand(['status', '--url', 'sqlite:///tmp/test.db'], () => {}, deps), 2);
    // Missing flag value -> exit 2
    assert.equal(await runShardCommand(['status', '--url'], () => {}, deps), 2);
    // Duplicate --url -> exit 2
    assert.equal(
      await runShardCommand(['status', '--url', 'postgres://localhost/a', '--url', 'postgres://localhost/b'], () => {}, deps),
      2,
    );
    // Unknown flag -> exit 2
    assert.equal(await runShardCommand(['status', '--url', 'postgres://localhost/a', '--bogus'], () => {}, deps), 2);
    // Invalid --strategy -> exit 2
    assert.equal(await runShardCommand(['provision', '--url', 'postgres://localhost/a', '--strategy', 'random'], () => {}, deps), 2);
    // Invalid --buckets -> exit 2
    assert.equal(await runShardCommand(['provision', '--url', 'postgres://localhost/a', '--buckets', '99999'], () => {}, deps), 2);
    // Invalid --target-shard syntax -> exit 2
    assert.equal(
      await runShardCommand(['rebalance-plan', '--url', 'postgres://localhost/a', '--target-shard', 'bad shard!'], () => {}, deps),
      2,
    );
    assert.ok(err.length > 0);
  });

  it('provision calls provisionDirectory with parsed binding and formats text + JSON output', async () => {
    const calls: Array<{ url: string; binding: ShardDirectoryBinding }> = [];
    let provisionedOnce = false;
    const deps: ShardCommandDeps = {
      provisionDirectory: async (url, binding) => {
        calls.push({ url, binding });
        const wasNew = !provisionedOnce;
        provisionedOnce = true;
        return { version: 1, provisioned: wasNew };
      },
    };

    const jsonLines: string[] = [];
    const code1 = await runShardCommand(
      [
        'provision',
        '--url',
        'postgres://user:pass@localhost:5432/control',
        '--app-id',
        'crm',
        '--source-id',
        'main',
        '--store-id',
        'crm-shards',
        '--strategy',
        'hash',
        '--buckets',
        '1024',
        '--json',
      ],
      (line) => jsonLines.push(line),
      deps,
    );
    assert.equal(code1, 0);
    const parsed = JSON.parse(jsonLines.join('\n')) as {
      command: string;
      version: number;
      provisioned: boolean;
      binding: ShardDirectoryBinding;
    };
    assert.equal(parsed.command, 'provision');
    assert.equal(parsed.version, 1);
    assert.equal(parsed.provisioned, true);
    assert.deepEqual(parsed.binding, {
      appId: 'crm',
      sourceId: 'main',
      storeId: 'crm-shards',
      strategy: 'hash',
      buckets: 1024,
    });
    assert.equal(calls.length, 1);

    const textLines: string[] = [];
    const code2 = await runShardCommand(
      ['provision', '--url', 'postgres://user:pass@localhost:5432/control'],
      (line) => textLines.push(line),
      deps,
    );
    assert.equal(code2, 0);
    assert.match(textLines.join('\n'), /already provisioned \(version 1/);
  });

  it('status lists registered shards, vbucket counts, tenant assignments, and statuses', async () => {
    const dir = new MemoryShardDirectory({ strategy: 'directory', buckets: 128 });
    await dir.registerShard({ shardId: 's0', label: 'US East', status: 'active', buckets: [[0, 63]], weight: 1 });
    await dir.registerShard({ shardId: 's1', label: 'EU West', status: 'draining', buckets: [[64, 127]], weight: 1 });
    await dir.placeTenant({ tenantId: 't-acme', shardId: 's0', displayName: 'Acme' });
    await dir.placeTenant({ tenantId: 't-beta', shardId: 's0', status: 'closed' });
    await dir.placeTenant({ tenantId: 't-gamma', shardId: 's1', displayName: 'Gamma' });

    const deps: ShardCommandDeps = { openDirectory: async () => dir };
    const jsonLines: string[] = [];
    const code = await runShardCommand(['status', '--url', 'postgres://localhost/control', '--json'], (l) => jsonLines.push(l), deps);
    assert.equal(code, 0);

    const report = JSON.parse(jsonLines.join('\n')) as {
      command: string;
      strategy: string;
      totalBuckets: number;
      shardCount: number;
      activeShards: number;
      totalTenants: number;
      activeTenants: number;
      shards: Array<{
        shardId: string;
        status: string;
        vbuckets: number;
        tenantCount: number;
        activeTenantCount: number;
        tenants: Array<{ tenantId: string; status: string }>;
      }>;
    };
    assert.equal(report.command, 'status');
    assert.equal(report.strategy, 'directory');
    assert.equal(report.totalBuckets, 128);
    assert.equal(report.shardCount, 2);
    assert.equal(report.activeShards, 1);
    assert.equal(report.totalTenants, 3);
    assert.equal(report.activeTenants, 2);
    assert.equal(report.shards[0]!.shardId, 's0');
    assert.equal(report.shards[0]!.vbuckets, 64);
    assert.equal(report.shards[0]!.tenantCount, 2);
    assert.equal(report.shards[0]!.activeTenantCount, 1);
    assert.equal(report.shards[1]!.shardId, 's1');
    assert.equal(report.shards[1]!.status, 'draining');
    assert.equal(report.shards[1]!.vbuckets, 64);
    assert.deepEqual(
      report.shards[1]!.tenants.map((t) => t.tenantId),
      ['t-gamma'],
    );

    const textLines: string[] = [];
    assert.equal(await runShardCommand(['status', '--url', 'postgres://localhost/control'], (l) => textLines.push(l), deps), 0);
    const text = textLines.join('\n');
    assert.match(text, /s0 \(active/);
    assert.match(text, /s1 \(draining/);
    assert.match(text, /t-gamma:active/);
  });

  it('rebalance-plan computes deterministic non-destructive moves and supports --target-shard', async () => {
    const dir = new MemoryShardDirectory({ strategy: 'directory', buckets: 120 });
    await dir.registerShard({ shardId: 's0', label: 'Shard 0', status: 'active', buckets: [[0, 89]], weight: 1 });
    await dir.registerShard({ shardId: 's1', label: 'Shard 1', status: 'active', buckets: [[90, 109]], weight: 1 });
    await dir.registerShard({ shardId: 's2', label: 'Shard 2', status: 'active', buckets: [[110, 119]], weight: 1 });
    await dir.registerShard({ shardId: 's3', label: 'Draining', status: 'draining', buckets: [], weight: 1 });
    for (const id of ['t1', 't2', 't3', 't4', 't5']) await dir.placeTenant({ tenantId: id, shardId: 's0' });
    await dir.placeTenant({ tenantId: 't6', shardId: 's3' });

    const deps: ShardCommandDeps = { openDirectory: async () => dir, writeError: () => {} };

    // Run twice to assert strict determinism
    const run1: string[] = [];
    const run2: string[] = [];
    assert.equal(
      await runShardCommand(['rebalance-plan', '--url', 'postgres://localhost/control', '--json'], (l) => run1.push(l), deps),
      0,
    );
    assert.equal(
      await runShardCommand(['rebalance-plan', '--url', 'postgres://localhost/control', '--json'], (l) => run2.push(l), deps),
      0,
    );
    assert.equal(run1.join('\n'), run2.join('\n'), 'rebalance-plan must be strictly deterministic');

    const plan = JSON.parse(run1.join('\n')) as {
      command: string;
      dryRun: boolean;
      balanced: boolean;
      tenantSkew: { min: number; max: number; spread: number };
      vbucketSkew: { min: number; max: number; spread: number };
      tenantMoves: Array<{ tenantId: string; fromShardId: string; toShardId: string; reason: string }>;
      vbucketMoves: Array<{ range: [number, number]; count: number; fromShardId: string; toShardId: string; reason: string }>;
    };
    assert.equal(plan.command, 'rebalance-plan');
    assert.equal(plan.dryRun, true);
    assert.equal(plan.balanced, false);
    assert.equal(plan.tenantSkew.min, 0);
    assert.equal(plan.tenantSkew.max, 5);
    assert.equal(plan.tenantSkew.spread, 5);
    assert.equal(plan.vbucketSkew.min, 10);
    assert.equal(plan.vbucketSkew.max, 90);
    assert.equal(plan.vbucketSkew.spread, 80);

    // Draining shard s3's tenant t6 is scheduled first with reason 'drain'
    assert.equal(plan.tenantMoves[0]!.tenantId, 't6');
    assert.equal(plan.tenantMoves[0]!.fromShardId, 's3');
    assert.equal(plan.tenantMoves[0]!.reason, 'drain');
    // 6 active tenants across 3 equal-weight active shards -> target 2 each (s0: 5->2, s1: 0->2, s2: 0->2, s3: 1->0) => 4 moves
    assert.equal(plan.tenantMoves.length, 4);
    // 120 vbuckets across 3 equal-weight active shards -> target 40 each (s0: 90->40, s1: 20->40, s2: 10->40) => 50 vbuckets moved
    const totalMovedVbuckets = plan.vbucketMoves.reduce((sum, m) => sum + m.count, 0);
    assert.equal(totalMovedVbuckets, 50);

    // Non-destructive check: directory state was NOT mutated
    assert.equal(await dir.shardForTenant('t6'), 's3');
    assert.equal(await dir.shardForTenant('t1'), 's0');

    // --target-shard focuses moves onto s2 only
    const targeted: string[] = [];
    assert.equal(
      await runShardCommand(
        ['rebalance-plan', '--url', 'postgres://localhost/control', '--target-shard', 's2', '--json'],
        (l) => targeted.push(l),
        deps,
      ),
      0,
    );
    const targetedPlan = JSON.parse(targeted.join('\n')) as {
      targetShard: string | null;
      tenantMoves: Array<{ toShardId: string }>;
      vbucketMoves: Array<{ toShardId: string; count: number }>;
    };
    assert.equal(targetedPlan.targetShard, 's2');
    assert.ok(targetedPlan.tenantMoves.length > 0);
    assert.ok(targetedPlan.tenantMoves.every((m) => m.toShardId === 's2'));
    assert.ok(targetedPlan.vbucketMoves.every((m) => m.toShardId === 's2'));
    assert.equal(
      targetedPlan.vbucketMoves.reduce((sum, m) => sum + m.count, 0),
      30,
    );

    // Unknown or non-active --target-shard -> exit 2
    assert.equal(
      await runShardCommand(['rebalance-plan', '--url', 'postgres://localhost/control', '--target-shard', 'missing'], () => {}, deps),
      2,
    );
    assert.equal(
      await runShardCommand(['rebalance-plan', '--url', 'postgres://localhost/control', '--target-shard', 's3'], () => {}, deps),
      2,
    );
  });

  it('live PostgreSQL provision, status, and rebalance-plan end-to-end', { skip: liveSkip('postgres', LIVE_PG) }, async () => {
    const url = await ownedPostgresDatabase();
    const provOut: string[] = [];
    assert.equal(
      await runShardCommand(['provision', '--url', url, '--app-id', 'wave5', '--source-id', 'ctrl', '--buckets', '64', '--json'], (l) =>
        provOut.push(l),
      ),
      0,
    );
    const prov = JSON.parse(provOut.join('\n')) as { provisioned: boolean; version: number };
    assert.equal(prov.provisioned, true);
    assert.equal(prov.version, 1);

    const dir = await openPostgresShardDirectory(url, { listen: false });
    try {
      await dir.registerShard({ shardId: 'pg0', label: 'PG 0', status: 'active', buckets: [[0, 47]], weight: 1 });
      await dir.registerShard({ shardId: 'pg1', label: 'PG 1', status: 'active', buckets: [[48, 63]], weight: 1 });
      await dir.placeTenant({ tenantId: 'live-t1', shardId: 'pg0' });
      await dir.placeTenant({ tenantId: 'live-t2', shardId: 'pg0' });
    } finally {
      await dir.close();
    }

    const statusOut: string[] = [];
    assert.equal(await runShardCommand(['status', '--url', url, '--json'], (l) => statusOut.push(l)), 0);
    const status = JSON.parse(statusOut.join('\n')) as { shardCount: number; activeTenants: number };
    assert.equal(status.shardCount, 2);
    assert.equal(status.activeTenants, 2);

    const planOut: string[] = [];
    assert.equal(await runShardCommand(['rebalance-plan', '--url', url, '--json'], (l) => planOut.push(l)), 0);
    const plan = JSON.parse(planOut.join('\n')) as {
      dryRun: boolean;
      tenantMoves: Array<{ fromShardId: string; toShardId: string }>;
      vbucketMoves: Array<{ count: number; fromShardId: string; toShardId: string }>;
    };
    assert.equal(plan.dryRun, true);
    assert.equal(plan.tenantMoves.length, 1);
    assert.equal(plan.tenantMoves[0]!.fromShardId, 'pg0');
    assert.equal(plan.tenantMoves[0]!.toShardId, 'pg1');
    assert.equal(
      plan.vbucketMoves.reduce((s, m) => s + m.count, 0),
      16,
    );
  });
});

/* ============================================================================
 * 2. Complete external `uiKit` reference adapter covering all 46 `UiKitSlots`
 * ============================================================================ */

const invokedSlots = new Set<SlotName>();
const track = <S extends SlotName>(slot: S) => {
  invokedSlots.add(slot);
};
const cx = (...parts: Array<string | false | undefined>) => parts.filter(Boolean).join(' ');

function buildReferenceExternalUiKit() {
  /* Custom standalone implementations for core controls & layout slots (zero default delegation). */
  const Button: UiKitSlots['Button'] = ({
    variant = 'secondary',
    size,
    loading = false,
    loadingLabel,
    leadingIcon,
    trailingIcon,
    shortcut,
    block = false,
    iconOnly: _iconOnly,
    type = 'button',
    ariaLabel,
    className,
    disabled,
    onClick,
    children,
    ref,
    ...rest
  }) => {
    track('Button');
    return createElement(
      'button',
      {
        ...rest,
        ref,
        type,
        'aria-label': ariaLabel,
        'data-external-kit': 'Button',
        'data-variant': variant,
        className: cx('ext-kit-button', `ext-kit-${variant}`, size === 'sm' && 'ext-kit-sm', block && 'ext-kit-block', className),
        disabled: disabled || loading,
        'aria-busy': loading || undefined,
        onClick: onClick
          ? (e: React.MouseEvent<HTMLButtonElement>) => {
              onClick(e, { reason: 'press', source: 'pointer', event: e.nativeEvent } as never);
            }
          : undefined,
      },
      leadingIcon,
      loading && loadingLabel ? loadingLabel : children,
      trailingIcon,
      shortcut,
    );
  };

  const ButtonLink: UiKitSlots['ButtonLink'] = ({
    variant = 'secondary',
    size,
    leadingIcon,
    trailingIcon,
    shortcut,
    block = false,
    iconOnly: _iconOnly,
    disabled,
    ariaLabel,
    onClick,
    className,
    children,
    ref,
    ...rest
  }) => {
    track('ButtonLink');
    const held = Boolean(disabled) || rest['aria-disabled'] === true || rest['aria-disabled'] === 'true';
    return createElement(
      'a',
      {
        ...rest,
        ref,
        'aria-label': ariaLabel,
        'data-external-kit': 'ButtonLink',
        'aria-disabled': held ? true : rest['aria-disabled'],
        className: cx('ext-kit-link', `ext-kit-${variant}`, size === 'sm' && 'ext-kit-sm', block && 'ext-kit-block', className),
        onClick: (e: React.MouseEvent<HTMLAnchorElement>) => {
          if (held) {
            e.preventDefault();
            return;
          }
          onClick?.(e);
        },
      },
      leadingIcon,
      children,
      trailingIcon,
      shortcut,
    );
  };

  const TextField: UiKitSlots['TextField'] = ({
    id,
    label,
    hint,
    problem,
    value,
    onValueChange,
    disabled,
    required,
    placeholder,
    className,
    ref,
  }) => {
    track('TextField');
    const autoId = useId();
    const inputId = id ?? autoId;
    const hintId = hint ? `${inputId}-hint` : undefined;
    const errorId = problem ? `${inputId}-err` : undefined;
    const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
    return createElement(
      'div',
      { 'data-external-kit': 'TextField', className: cx('ext-kit-field', className) },
      label ? createElement('label', { htmlFor: inputId }, label) : null,
      createElement('input', {
        id: inputId,
        ref,
        type: 'text',
        value: value ?? '',
        placeholder,
        disabled,
        required,
        'aria-invalid': problem ? true : undefined,
        'aria-describedby': describedBy,
        className: 'ext-kit-input',
        onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
          onValueChange?.(e.target.value, { reason: 'input-change', source: 'keyboard', event: e.nativeEvent }),
      }),
      hint ? createElement('p', { id: hintId }, hint) : null,
      problem ? createElement('p', { id: errorId, role: 'alert' }, problem) : null,
    );
  };

  const TextArea: UiKitSlots['TextArea'] = ({
    id,
    label,
    hint,
    problem,
    value,
    onValueChange,
    disabled,
    required,
    placeholder,
    rows,
    className,
    ref,
  }) => {
    track('TextArea');
    const autoId = useId();
    const areaId = id ?? autoId;
    return createElement(
      'div',
      { 'data-external-kit': 'TextArea', className: cx('ext-kit-textarea', className) },
      label ? createElement('label', { htmlFor: areaId }, label) : null,
      createElement('textarea', {
        id: areaId,
        ref,
        value: value ?? '',
        placeholder,
        disabled,
        required,
        rows,
        onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) =>
          onValueChange?.(e.target.value, { reason: 'input-change', source: 'keyboard', event: e.nativeEvent }),
      }),
      hint ? createElement('p', null, hint) : null,
      problem ? createElement('p', { role: 'alert' }, problem) : null,
    );
  };

  const Checkbox: UiKitSlots['Checkbox'] = ({ id, label, checked, onCheckedChange, disabled, className, ariaLabel }) => {
    track('Checkbox');
    const autoId = useId();
    const boxId = id ?? autoId;
    return createElement(
      'label',
      { 'data-external-kit': 'Checkbox', className: cx('ext-kit-checkbox', className), htmlFor: boxId },
      createElement('input', {
        id: boxId,
        type: 'checkbox',
        checked: Boolean(checked),
        disabled,
        'aria-label': ariaLabel,
        onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
          onCheckedChange?.(e.target.checked, { reason: 'toggle', source: 'pointer', event: e.nativeEvent }),
      }),
      label ? createElement('span', null, label) : null,
    );
  };

  const Badge: UiKitSlots['Badge'] = ({ children, className, tone }) => {
    track('Badge');
    return createElement('span', { 'data-external-kit': 'Badge', 'data-tone': tone, className: cx('ext-kit-badge', className) }, children);
  };

  const ProgressBar: UiKitSlots['ProgressBar'] = ({ value, min = 0, max = 100, label, className }) => {
    track('ProgressBar');
    return createElement('div', {
      role: 'progressbar',
      'data-external-kit': 'ProgressBar',
      'aria-label': label,
      'aria-valuenow': value,
      'aria-valuemin': min,
      'aria-valuemax': max,
      className: cx('ext-kit-progress', className),
    });
  };

  const StepHeader: UiKitSlots['StepHeader'] = ({ level = 2, title, lead, className }) => {
    track('StepHeader');
    const tag = `h${Math.min(6, Math.max(1, level))}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
    return createElement(
      'header',
      { 'data-external-kit': 'StepHeader', className: cx('ext-kit-step-header', className) },
      createElement(tag, null, title),
      lead ? createElement('p', null, lead) : null,
    );
  };

  const ActionBar: UiKitSlots['ActionBar'] = ({ back, primary, className }) => {
    track('ActionBar');
    return createElement(
      'div',
      { 'data-external-kit': 'ActionBar', className: cx('ext-kit-action-bar', className) },
      back ? createElement('button', { type: 'button', onClick: back.onClick }, back.label) : null,
      primary ? createElement('button', { type: 'button', disabled: primary.disabled, onClick: primary.onClick }, primary.label) : null,
    );
  };

  const Columns: UiKitSlots['Columns'] = ({ cols, children, className }) => {
    track('Columns');
    return createElement(
      'div',
      {
        'data-external-kit': 'Columns',
        className: cx('ext-kit-columns', className),
        style: cols ? { display: 'grid', gridTemplateColumns: cols } : undefined,
      },
      children,
    );
  };

  const ReviewList: UiKitSlots['ReviewList'] = ({ label, children, className }) => {
    track('ReviewList');
    return createElement(
      'div',
      { role: 'group', 'aria-label': label, 'data-external-kit': 'ReviewList', className: cx('ext-kit-review', className) },
      children,
    );
  };

  const ValidMark: UiKitSlots['ValidMark'] = ({ icon, className }) => {
    track('ValidMark');
    return createElement(
      'span',
      { 'aria-hidden': 'true', 'data-external-kit': 'ValidMark', className: cx('ext-kit-valid', className) },
      icon,
    );
  };

  const customSlots: Partial<UiKitSlots> = {
    Button,
    ButtonLink,
    TextField,
    TextArea,
    Checkbox,
    Badge,
    ProgressBar,
    StepHeader,
    ActionBar,
    Columns,
    ReviewList,
    ValidMark,
  };

  /* Dress every remaining slot in `SLOT_NAMES` through `@mistriwork/ui`'s official `dress()` adapter seam. */
  const allSlots: Record<string, unknown> = { ...customSlots };
  for (const name of SLOT_NAMES) {
    if (Object.hasOwn(allSlots, name)) continue;
    allSlots[name] = dress(name, (Default, props) => {
      track(name);
      const Component = Default as (p: Record<string, unknown>) => ReactNode;
      return createElement(Component, props as Record<string, unknown>);
    });
  }

  return defineUiKit(allSlots as unknown as UiKitSlots);
}

const referenceExternalUiKit = buildReferenceExternalUiKit();

describe('Wave 5.4 — External uiKit reference adapter metadata & slot coverage', () => {
  it('covers every slot in UiKitSlots (51/51), freezes cleanly, and has zero uiKitProblems', () => {
    assert.equal(Object.isFrozen(referenceExternalUiKit), true);
    assert.deepEqual(uiKitProblems(referenceExternalUiKit), []);
    const declared = Object.keys(referenceExternalUiKit).sort();
    const expected = [...SLOT_NAMES].sort();
    assert.deepEqual(declared, expected);
    assert.equal(declared.length, 51);
  });
});

/* Run the entire `@mistriwork/ui/conformance` suite (all 34 checks) against our complete reference adapter. */
uiKitConformance(referenceExternalUiKit, test);

test('Wave 5.4 — External uiKit conformance exercised custom and dressed adapter slots', () => {
  assert.ok(invokedSlots.has('Button'), 'custom Button slot must be exercised');
  assert.ok(invokedSlots.has('ButtonLink'), 'custom ButtonLink slot must be exercised');
  assert.ok(invokedSlots.has('TextField'), 'custom TextField slot must be exercised');
  assert.ok(invokedSlots.has('Checkbox'), 'custom Checkbox slot must be exercised');
  assert.ok(invokedSlots.has('Modal'), 'dressed Modal slot must be exercised');
  assert.ok(invokedSlots.has('DropMenu'), 'dressed DropMenu slot must be exercised');
  assert.ok(invokedSlots.has('Typeahead'), 'dressed Typeahead slot must be exercised');
  assert.ok(invokedSlots.has('DateField'), 'dressed DateField slot must be exercised');
  assert.equal(
    invokedSlots.size,
    SLOT_NAMES.length,
    `expected all ${SLOT_NAMES.length} slots to be exercised by conformance; missing: ${SLOT_NAMES.filter((s) => !invokedSlots.has(s)).join(', ')}`,
  );
});
