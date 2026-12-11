/**
 * Wave 3 — Collaborative Conflict Resolution & Soft-Lock Guard (v1.11.0).
 *
 * Verifies:
 *   1. Pure 3-way merge model (`computeRecordFieldDiffs`, `buildMergedRecordPayload`,
 *      `conflictValuesEqual`, `formatConflictValue`): classifies `auto_theirs`,
 *      `auto_yours`, and `conflict`, ignores converged edits and version tokens,
 *      and produces accurate merged retry payloads with latest `expected` guards.
 *   2. Real SQLite App HTTP optimistic concurrency: stale `/api/update` returns
 *      HTTP 409 `record_conflict`, fetching latest row + running 3-way merge
 *      builds a resolved retry against the latest `version` token that succeeds
 *      with HTTP 200 and preserves both merged values and version advancement.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildMergedRecordPayload,
  computeRecordFieldDiffs,
  conflictValuesEqual,
  formatConflictValue,
} from '../packages/mistri/src/client/recordConflictModel.js';
import { policyServer } from './support/policyServer.js';

/* ---------- 1. Pure 3-way merge model unit tests ---------- */

test('computeRecordFieldDiffs classifies auto_theirs, auto_yours, conflict, converged, and ignored fields', () => {
  const base = {
    id: 1,
    title: 'Original title',
    notes: 'Original notes',
    priority: 'low',
    assignee: 'Sam',
    tags: { a: 1, b: 2 },
    version: 1,
  };
  const yours = {
    ...base,
    title: 'Bob title', // conflict
    notes: 'Bob notes', // auto_yours
    assignee: 'Dana', // converged with theirs
    tags: { b: 2, a: 1 }, // equal object key order
  };
  const theirs = {
    ...base,
    title: 'Alice title', // conflict
    priority: 'urgent', // auto_theirs
    assignee: 'Dana', // converged with yours
    version: 2,
  };

  const result = computeRecordFieldDiffs(
    base,
    yours,
    theirs,
    { title: 'Title', notes: 'Notes', priority: 'Priority' },
    { ignoreFields: ['version'] },
  );

  assert.equal(result.hasConflicts, true);
  assert.equal(result.hasServerChanges, true);
  assert.deepEqual(
    result.conflicts.map((d) => ({ field: d.field, label: d.label, kind: d.kind, base: d.base, yours: d.yours, theirs: d.theirs })),
    [{ field: 'title', label: 'Title', kind: 'conflict', base: 'Original title', yours: 'Bob title', theirs: 'Alice title' }],
  );
  assert.deepEqual(
    result.autoYours.map((d) => ({ field: d.field, kind: d.kind, yours: d.yours })),
    [{ field: 'notes', kind: 'auto_yours', yours: 'Bob notes' }],
  );
  assert.deepEqual(
    result.autoTheirs.map((d) => ({ field: d.field, kind: d.kind, theirs: d.theirs })),
    [{ field: 'priority', kind: 'auto_theirs', theirs: 'urgent' }],
  );
  assert.equal(
    result.diffs.some((d) => d.field === 'assignee'),
    false,
  );
  assert.equal(
    result.diffs.some((d) => d.field === 'tags'),
    false,
  );
  assert.equal(
    result.diffs.some((d) => d.field === 'version'),
    false,
  );
});

test('conflictValuesEqual and formatConflictValue handle null, undefined, numbers, booleans, and objects', () => {
  assert.equal(conflictValuesEqual(null, undefined), true);
  assert.equal(conflictValuesEqual(42, '42'), true);
  assert.equal(conflictValuesEqual(false, 0), false);
  assert.equal(conflictValuesEqual(true, 'true'), false);
  assert.equal(conflictValuesEqual({ b: 2, a: 1 }, { a: 1, b: 2 }), true);
  assert.equal(formatConflictValue(null, 'Empty'), 'Empty');
  assert.equal(formatConflictValue('', 'Empty'), 'Empty');
  assert.equal(formatConflictValue(0, 'Empty'), '0');
  assert.equal(formatConflictValue({ b: 2, a: 1 }, 'Empty'), '{"a":1,"b":2}');
});

test('buildMergedRecordPayload merges per-field choices with auto_yours and optional version CAS', () => {
  const base = { title: 'Original', notes: 'Initial', priority: 'low', version: 1 };
  const yours = { title: 'Bob title', notes: 'Bob notes', priority: 'low', version: 1 };
  const theirs = { title: 'Alice title', notes: 'Initial', priority: 'high', version: 2 };
  const diff = computeRecordFieldDiffs(base, yours, theirs, {}, { ignoreFields: ['version'] });

  const keepMine = buildMergedRecordPayload(diff, { title: 'yours' }, { theirs, versionColumn: 'version' });
  assert.equal(keepMine.hasChangesToSave, true);
  assert.deepEqual(keepMine.values, { notes: 'Bob notes', title: 'Bob title' });
  assert.deepEqual(keepMine.expected, { notes: 'Initial', title: 'Alice title' });
  assert.deepEqual(keepMine.resolved, { notes: 'Bob notes', priority: 'high', title: 'Bob title' });

  const takeTheirsVersioned = buildMergedRecordPayload(
    diff,
    { title: 'theirs' },
    { theirs, versionColumn: 'version', incrementVersion: true },
  );
  assert.equal(takeTheirsVersioned.hasChangesToSave, true);
  assert.deepEqual(takeTheirsVersioned.values, { notes: 'Bob notes', version: 3 });
  assert.deepEqual(takeTheirsVersioned.expected, { notes: 'Initial', version: 2 });
  assert.deepEqual(takeTheirsVersioned.resolved, { notes: 'Bob notes', priority: 'high', title: 'Alice title' });

  // No-op write when user chooses theirs on the only edited field.
  const singleDiff = computeRecordFieldDiffs(
    { title: 'Original', version: 1 },
    { title: 'Bob title', version: 1 },
    { title: 'Alice title', version: 2 },
    {},
    { ignoreFields: ['version'] },
  );
  const acceptAllTheirs = buildMergedRecordPayload(
    singleDiff,
    { title: 'theirs' },
    { theirs: { title: 'Alice title', version: 2 }, versionColumn: 'version', incrementVersion: true },
  );
  assert.equal(acceptAllTheirs.hasChangesToSave, false);
  assert.deepEqual(acceptAllTheirs.values, {});
  assert.deepEqual(acceptAllTheirs.expected, {});
  assert.deepEqual(acceptAllTheirs.resolved, { title: 'Alice title' });
});

/* ---------- 2. Real SQLite App HTTP optimistic concurrency conflict + resolved retry ---------- */

test('HTTP /api/update returns 409 record_conflict on stale version/field and succeeds on 3-way merged retry', async (t) => {
  const appId = 'conflict-app';
  const server = await policyServer(t, {
    live: true,
    sql: `
      CREATE TABLE ticket (
        id INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        notes TEXT NOT NULL,
        priority TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO ticket (id, title, notes, priority, version)
      VALUES (1, 'Initial title', 'Initial notes', 'low', 1);
    `,
    app: {
      id: appId,
      name: 'Conflict Desk',
      live: true,
      sources: { ops: { connection: 'ops' } },
      auth: {
        providers: ['email'],
        signUp: 'open',
        defaultRole: 'agent',
        roles: { agent: { read: true, write: true } },
      },
      resources: {
        ticket: { access: 'write' },
      },
      views: {
        tickets: { kind: 'list', label: 'Tickets', from: 'ticket', show: ['title', 'notes', 'priority', 'version'] },
      },
      home: 'tickets',
    },
  });

  const aliceCookie = await server.signUp('alice');
  const bobCookie = await server.signUp('bob');

  const readTicket = async (cookie: string) => {
    const res = await server.api(
      'view/run',
      {
        count: 'none',
        view: {
          id: 'conflict:ticket',
          name: 'ticket',
          base: 'ticket',
          columns: [{ path: 'id' }, { path: 'title' }, { path: 'notes' }, { path: 'priority' }, { path: 'version' }],
          filter: { groups: [[{ path: 'id', op: '=', value: 1 }]] },
          limit: 1,
        },
      },
      cookie,
    );
    assert.equal(res.status, 200);
    return res.body.rows[0] as Record<string, unknown>;
  };

  // Both Alice and Bob load version 1 of ticket #1.
  const baseRow = await readTicket(bobCookie);
  assert.equal(baseRow.title, 'Initial title');
  assert.equal(baseRow.version, 1);

  // Alice updates `title` with version CAS (1 -> 2).
  const aliceSave = await server.api(
    'update',
    {
      table: 'ticket',
      key: { id: 1 },
      values: { title: 'Alice updated title', version: 2 },
      expected: { title: 'Initial title', version: 1 },
    },
    aliceCookie,
  );
  assert.equal(aliceSave.status, 200, JSON.stringify(aliceSave.body));
  const afterAlice = await readTicket(aliceCookie);
  assert.equal(afterAlice.title, 'Alice updated title');
  assert.equal(afterAlice.version, 2);

  // Bob attempts to save conflicting `title` + non-conflicting `notes` against stale base (version 1).
  const bobDraft = { ...baseRow, title: 'Bob conflicting title', notes: 'Bob new notes' };
  const bobStaleSave = await server.api(
    'update',
    {
      table: 'ticket',
      key: { id: 1 },
      values: { title: bobDraft.title, notes: bobDraft.notes, version: 2 },
      expected: { title: baseRow.title, notes: baseRow.notes, version: baseRow.version },
    },
    bobCookie,
  );
  assert.equal(bobStaleSave.status, 409);
  assert.equal(bobStaleSave.body.code, 'record_conflict');
  assert.equal(typeof (bobStaleSave.body.error ?? bobStaleSave.body.message), 'string');

  // Bob fetches latest server row, computes 3-way diff, picks `theirs` for `title` (preserving Alice's title + Bob's notes), and retries.
  const latestRow = await readTicket(bobCookie);
  const diff = computeRecordFieldDiffs(
    baseRow,
    bobDraft,
    latestRow,
    { title: 'Title', notes: 'Notes', priority: 'Priority' },
    { ignoreFields: ['version'] },
  );
  assert.equal(diff.conflicts.length, 1);
  assert.equal(diff.conflicts[0].field, 'title');
  assert.equal(diff.autoYours.length, 1);
  assert.equal(diff.autoYours[0].field, 'notes');

  const merged = buildMergedRecordPayload(
    diff,
    { title: 'theirs' },
    { theirs: latestRow, versionColumn: 'version', incrementVersion: true },
  );
  assert.equal(merged.hasChangesToSave, true);
  assert.deepEqual(merged.values, { notes: 'Bob new notes', version: 3 });
  assert.deepEqual(merged.expected, { notes: 'Initial notes', version: 2 });

  const bobRetry = await server.api(
    'update',
    {
      table: 'ticket',
      key: { id: 1 },
      values: merged.values,
      expected: merged.expected,
    },
    bobCookie,
  );
  assert.equal(bobRetry.status, 200, JSON.stringify(bobRetry.body));

  const afterMerge = await readTicket(bobCookie);
  assert.equal(afterMerge.title, 'Alice updated title');
  assert.equal(afterMerge.notes, 'Bob new notes');
  assert.equal(afterMerge.version, 3);

  // Second scenario: Alice updates `priority` (`auto_theirs`, version 3 -> 4) while Bob edits `notes` against version 3.
  const bobBase2 = afterMerge;
  const alicePriority = await server.api(
    'update',
    {
      table: 'ticket',
      key: { id: 1 },
      values: { priority: 'high', version: 4 },
      expected: { priority: 'low', version: 3 },
    },
    aliceCookie,
  );
  assert.equal(alicePriority.status, 200, JSON.stringify(alicePriority.body));

  const bobDraft2 = { ...bobBase2, notes: 'Bob second note' };
  const bobVersionConflict = await server.api(
    'update',
    {
      table: 'ticket',
      key: { id: 1 },
      values: { notes: 'Bob second note', version: 4 },
      expected: { notes: 'Bob new notes', version: 3 },
    },
    bobCookie,
  );
  assert.equal(bobVersionConflict.status, 409);
  assert.equal(bobVersionConflict.body.code, 'record_conflict');

  const latestRow2 = await readTicket(bobCookie);
  assert.equal(latestRow2.version, 4);
  const diff2 = computeRecordFieldDiffs(bobBase2, bobDraft2, latestRow2, {}, { ignoreFields: ['version'] });
  assert.equal(diff2.hasConflicts, false);
  assert.equal(diff2.hasServerChanges, true);
  assert.deepEqual(
    diff2.autoTheirs.map((d) => d.field),
    ['priority'],
  );
  assert.deepEqual(
    diff2.autoYours.map((d) => d.field),
    ['notes'],
  );

  const merged2 = buildMergedRecordPayload(diff2, {}, { theirs: latestRow2, versionColumn: 'version', incrementVersion: true });
  const bobRetry2 = await server.api(
    'update',
    {
      table: 'ticket',
      key: { id: 1 },
      values: merged2.values,
      expected: merged2.expected,
    },
    bobCookie,
  );
  assert.equal(bobRetry2.status, 200, JSON.stringify(bobRetry2.body));

  const finalRow = await readTicket(bobCookie);
  assert.equal(finalRow.title, 'Alice updated title');
  assert.equal(finalRow.notes, 'Bob second note');
  assert.equal(finalRow.priority, 'high');
  assert.equal(finalRow.version, 5);
});
