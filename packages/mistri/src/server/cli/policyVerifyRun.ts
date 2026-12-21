/**
 * The checks `mistri policy verify` makes (policyVerifyCommand.ts reads its flags): the App's own policy module, run by
 * the code that serves it, over the database it is given.
 *
 * A row policy (`auth.rows: "policy"`) is loaded as a start loads it and read through `withAccount`, the server's own
 * reads for an account that asks nothing itself: no writer, action or command is there to use. A tenant policy is asked
 * for the rows of members this command makes up, in tenants the database has, and its answer is composed and read by
 * the tenant runtime's own composer and guards. Neither writes a row or a membership, so the database may be a live one.
 *
 * What a run proves is about the principals it ran: an account the policy has never seen in every role, a few that own
 * rows, and any `--as` names. What the policy gives them is compared with policy.lock (policyReach.ts), because only
 * a person can say whether it is what the App means.
 */
import { randomBytes } from 'node:crypto';
import type { Adapter, Filter, ScopedReads } from '@mistriwork/engine/adapters/adapter.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import type { Identity } from '@mistriwork/engine/server/http/context.js';
import { refusalReasons } from '@mistriwork/engine/server/evidence.js';
import type { RowScope } from '@mistriwork/engine/shared/rowScope.js';
import { primaryKey, tableNamed, type DatabaseSchema, type TableMeta } from '@mistriwork/engine/shared/schema.js';
import { homeSourceOf, isRowPolicyApp, isTenantApp, platformSourceNames, type AppDef } from '../../shared/appModel.js';
import { resolveAppAccess, tenantBusinessApp } from '../../shared/appAccess.js';
import type { LoadedApp } from '../app/apps.js';
import { databaseOf, type RuntimeResources } from '../app/appRuntimeResources.js';
import type { BusinessCommandRegistry } from '../commands/businessCommands.js';
import type { AppPolicyContext } from '../policy/appPolicyContext.js';
import { EVERY_ROW, givesRow, NO_ROW, ownedBy, sayReach, type OwnValues, type ReachFact } from './policyReach.js';

type PolicyCheck =
  | 'policy_present'
  | 'policy_answers'
  | 'policy_restricts'
  | 'policy_lock'
  | 'rows_in_scope'
  | 'cross_tenant_read'
  | 'tenant_ownership'
  | 'ungranted_table'
  | 'hidden_field_projection'
  | 'hidden_field_filter'
  | 'hidden_field_sort';

interface PolicyProbe {
  readonly id: string;
  readonly category: PolicyCheck;
  readonly role?: string;
  readonly resource?: string;
  readonly field?: string;
  readonly tenant?: string;
}

export interface PolicyProbeOutcome {
  readonly probe: PolicyProbe;
  readonly status: 'pass' | 'fail' | 'warn';
  readonly message: string;
}

/** What one principal was given of one table, and how many rows that was. */
export interface PolicyReach {
  readonly principal: string;
  readonly resource: string;
  readonly reach: string;
  /** Rows read and rows there are, each counted to `COUNTED` and no further; absent where none were read. */
  readonly rows?: { readonly read: number; readonly of: number };
}

/** A principal `--as <role>:<email or id>` names. */
export interface NamedPrincipal {
  readonly role: string;
  readonly who: string;
}

export interface PolicyRun {
  readonly findings: PolicyProbeOutcome[];
  readonly reach: PolicyReach[];
  readonly facts: ReachFact[];
  readonly notes: string[];
}

export interface PolicyRunInput {
  readonly loaded: LoadedApp;
  readonly registry: Registry;
  /** The connection that holds the App. */
  readonly entry: string;
  readonly policyFile?: string;
  readonly jobsFile?: string;
  readonly commands?: BusinessCommandRegistry;
  readonly as: readonly NamedPrincipal[];
}

/** Rows judged one by one for each principal and table, and how far a count goes. */
const JUDGED = 50;
export const COUNTED = 1000;
/** Accounts found in the data for each column a policy compares with the reader's own id or address. */
const OWNERS = 2;
const LEASE_MS = 300_000;

/** Why something was refused: the causes recorded for the operator, without the sentence a reader is given over them. */
const said = (error: unknown) => {
  const reasons = refusalReasons(error).map((reason) => reason.replace(/\.$/, ''));
  return (reasons.length > 1 ? reasons.slice(1) : reasons).join(': ') || String(error);
};

/** A principal's reads as the server binds them. */
interface Bound {
  /** The rows the policy gave, by resource, before the role's grants are applied. */
  readonly rows: RowScope;
  /** The catalog this principal sees: the tables and columns its role may read. */
  readonly schema: DatabaseSchema;
  readonly data: Pick<ScopedReads, 'query' | 'count'>;
}

interface Subject {
  /** `role customer`, `service rent-poster`, `visitor`: how the lock says whose rows these are. */
  readonly lock: string;
  /** Who this is in a message. */
  readonly words: string;
  readonly role?: string;
  readonly own: OwnValues;
  readonly named?: true;
  /** Runs commands, whose handlers read and write in these rows whatever the role may read itself. */
  readonly commands: boolean;
  /** The tenant a member was admitted to, and whose rows a table's are. */
  readonly tenant?: {
    readonly id: string;
    readonly column: (table: string) => string | undefined;
  };
  open<T>(run: (bound: Bound) => Promise<T>): Promise<T>;
}

class Checks implements PolicyRun {
  readonly findings: PolicyProbeOutcome[] = [];
  readonly reach: PolicyReach[] = [];
  readonly facts: ReachFact[] = [];
  readonly notes: string[] = [];
  /** Roles whose new account was given nothing. */
  readonly unseen = new Set<string>();

  add(status: PolicyProbeOutcome['status'], probe: Omit<PolicyProbe, 'id'>, message: string, who?: string): void {
    const id = [probe.category, who ?? probe.role, probe.resource, probe.field].filter(Boolean).join(':');
    this.findings.push({ probe: { id, ...probe }, status, message });
  }
  note(text: string): void {
    if (!this.notes.includes(text)) this.notes.push(text);
  }
}

/** The App's tables read whole, apart from any policy: what a principal's rows are counted and judged against. */
interface Truth {
  readonly app: AppDef;
  readonly schema: DatabaseSchema;
  readonly raw: Pick<Adapter, 'query' | 'count'>;
  /** Whether a table's rows are in a database here, rather than behind an API. */
  readable(table: string): boolean;
}

function truthOf(app: AppDef, resources: RuntimeResources): Truth {
  return {
    app,
    schema: resources.schema,
    raw: resources.adapter,
    readable: (table) => ['sqlite', 'postgres'].includes(databaseOf(resources, resources.connectionFor(table))?.dialect ?? 'another'),
  };
}

const keysFilter = (keys: readonly string[], rows: ReadonlyArray<Record<string, unknown>>): Filter => ({
  groups: rows.map((row) =>
    keys.map((column) => ({
      column,
      op: '=' as const,
      value: row[column] as string | number,
    })),
  ),
});

/** The rows one principal reads of one table, counted and judged one by one against the policy's own answer. */
async function checkRows(checks: Checks, truth: Truth, subject: Subject, bound: Bound, table: TableMeta, reach: string): Promise<void> {
  const about = {
    ...(subject.role ? { role: subject.role } : {}),
    resource: table.id,
  };
  if (!truth.readable(table.id)) {
    checks.reach.push({ principal: subject.words, resource: table.id, reach });
    return;
  }
  const visible = tableNamed(bound.schema, table.id)!;
  const keys = primaryKey(table);
  const keyed = keys.length > 0 && keys.every((key) => visible.columns.some((column) => column.name === key));
  let read: number, rows: Array<Record<string, unknown>>;
  try {
    read = await bound.data.count(table.id, undefined, COUNTED);
    rows = keyed
      ? (
          await bound.data.query({
            table: table.id,
            columns: keys,
            limit: JUDGED,
            offset: 0,
          })
        ).rows
      : [];
  } catch (error) {
    checks.add(
      'fail',
      { category: 'rows_in_scope', ...about },
      `${subject.words} could not read ${table.id}: ${said(error)}`,
      subject.words,
    );
    return;
  }
  const of = await truth.raw.count(table.id, undefined, COUNTED);
  checks.reach.push({
    principal: subject.words,
    resource: table.id,
    reach,
    rows: { read, of },
  });
  // Read again by key, without the policy: a column the role cannot see still decides whose row it is.
  const whole = rows.length
    ? (
        await truth.raw.query({
          table: table.id,
          columns: table.columns.map((column) => column.name),
          filter: keysFilter(keys, rows),
          limit: JUDGED,
          offset: 0,
        })
      ).rows
    : [];
  const rule = bound.rows[table.id];
  if (read > 0 && (!keyed || whole.some((row) => givesRow(rule, row) === undefined)))
    checks.note(
      `Rows of ${table.id} were counted and not judged one by one: ${keyed ? "the policy's condition is one only the database can answer" : 'the role cannot read a key of theirs'}.`,
    );
  const outside = whole.filter((row) => givesRow(rule, row) === false);
  const keyOf = (row: Record<string, unknown>) => keys.map((key) => String(row[key])).join('/');
  if (outside.length || (read > 0 && (!rule || reach === NO_ROW)))
    checks.add(
      'fail',
      { category: 'rows_in_scope', ...about },
      `${subject.words} read ${outside.length ? `${table.id} ${outside.slice(0, 3).map(keyOf).join(', ')}` : `${read} rows of ${table.id}`}, which the policy does not give: it gives ${reach}.`,
      subject.words,
    );
  else
    checks.add(
      'pass',
      { category: 'rows_in_scope', ...about },
      `${subject.words} read ${read} of ${of} rows of ${table.id}: ${reach}.`,
      subject.words,
    );

  const column = subject.tenant?.column(table.id);
  if (column === undefined) return;
  // Judged on the row alone, not on the composed rule: the tenant column is the one thing no policy may widen.
  const strayed = whole.filter((row) => String(row[column]) !== subject.tenant!.id);
  checks.add(
    strayed.length ? 'fail' : 'pass',
    { category: 'cross_tenant_read', ...about, tenant: subject.tenant!.id },
    strayed.length
      ? `${subject.words} read ${table.id} ${strayed.slice(0, 3).map(keyOf).join(', ')}, which another tenant owns (${column}).`
      : `${subject.words} read no other tenant's ${table.id}.`,
    subject.words,
  );
}

/** Asks for what a role was not granted, one question to a context: a refused read ends the one it was asked in. */
async function checkRefusals(checks: Checks, truth: Truth, subject: Subject, schema: DatabaseSchema): Promise<void> {
  const refused = async (ask: (bound: Bound) => Promise<unknown>) => {
    try {
      await subject.open(ask);
      return false;
    } catch {
      return true;
    }
  };
  const verdict = async (probe: Omit<PolicyProbe, 'id'>, what: string, ask: (bound: Bound) => Promise<unknown>) => {
    const held = await refused(ask);
    checks.add(
      held ? 'pass' : 'fail',
      { ...(subject.role ? { role: subject.role } : {}), ...probe },
      `${subject.words} ${held ? 'is refused' : 'was answered'} ${what}.`,
      subject.lock,
    );
  };
  for (const table of truth.schema.tables) {
    if (!truth.readable(table.id)) continue;
    const visible = tableNamed(schema, table.id);
    if (!visible) {
      await verdict({ category: 'ungranted_table', resource: table.id }, `${table.id}, which it is not granted`, ({ data }) =>
        data.query({ table: table.id, limit: 1, offset: 0 }),
      );
      continue;
    }
    const shown = new Set(visible.columns.map((column) => column.name));
    const [first] = visible.columns;
    // What the App hides is asked for by its declaration, so a column shown by mistake is asked for too.
    const withheld = new Set([
      ...table.columns.map((column) => column.name).filter((name) => !shown.has(name)),
      ...(truth.app.resources?.[table.id]?.hidden ?? []),
    ]);
    for (const name of withheld) {
      const probe = { resource: table.id, field: name };
      const read = {
        table: table.id,
        columns: [first.name],
        limit: 1,
        offset: 0,
      };
      await verdict({ category: 'hidden_field_projection', ...probe }, `the value of ${table.id}.${name}`, ({ data }) =>
        data.query({ ...read, columns: [name] }),
      );
      await verdict({ category: 'hidden_field_filter', ...probe }, `a filter on ${table.id}.${name}`, ({ data }) =>
        data.query({
          ...read,
          filter: { groups: [[{ column: name, op: 'isNotNull' }]] },
        }),
      );
      await verdict({ category: 'hidden_field_sort', ...probe }, `a sort by ${table.id}.${name}`, ({ data }) =>
        data.query({
          ...read,
          orderBy: [{ column: name, direction: 'asc' }],
        }),
      );
    }
  }
}

/** One principal: what the policy answers, what it then reads, and (`facts`) the lines the lock holds of it. */
async function checkSubject(
  checks: Checks,
  truth: Truth,
  subject: Subject,
  { facts = true, refusals = true }: { facts?: boolean; refusals?: boolean } = {},
): Promise<Bound | undefined> {
  const about = {
    category: 'policy_answers' as const,
    ...(subject.role ? { role: subject.role } : {}),
  };
  let answer: Pick<Bound, 'rows' | 'schema'>;
  try {
    answer = await subject.open(async ({ rows, schema }) => ({ rows, schema }));
  } catch (error) {
    checks.add(
      'fail',
      about,
      `the policy gave ${subject.words} no answer: ${said(error)}. A policy answers false for a table it does not give.`,
      subject.words,
    );
    return undefined;
  }
  checks.add('pass', about, `the policy answered ${subject.words}.`, subject.words);
  const failed = checks.findings.length;
  try {
    await subject.open(async (bound) => {
      for (const table of truth.schema.tables) {
        const reads = tableNamed(bound.schema, table.id) !== undefined;
        if (!reads && !subject.commands) continue;
        const reach = sayReach(bound.rows[table.id], subject.own);
        if (facts)
          checks.facts.push({
            subject: `${subject.lock} ${reads ? 'reads' : 'commands reach'} ${table.id}`,
            reach,
            ...(subject.named ? { named: true as const } : {}),
          });
        if (reads) await checkRows(checks, truth, subject, bound, table, reach);
      }
      return undefined;
    });
  } catch (error) {
    // A read that failed is already said, and ends its context; anything else has not been.
    if (!checks.findings.slice(failed).some((finding) => finding.status === 'fail'))
      checks.add('fail', about, `${subject.words} could not be read for: ${said(error)}`, subject.words);
  }
  if (refusals) await checkRefusals(checks, truth, subject, answer.schema);
  return answer as Bound;
}

interface Who {
  readonly id: string;
  readonly email: string;
  readonly words: string;
  readonly own: OwnValues;
}

const own = (id: string, email: string): OwnValues => [
  [id, '<account id>'],
  [email, '<account email>'],
];

/** An account no row can name. */
function stranger(role: string): Who {
  const id = `verify-${randomBytes(12).toString('hex')}`;
  const email = `${id}@verify.invalid`;
  return { id, email, words: `a new ${role}`, own: own(id, email) };
}

function known(role: string, who: string, as: 'id' | 'email'): Who {
  const made = stranger(role);
  const [id, email] = as === 'email' ? [made.id, who] : [who, made.email];
  return { id, email, words: `${role} ${who}`, own: own(id, email) };
}

/** Accounts that own rows: the values the data holds where the policy compares a column with the reader's own. */
async function owners(truth: Truth, rows: RowScope, who: Who): Promise<Array<{ value: string; as: 'id' | 'email' }>> {
  const found = new Map<string, { value: string; as: 'id' | 'email' }>();
  for (const table of truth.schema.tables) {
    if (!truth.readable(table.id)) continue;
    for (const as of ['id', 'email'] as const)
      for (const column of ownedBy(rows[table.id], who[as])) {
        const read = await truth.raw.query({
          table: table.id,
          columns: [column],
          filter: { groups: [[{ column, op: 'isNotNull' }]] },
          limit: COUNTED,
          offset: 0,
        });
        for (const value of [...new Set(read.rows.map((row) => String(row[column])))].slice(0, OWNERS))
          if (value) found.set(`${as}:${value}`, { value, as });
      }
  }
  return [...found.values()].slice(0, OWNERS);
}

const lockWho = (who: string) => who.replace(/\s/g, '_');

async function checkRole(
  checks: Checks,
  truth: Truth,
  role: string,
  input: PolicyRunInput,
  subjectFor: (who: Who) => Omit<Subject, 'words' | 'own' | 'lock' | 'role'>,
  lock = `role ${role}`,
  /** Where a member stands: the tenant, in their words and their own values. */
  place: (who: Who) => Who = (who) => who,
): Promise<void> {
  const who = stranger(role);
  const subject = (given: Who): Subject => {
    const as = place(given);
    return { ...subjectFor(as), role, lock, words: as.words, own: as.own };
  };
  const answer = await checkSubject(checks, truth, subject(who));
  if (!answer) return;
  const named = input.as.filter((each) => each.role === role);
  /* A policy that looks its reader up in the data gives somebody it cannot find nothing, and what it gives the ones it
     finds has not been seen. */
  const read = answer.schema.tables.filter((table) => sayReach(answer.rows[table.id], subject(who).own) !== NO_ROW);
  if (answer.schema.tables.length && !read.length && !named.length) checks.unseen.add(role);
  for (const { value, as } of await owners(truth, answer.rows, who))
    await checkSubject(checks, truth, subject(known(role, value, as)), {
      facts: false,
      refusals: false,
    });
  for (const { who: account } of named) {
    const as = known(role, account, account.includes('@') ? 'email' : 'id');
    await checkSubject(checks, truth, { ...subject(as), lock: `${lock} as ${lockWho(account)}`, named: true }, { refusals: false });
  }
}

/* ---------- auth.rows: "policy" ---------- */

async function runRowPolicy(checks: Checks, input: PolicyRunInput, file: string): Promise<void> {
  const { registry, entry, commands } = input;
  const app = input.loaded.app;
  const [{ loadHttpAppPolicy }, { loadAppRowPolicy }, { policyLiveScopeOf }, { loadAppRuntimeResources }, { appCommandEventsFor }] =
    await Promise.all([
      import('../policy/appPolicyHttp.js'),
      import('../policy/appRowPolicy.js'),
      import('../policy/appPolicyContext.js'),
      import('../app/appRuntimeResources.js'),
      import('../commands/appCommandEvents.js'),
    ]);
  const leases: Array<() => void> = [];
  let policy: Awaited<ReturnType<typeof loadHttpAppPolicy>> | undefined;
  try {
    const resources = await loadAppRuntimeResources(registry, app, entry, (id) => leases.push(registry.lease(id)), { deferApiCheck: true });
    const truth = truthOf(app, resources);
    let services: ReadonlyMap<string, readonly string[]>;
    try {
      const declared = (await loadAppRowPolicy(file)).services ?? [];
      const held = declared.length && input.jobsFile && commands ? await principalsOf(input.jobsFile, app, commands) : new Map();
      services = new Map(declared.map((name) => [name, held.get(name) ?? []]));
      const events = commands
        ? await appCommandEventsFor(app, commands, resources, (id) => registry.openableUrlOf(id), { attest: false })
        : undefined;
      policy = await loadHttpAppPolicy({
        registry,
        app,
        file,
        ...(commands ? { commands } : {}),
        ...(events ? { events } : {}),
        services,
        // `mistri check` holds a trigger to its lock; nothing here fires one.
        triggerLock: false,
        verifySession: async () => null,
      });
    } catch (error) {
      const { policyStartupLines } = await import('./policyStartup.js');
      checks.add('fail', { category: 'policy_present' }, (await policyStartupLines(error, input.loaded)).join('\n'));
      return;
    }
    checks.add('pass', { category: 'policy_present' }, 'the policy loads as a start loads it.');
    const served = policy;
    const bound = (context: AppPolicyContext): Bound => {
      const scope = policyLiveScopeOf(context);
      if (!scope) throw new Error('the server bound no rows to this principal');
      return { rows: scope.rows, schema: context.schema, data: context.data };
    };

    for (const [role, grant] of Object.entries(app.auth?.roles ?? {}))
      await checkRole(checks, truth, role, input, (who) => ({
        commands: Boolean(commands && (grant.commands?.length || grant.extends)),
        open: (run) => served.withAccount({ id: who.id, who: who.email, role } satisfies Identity, (context) => run(bound(context))),
      }));
    for (const name of served.services)
      await checkSubject(
        checks,
        truth,
        {
          lock: `service ${name}`,
          words: `the service ${name}`,
          own: [],
          commands: true,
          open: (run) => served.withService(name, (context) => run(bound(context))),
        },
        { refusals: false },
      );
    if (app.auth?.public)
      await checkSubject(checks, truth, {
        lock: 'visitor anyone',
        words: 'a visitor',
        own: [],
        commands: false,
        open: (run) => served.withPublicContext({ headers: {} } as never, (context) => run(bound(context))),
      });
    if (app.auth?.public && Object.keys((app.auth.public as { forms?: object }).forms ?? {}).length)
      checks.note("The rows a public form writes under (the policy's publicForms) are not run.");
  } finally {
    await policy?.retire();
    leases.reverse().forEach((release) => release());
  }
}

/** The jobs module's principals and the roles each acts with. */
async function principalsOf(file: string, app: AppDef, commands: BusinessCommandRegistry): Promise<ReadonlyMap<string, readonly string[]>> {
  const { servedJobModule } = await import('../jobs/jobLoader.js');
  return (await servedJobModule(file, app, commands)).principals;
}

/** A row policy that gives everybody everything it was asked about holds nobody to any row. */
export function restrictsNothing(facts: readonly ReachFact[]): boolean {
  const read = facts.filter((fact) => / reads /.test(fact.subject));
  return read.length > 0 && read.every((fact) => fact.reach === EVERY_ROW);
}

/* ---------- auth.rows: "tenant" ---------- */

async function runTenantPolicy(checks: Checks, input: PolicyRunInput, file: string): Promise<void> {
  const { registry, entry } = input;
  // To every realm but the platform's own reads, a platform-only source does not exist (tenantStartup.ts).
  const app = tenantBusinessApp(input.loaded.app);
  const outside = platformSourceNames(input.loaded.app);
  const [
    { loadAppTenantPolicy },
    { loadAppRuntimeResources },
    { authorizeResources },
    { captureTenantOwnership },
    { composeTenantReadScope, composePlatformReadScope, composePublicReadScope },
    { resolveTenantPolicyRows },
    { tenantVisibleFields },
    { parseTenantSelector },
  ] = await Promise.all([
    import('../policy/appTenantPolicy.js'),
    import('../app/appRuntimeResources.js'),
    import('../app/appAccess.js'),
    import('../tenant/tenantOwnership.js'),
    import('../tenant/tenantReadScope.js'),
    import('../policy/tenantPolicyDb.js'),
    import('../tenant/tenantVisibleFields.js'),
    import('../tenant/tenantMembership.js'),
  ]);
  const leases: Array<() => void> = [];
  try {
    const resources = await loadAppRuntimeResources(registry, app, entry, (id) => leases.push(registry.lease(id)), { deferApiCheck: true });
    const source = homeSourceOf(app);
    const connection = source === undefined ? undefined : app.sources?.[source]?.connection;
    if (source === undefined || connection === undefined)
      throw new Error(`${app.name} is a tenant App, and names no source its tenants' rows are kept in.`);
    let policy: Awaited<ReturnType<typeof loadAppTenantPolicy>>, ownership: ReturnType<typeof captureTenantOwnership>;
    try {
      policy = await loadAppTenantPolicy(file);
      if (policy.appId !== app.id) throw new Error(`the policy is ${policy.appId}'s, and the App is ${app.id}.`);
      const ids = resources.schema.tables.map((table) => table.id);
      const unowned = ids.filter((id) => !Object.hasOwn(policy.ownership, id));
      if (unowned.length) throw new Error(`the policy's ownership does not name ${unowned.join(', ')}: every table has an owner.`);
      ownership = captureTenantOwnership({
        appId: app.id,
        source: { id: source, connection },
        physicalSchema: (await registry.open(entry)).schema,
        schema: resources.schema,
        resources: Object.fromEntries(ids.map((id) => [id, resources.toPhysical(id)])),
        ownership: policy.ownership,
        ...(app.auth?.tenancy?.profile === undefined ? {} : { profile: app.auth.tenancy.profile }),
      });
    } catch (error) {
      checks.add('fail', { category: 'policy_present' }, `the tenant policy could not be used: ${said(error)}`);
      return;
    }
    checks.add('pass', { category: 'policy_present' }, 'the tenant policy loads, and owns every table.');

    if (outside.length)
      checks.note(
        `The platform-only ${outside.length === 1 ? 'source' : 'sources'} ${outside.join(', ')} ${outside.length === 1 ? 'was' : 'were'} not read.`,
      );
    const truth = truthOf(app, resources);

    const columns = new Set(Object.values(ownership.ownership).flatMap((owner) => (owner.kind === 'tenant' ? [owner.column] : [])));
    const columnOf = (table: string) => {
      const owner = ownership.ownership[table];
      return owner?.kind === 'tenant' ? owner.column : undefined;
    };
    for (const table of ownership.schema.tables) {
      const owner = ownership.ownership[table.id];
      checks.facts.push({
        subject: `table ${table.id} belongs`,
        reach:
          owner.kind === 'tenant'
            ? `to the tenant its ${owner.column} names`
            : owner.kind === 'global'
              ? 'to every tenant alike'
              : 'to the platform',
      });
      const shared = owner.kind === 'global' ? table.columns.find((column) => columns.has(column.name)) : undefined;
      if (shared)
        checks.add(
          'warn',
          { category: 'tenant_ownership', resource: table.id },
          `${table.id} is global, so every tenant reads all of it, and it has a ${shared.name}, which names the tenant elsewhere.`,
        );
    }

    /* Tenants whose rows are here. The rows' own columns are read rather than the membership store: a database that has
       never been served has no store, and whose a row is, is what the row says. */
    const tenants = new Set<string>();
    for (const table of ownership.schema.tables) {
      const column = columnOf(table.id);
      if (column === undefined || !truth.readable(table.id)) continue;
      while (tenants.size < 2) {
        const { rows } = await truth.raw.query({
          table: table.id,
          columns: [column],
          filter: {
            groups: [
              [
                { column, op: 'isNotNull' },
                ...[...tenants].map((id) => ({
                  column,
                  op: '!=' as const,
                  value: id,
                })),
              ],
            ],
          },
          limit: 1,
          offset: 0,
        });
        if (!rows.length) break;
        tenants.add(parseTenantSelector([String(rows[0][column])]));
      }
    }
    if (tenants.size < 2)
      checks.add(
        'warn',
        { category: 'cross_tenant_read' },
        `the database holds rows of ${tenants.size ? 'one tenant' : 'no tenant'}: with two, a member of one can be seen to read none of the other's.`,
      );

    const now = Date.now();
    const evidence = (who: Who, role: string, tenantId: string) =>
      Object.freeze({
        appId: app.id,
        accountId: who.id,
        tenantId,
        source: Object.freeze({ id: source, connection }),
        deployment: 'policy-verify',
        membershipId: `membership-${who.id}`,
        membershipVersion: '1',
        tenantVersion: '1',
        roles: Object.freeze([role]),
        verifiedAt: now,
        validUntil: now + LEASE_MS,
      });
    /** `rows` read under `grants`, as the tenant runtimes bind them: read-only, the managed columns out of sight. */
    const boundTo = (rows: RowScope, grants: ReturnType<typeof resolveAppAccess>, realm: 'tenant' | 'platform' = 'tenant'): Bound => {
      const access = tenantVisibleFields(ownership, { ...grants, writable: new Set<string>() }, realm);
      const guarded = authorizeResources(resources, { ...access, rows }, () => {});
      return { rows, schema: guarded.schema, data: guarded.adapter };
    };
    const everything: RowScope = Object.fromEntries(ownership.schema.tables.map((table) => [table.id, true]));
    const shared = app.auth?.tenancy?.shared ?? [];
    const profileOf = async (tenantId: string): Promise<Record<string, never>> => {
      const profile = app.auth?.tenancy?.profile;
      if (!shared.length || !profile || !truth.readable(profile)) return {};
      const table = tableNamed(ownership.schema, profile)!;
      const [key] = primaryKey(table);
      const { rows } = await truth.raw.query({
        table: profile,
        columns: [...shared],
        filter: { groups: [[{ column: key, op: '=', value: tenantId }]] },
        limit: 1,
        offset: 0,
      });
      return Object.fromEntries(shared.map((column) => [column, rows[0]?.[column] ?? null])) as Record<string, never>;
    };

    for (const [role, grant] of Object.entries(app.auth?.roles ?? {})) {
      const commands = Boolean(input.commands && (grant.commands?.length || grant.extends));
      const grants = resolveAppAccess(app, ownership.schema, [role]);
      if (grant.realm === 'platform') {
        await checkRole(
          checks,
          truth,
          role,
          input,
          (who) => ({
            commands,
            open: async (run) => {
              const member = Object.freeze({
                realm: 'platform' as const,
                appId: app.id,
                accountId: who.id,
                source: Object.freeze({ id: source, connection }),
                deployment: 'policy-verify',
                membershipId: `membership-${who.id}`,
                membershipVersion: '1',
                platformVersion: '1',
                roles: Object.freeze([role]),
                verifiedAt: now,
                validUntil: now + LEASE_MS,
              });
              if (!policy.resolvePlatformRows) throw new Error('the App has a platform realm, and the policy has no resolvePlatformRows');
              const rows = composePlatformReadScope(ownership, member, await policy.resolvePlatformRows(member), outside);
              return run(boundTo(rows, grants, 'platform'));
            },
          }),
          `platform-role ${role}`,
        );
        continue;
      }
      const none = `verify-${randomBytes(8).toString('hex')}`;
      // The first is what the lock says of the role; a tenant with no rows is asked too, which must read nothing owned.
      for (const [index, tenantId] of [...tenants, none].entries()) {
        const open =
          (who: Who): Subject['open'] =>
          async (run) => {
            const member = evidence(who, role, tenantId);
            const membership = await policy.resolveMembershipRows(member);
            const { rows: authored } = await resolveTenantPolicyRows({
              app,
              ownership,
              principal: member,
              tenant: await profileOf(tenantId),
              bind: async () => resources.adapter.scopeReads!(composeTenantReadScope(ownership, member, membership, everything)),
              resolveRows: policy.resolveRows,
            });
            return run(boundTo(composeTenantReadScope(ownership, member, membership, authored), grants));
          };
        const place = (who: Who): Who => ({
          ...who,
          words: `${who.words} of ${tenantId === none ? 'a new tenant' : tenantId}`,
          own: [...who.own, [tenantId, '<their tenant>']],
        });
        const subjectFor = (who: Who) => ({
          commands,
          open: open(who),
          tenant: { id: tenantId, column: columnOf },
        });
        if (index === 0) {
          await checkRole(checks, truth, role, input, subjectFor, undefined, place);
        } else {
          const who = place(stranger(role));
          await checkSubject(
            checks,
            truth,
            {
              ...subjectFor(who),
              role,
              lock: `role ${role}`,
              words: who.words,
              own: who.own,
            },
            { facts: false, refusals: false },
          );
        }
      }
    }

    if (app.auth?.public && policy.resolvePublicRows) {
      const [tenantId = 'verify'] = tenants;
      await checkSubject(checks, truth, {
        lock: 'visitor anyone',
        words: `a visitor to ${tenantId}`,
        own: [[tenantId, '<their tenant>']],
        commands: false,
        tenant: { id: tenantId, column: columnOf },
        open: async (run) => {
          const visitor = Object.freeze({
            realm: 'public' as const,
            appId: app.id,
            source: Object.freeze({ id: source, connection }),
            deployment: 'policy-verify',
            tenantId,
            tenantVersion: '1',
            platformVersion: '1',
            column: policy.public!.address,
            address: null,
            verifiedAt: now,
            validUntil: now + LEASE_MS,
          });
          const rows = composePublicReadScope(ownership, visitor, await policy.resolvePublicRows!(visitor));
          return run(boundTo(rows, resolveAppAccess(app, ownership.schema, [], 'public')));
        },
      });
    }
  } finally {
    leases.reverse().forEach((release) => release());
  }
}

/* ---------- an App whose rows are its roles' ---------- */

async function runGrants(checks: Checks, input: PolicyRunInput): Promise<void> {
  const app = input.loaded.app;
  const [{ loadAppRuntimeResources }, { authorizeResources }] = await Promise.all([
    import('../app/appRuntimeResources.js'),
    import('../app/appAccess.js'),
  ]);
  const leases: Array<() => void> = [];
  try {
    const { registry, entry } = input;
    const resources = await loadAppRuntimeResources(registry, app, entry, (id) => leases.push(registry.lease(id)), { deferApiCheck: true });
    const truth = truthOf(app, resources);
    checks.note('The App has no row policy (auth.rows is not "policy" or "tenant"): a role reads every row of the tables it is granted.');
    const rows: RowScope = Object.fromEntries(resources.schema.tables.map((table) => [table.id, true]));
    const subjects: Array<[string, string, ReturnType<typeof resolveAppAccess>]> = Object.keys(app.auth?.roles ?? {}).map((role) => [
      `role ${role}`,
      `a new ${role}`,
      resolveAppAccess(app, resources.schema, [role]),
    ]);
    if (app.auth?.public) subjects.push(['visitor anyone', 'a visitor', resolveAppAccess(app, resources.schema, [], 'public')]);
    if (!subjects.length) checks.note('It has no roles either: whoever reaches the App reads all of it.');
    for (const [lock, words, grants] of subjects) {
      const guarded = authorizeResources(resources, {
        ...grants,
        writable: new Set<string>(),
      });
      await checkSubject(
        checks,
        truth,
        {
          lock,
          words,
          own: [],
          commands: false,
          ...(lock.startsWith('role ') ? { role: lock.slice(5) } : {}),
          open: (run) => run({ rows, schema: guarded.schema, data: guarded.adapter }),
        },
        { facts: false },
      );
    }
  } finally {
    leases.reverse().forEach((release) => release());
  }
}

/** Runs the App's policy and says what it gave. A policy that is missing or does not load is a failed check, never a skipped one. */
export async function runPolicyChecks(input: PolicyRunInput): Promise<PolicyRun> {
  const checks = new Checks();
  const app = input.loaded.app;
  const policed = isRowPolicyApp(app) || isTenantApp(app);
  const unknown = input.as.filter(({ role }) => !Object.hasOwn(app.auth?.roles ?? {}, role)).map(({ role }) => role);
  if (unknown.length) throw new Error(`--as names ${unknown.join(', ')}, which ${app.id} has no role called.`);
  if (!policed) {
    await runGrants(checks, input);
    return checks;
  }
  if (input.policyFile === undefined) {
    // A grant the database cannot hold (a field no table has) is the App's fault, and is said before the policy's.
    const [{ loadAppRuntimeResources }, business] = [await import('../app/appRuntimeResources.js'), tenantBusinessApp(app)];
    resolveAppAccess(
      business,
      (await loadAppRuntimeResources(input.registry, business, input.entry, undefined, { deferApiCheck: true })).schema,
      [],
    );
    checks.add(
      'fail',
      { category: 'policy_present' },
      `${app.id} reads its rows under a policy (auth.rows is "${app.auth!.rows}"), and there is none beside it: name it with --policy <file>.`,
    );
    return checks;
  }
  if (isTenantApp(app)) await runTenantPolicy(checks, input, input.policyFile);
  else await runRowPolicy(checks, input, input.policyFile);
  const unseen = [...checks.unseen];
  if (unseen.length)
    checks.note(
      `A new ${unseen.join(', ')} was given no row of anything. If the policy finds that reader in the data, what it gives them was not seen: name one with --as ${unseen[0]}:<email or id>.`,
    );
  return checks;
}
