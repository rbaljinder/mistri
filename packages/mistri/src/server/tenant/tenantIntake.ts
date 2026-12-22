/**
 * Public intake on a tenant App, the runtime: the one write a signed-out
 * visitor makes there, attributed to exactly one tenant or to none
 * (tenantIntakeModel.ts says what an address is).
 *
 * The server resolves the address, and only the server. An address that
 * names one active tenant places the submission in that tenant, with the
 * ownership column injected as for a member's write. Anything else — no
 * address, a malformed or unknown one, one two rows share, a suspended or
 * closed tenant — places it with the platform, for its triage. Both answer
 * alike: the same status, headers and body shape, so a visitor learns nothing
 * about which addresses or tenants exist. The handler is told which of the two
 * it writes (`intake`), and the transaction lets it write only that place's
 * tables, by insert only.
 *
 * There is no membership. The submission is admitted under what resolution
 * read — the tenant's row or `@platform`, the platform's row, and the profile
 * row holding the address — and the writer checks all of it again before the
 * handler runs, fenced as a membership is (BEGIN IMMEDIATE on SQLite, FOR
 * SHARE on PostgreSQL). When any of it moved first, nothing was applied and
 * the submission is resolved once more: a rotated address or a suspended
 * tenant then lands it with the platform, a suspended platform refuses it as
 * every submission is refused. It never reaches a tenant that no longer holds
 * its address. Its receipt names the public principal `public:<form>` in the
 * membership's place.
 *
 * A form saved on every step (forms/savedForms.ts) runs each step and its
 * submit here too, one submission each, resolved each time. Its draft lives in
 * the place the step resolved to, and the applicant's token is bound to that
 * place as well as to its root: the hash the root keeps is taken over the
 * token and the tenant it was issued in, and it is looked for only among that
 * place's rows. A step that arrives under another address — another tenant's,
 * a rotated one, none — finds no draft and is answered as a forged token is.
 *
 * A public command's answer must not carry what its lookup read back to the
 * applicant. A placed submission's lookup finds the tenant's rows and a triaged
 * one finds none, so a handler that echoed lookup output would tell an intake
 * address that places someone from one that does not, which the identical
 * answers above exist to hide. The lookup is for the handler's decisions; what
 * the applicant is told is the same either way.
 */
import { isPromise, isProxy } from 'node:util/types';
import type { WriteTransaction } from '@mistriwork/engine/adapters/adapter.js';
import type { CommandJournal } from '../../adapters/commands/commandJournalTypes.js';
import { CommandTransactionFailure } from '../../adapters/commands/commandJournal.js';
import { declaredDates, declaredReferences, physicalBindings, tenantAppShape, type AppDef } from '../../shared/app.js';
import { assertScopeCatalog } from '@mistriwork/engine/shared/scopeCatalog.js';
import { AppAccessDenied, type ResourceAccess } from '../app/appAccess.js';
import { appResourceCatalog } from '../app/appResources.js';
import { compileAppDefinitionValidation } from '../app/appValidation.js';
import type { AuthorizedBusinessCommand, BusinessCommandBinding } from '../commands/businessCommandAccess.js';
import { createBusinessCommandAuthorizer, type BusinessCommandAuthorization } from '../commands/businessCommandAuthorization.js';
import { BusinessCommandExecutionError, executeBusinessCommand, type BusinessCommandResult } from '../commands/businessCommandExecution.js';
import {
  defineCommands,
  type AnyBusinessCommand,
  type BusinessCommandActor,
  type BusinessCommandRegistry,
} from '../commands/businessCommands.js';
import type { CommandFlags } from '../commands/commandFlags.js';
import { commandFlagsOnce } from '../commands/commandFlagCapture.js';
import { formCommands, isSavedForm, platformColumns, type AppFormSave } from '../../shared/appSavedForms.js';
import type { AppFormView } from '../../shared/app.js';
import { savedFormRoots } from '../forms/savedFormChecks.js';
import { scopedIntakeClaimToken, scopedIntakeDraftToken } from '../forms/formLink.js';
import type { SavedFormPlace } from '../forms/savedFormHttp.js';
import { readDraftProgress, type SavedDraftRun } from '../forms/savedForms.js';
import { tenantVisibleFields } from './tenantVisibleFields.js';
import { intakeCommandProblem, tenantPageProblems, tenantPublicPages } from './tenantIntakePages.js';
import { publicPrincipal } from '../commands/formHttp.js';
import { isTokenActorId, tokenActorId } from '../../shared/publicActor.js';
import { apiPublicActor } from '../api/apiPublicLane.js';
import type { CommandResultReference } from '../commands/scopedBusinessCommandAccess.js';
import { captureTenantCommandExecution, tenantCommandDomain, type TenantCommandExecutionOptions } from './tenantCommands.js';
import { STAGED_FILE_ID } from '../../shared/command.js';
import { StageRefusal, stageCommandFile } from '../commands/stagedFiles.js';
import { resolveSavedFormFileCommand } from '../commands/stagedFileHttp.js';
import { runTenantCommandTransaction } from './tenantCommandTransaction.js';
import { carryErrorOwnership, PUBLIC_REMOVAL } from '../commands/commandErrors.js';
import { HeldReadDone } from '../commands/stagedFiles.js';
import {
  captureTenantData,
  denyTenant,
  tenantIdentifier,
  tenantOptions,
  refusalCause,
  recordRefusalCause,
} from '@mistriwork/engine/server/evidence.js';
import {
  assertIntakeColumn,
  captureIntakeEvidence,
  intakeAddress,
  intakeAddressProblem,
  intakePlace,
  tenantPublicForms,
} from './tenantIntakeModel.js';
import { observerMounted } from '../observe/mount.js';
import { captureTenantReadSource, readSharedProfile, type TenantReadSource } from './tenantReadSource.js';
import { commandZone } from '../app/readerZone.js';
import { zoneColumn } from '../../shared/appZone.js';
import type { TenantValue } from '@mistriwork/engine/shared/queryOperands.js';
import { scopedLookupReader, type CommandLookupReader } from '../commands/commandLookup.js';
import { intakeVisitor } from './tenantPublicRead.js';
import type { PublicReadRuntimeOptions } from './tenantPublicReadRuntime.js';
import type { RowScope } from '@mistriwork/engine/shared/rowScope.js';
import { tenantRuntimeClock } from './tenantRuntimeClock.js';
import { assertTenantSourcePair } from './tenantSourceIdentity.js';
import { captureTenantWriteSource, TenantIntakeMoved, TenantWriteFailure, type TenantWriteSource } from './tenantWriteSource.js';
import { tenantCommandReadAudit } from './tenantReadAudit.js';

interface TenantIntakeOptions {
  /** Placement is admitted by this owner. The public form id is not a visitor identity. */
  readonly captureFlags?: (
    actor: BusinessCommandActor,
    placement: Readonly<{ tenantId: string | null; realm: 'tenant' | 'platform' }>,
    assertCurrent: () => void,
  ) => CommandFlags | undefined | Promise<CommandFlags | undefined>;
  readonly app: AppDef;
  readonly reader: TenantReadSource;
  readonly writer: TenantWriteSource;
  readonly deployment: string;
  readonly maxLifetimeMs: number;
  /** The policy's `intake.address`: the profile column resolution reads. */
  readonly column: string;
  readonly registry: BusinessCommandRegistry;
  readonly resultReferences: Readonly<Record<string, (result: unknown) => readonly CommandResultReference[]>>;
  readonly now?: () => number;
  /** The visitor's rows (the deployment's `publicReads`): what a public command's lookup reads, in a tenant's
   * place only. Without it a command that looks up is refused, as one in triage is. */
  readonly resolvePublicRows?: PublicReadRuntimeOptions['resolvePublicRows'];
}
/** A saved form's step or submit, as the route planned it from the cookie (forms/savedFormHttp.ts). */
interface TenantIntakeDraft {
  readonly phase: SavedDraftRun['phase'];
  /** The step's id; the submit's is `submit`. */
  readonly step: string;
  /** The SHA-256 (hex) of the applicant's token, before it is bound to a place here. */
  readonly token: string;
  /** Optional same-device claim hash & expiry written on submit, bound to `(appId, form, tenantId)` here. */
  readonly claim?: Readonly<{ hash: string; until: string }>;
}
export interface TenantIntakeSubmission {
  /** The public form's or public page's view key, from the route, never the body. */
  readonly form: string;
  /** On a public page, the command it runs, from the route: one the page names. A form's command is the form's own. */
  readonly command?: string;
  /** The address the request carried, unchecked; anything not an address is none. */
  readonly address: unknown;
  readonly input: unknown;
  /** The client's submission key: the receipt's idempotency key. */
  readonly submission: string;
  /** Present on a saved form's step and submit; the command it runs is the form's, never the request's. */
  readonly draft?: TenantIntakeDraft;
  /** The visitor's token from their own cookie: whose held files (commands/stagedFiles.ts) the submission may take. */
  readonly visitor?: string;
  /** An App API token calling the form's command as a verb (api/apiPublicLane.ts): it lands in the token's own tenant,
   * never one an address names and never triage, and runs under the token's id. It carries no address, draft or file. */
  readonly caller?: TenantIntakeCaller;
}
/** The token a public verb's call comes from, and the tenant it was issued in. */
interface TenantIntakeCaller {
  readonly tokenId: string;
  readonly tenantId: string;
}
/** A file sent to be held for a public form's command, in the place its address resolves to. */
export interface TenantIntakeHold {
  readonly form: string;
  readonly address: unknown;
  /** `{ field, file: { name, type, data } }`; the command is the form's, never the body's. */
  readonly body: unknown;
  /** The visitor's token from their own cookie, or a new one this request is setting. */
  readonly visitor: string;
}
/** A saved form's resume: which steps of the applicant's draft, in the place this address resolves to, are saved. */
export interface TenantIntakeResume {
  readonly form: string;
  readonly address: unknown;
  readonly token: string;
}
/** A saved form's status check (its step-up and details too), in the place this address resolves to. */
export interface TenantIntakeStatus {
  readonly form: string;
  readonly address: unknown;
}
type SavedIntakeForm = AppFormView & { save: AppFormSave; steps: Array<{ id: string; command: { id: string; version: number } }> };
const HASH = /^[0-9a-f]{64}$/;
/**
 * The hash a draft's root keeps: the applicant's token bound to the App, the
 * form and the place it was issued in. The same cookie read under another
 * tenant's address hashes to a value no row there holds.
 */
function placedToken(appId: string, form: string, tenantId: string, token: string): string {
  if (!HASH.test(token)) return denyTenant();
  return scopedIntakeDraftToken(appId, form, tenantId, token);
}
function placedClaim(appId: string, form: string, tenantId: string, claimHash: string): string {
  if (!HASH.test(claimHash)) return denyTenant();
  return scopedIntakeClaimToken(appId, form, tenantId, claimHash);
}
export type TenantIntake = ReturnType<typeof bindTenantIntake>;
const deny = (): never => {
  throw new AppAccessDenied();
};
// A refusal's keep and the executor's retries of one the record moved under (businessCommandExecution.ts).
const KEEP_TRANSACTIONS = 4;

/**
 * The public intake owner over the deployment's genuine sources: resolution
 * on the reader, then one fenced writer transaction per submission, through
 * the same executor, journal and audit as every command. Only the App's public
 * forms' commands run here, each only as its form's public principal.
 */
export function bindTenantIntake(options: TenantIntakeOptions) {
  const raw = tenantOptions(options, [
    'app',
    'reader',
    'writer',
    'deployment',
    'maxLifetimeMs',
    'column',
    'registry',
    'resultReferences',
    'now',
    'captureFlags',
    'resolvePublicRows',
  ]);
  if (raw.captureFlags !== undefined && (typeof raw.captureFlags !== 'function' || isProxy(raw.captureFlags))) return denyTenant();
  if (raw.resolvePublicRows !== undefined && (typeof raw.resolvePublicRows !== 'function' || isProxy(raw.resolvePublicRows)))
    return denyTenant();
  const resolvePublicRows = raw.resolvePublicRows as TenantIntakeOptions['resolvePublicRows'];
  const captureFlags = raw.captureFlags as TenantIntakeOptions['captureFlags'];
  const reader = captureTenantReadSource(raw.reader as TenantReadSource),
    writer = captureTenantWriteSource(raw.writer as TenantWriteSource);
  const identity = assertTenantSourcePair(reader, writer),
    ownership = writer.ownership;
  const app = captureTenantData(raw.app as AppDef);
  // Triage is the platform's: without the realm there is nowhere to put a
  // submission no address places, and refusing it would say the address was wrong.
  if (!app || !tenantAppShape(app, ownership) || !app.auth?.tenancy?.platform) return denyTenant();
  const catalog = appResourceCatalog(
    ownership.physicalSchema,
    physicalBindings(app, ownership.source.id),
    declaredReferences(app, ownership.source.id),
    declaredDates(app, ownership.source.id),
  );
  assertScopeCatalog(ownership.schema, catalog.schema);
  const column = raw.column as string;
  assertIntakeColumn(ownership, column);
  const deployment = raw.deployment as string,
    maxLifetimeMs = raw.maxLifetimeMs as number;
  tenantIdentifier(deployment);
  if (!Number.isSafeInteger(maxLifetimeMs) || maxLifetimeMs < 1 || maxLifetimeMs > 300_000) return denyTenant();
  if (raw.now !== undefined && typeof raw.now !== 'function') return denyTenant();
  const now = tenantRuntimeClock((raw.now ?? Date.now) as () => number);
  if (!raw.registry || typeof raw.registry !== 'object' || isProxy(raw.registry)) return denyTenant();
  const registry = defineCommands(
    tenantOptions(raw.registry, Object.keys(Object.getOwnPropertyDescriptors(raw.registry))) as BusinessCommandRegistry,
  );
  const forms = tenantPublicForms(app),
    pages = tenantPublicPages(app);
  if (!forms.size && !pages.size) return denyTenant();
  const ownerFields = Object.fromEntries(
    Object.entries(ownership.ownership).flatMap(([id, rule]) => (rule.kind === 'tenant' ? [[id, rule.column]] : [])),
  );
  const authorizer = createBusinessCommandAuthorizer({
    app,
    registry,
    schema: ownership.schema,
    connectionFor: (resource) => (Object.hasOwn(ownership.resources, resource) ? identity.source.connection : deny()),
    writableConnection: (connection) => connection === identity.source.connection,
    transactionalConnection: (connection) => connection === identity.source.connection,
    managedOwnership: ownerFields,
    /* What a public read shows (tenantPublicReadRuntime.ts): a lookup sees exactly those columns, not the owner
       column or a platform table's. */
    visitorAccess: (access) => tenantVisibleFields(ownership, { ...access, writable: new Set(), creatable: new Set() }),
  });
  const declarations = tenantOptions(raw.resultReferences, Object.keys(registry));
  const extractors = new Map<string, (result: unknown) => readonly CommandResultReference[]>();
  /* A public intake command inserts into a tenant's tables or the platform's,
     never a global one; it emits no event or effect, and belongs to no realm
     of its own: where it lands is decided per submission (tenantIntakePages.ts
     says so in words, for startup and `check`). Its lookup, if any, reads its
     own source's tables `auth.public` opens, as the visitor would. */
  const kindOf = (table: string) => ownership.ownership[table]?.kind;
  const extract = (id: string): boolean => {
    const extractor = declarations[id];
    if (typeof extractor !== 'function' || isProxy(extractor)) return false;
    extractors.set(id, extractor as (result: unknown) => readonly CommandResultReference[]);
    return true;
  };
  for (const form of forms.values()) {
    // A saved form's steps are public commands of the same kind as its submit.
    for (const { id } of formCommands(form)) {
      if (intakeCommandProblem(app, registry[id], identity.source.id, kindOf) !== undefined || !extract(id)) return denyTenant();
    }
  }
  // A public page's commands are held to the same rule, and each to a picker it can fill.
  const pageProblem = tenantPageProblems(app, registry, identity.source.id, kindOf)[0];
  if (pageProblem !== undefined) return denyTenant(pageProblem);
  for (const commands of pages.values()) for (const id of commands) if (!extract(id)) return denyTenant();
  // A lookup reads as the visitor would, so it needs the visitor's rows.
  if (!resolvePublicRows && [...extractors.keys()].some((id) => typeof registry[id].lookup === 'function')) return denyTenant();
  const validation = compileAppDefinitionValidation(ownership.schema, app);
  // No role: the footprint bounds a public handler, and its place bounds the footprint.
  const grants: ResourceAccess = { readable: new Set(), writable: new Set(), ...(validation ? { validation } : {}) };
  /* Where a saved form's draft may be, in each place: the first step's
     written tables that keep the resume columns (savedFormChecks.ts), a
     tenant's among its own tables and the platform's among its own. Each
     place holds one, or a step placed there would be refused where the other
     is saved, and the answer would say where it landed. */
  const drafts = new Map<string, { start: string; roots: Readonly<Record<'tenant' | 'platform', readonly string[]>> }>();
  for (const [key, form] of forms) {
    if (!isSavedForm(form)) continue;
    const saved = form as SavedIntakeForm,
      start = saved.steps[0]?.command.id;
    const startCommand: AnyBusinessCommand | undefined = start ? registry[start] : undefined;
    if (!start || !startCommand) return denyTenant();
    const roots = savedFormRoots(saved, startCommand, authorizer.authorize(start, publicPrincipal(app.id, key)).catalog);
    const placed = (kind: 'tenant' | 'platform') => Object.freeze(roots.filter((table) => ownership.ownership[table]?.kind === kind));
    const byPlace = Object.freeze({ tenant: placed('tenant'), platform: placed('platform') });
    if (!byPlace.tenant.length || !byPlace.platform.length) {
      throw new Error(
        `Form "${key}" is saved on every step, and its first step "${start}" writes no ${byPlace.tenant.length ? 'platform' : 'tenant'}-owned ` +
          "table with the resume columns: a step may land in a tenant or in the platform's triage, and each place keeps its own draft.",
      );
    }
    drafts.set(key, Object.freeze({ start, roots: byPlace }));
  }
  let retired = false,
    retirement: Promise<void> | undefined;
  const pending = new Set<Promise<void>>();

  /** One resolution: where a submission to this form lands now, the
   * evidence it is admitted under, and its lifetime. */
  const admit = async (form: string, raw: unknown, drafting: boolean, caller?: TenantIntakeCaller) => {
    const started = now();
    // One read snapshot: the address's tenant when it names one active
    // tenant, else the platform. A platform that is not active refuses
    // every submission alike, whatever address it carried. A token's call
    // reads its own tenant alone, and is refused when that is not active.
    const address = caller ? null : (intakeAddress(raw) ?? null);
    const resolved = captureTenantData(
      caller
        ? await reader.resolveIntakeByTenant({ appId: app.id, source: identity.source, deployment, tenantId: caller.tenantId })
        : await reader.resolveIntake({ appId: app.id, source: identity.source, deployment, column, address }),
    );
    if (retired) throw new BusinessCommandExecutionError('temporarily_unavailable');
    /* `mistri dev` (the observer is mounted under --dev alone) says why a submission went to triage: the usual reason is an
       address no tenant holds, and a visitor's page cannot say it. The shape's problem is named, never the address. */
    if (!caller && observerMounted() && intakePlace(resolved) === 'platform') {
      const shape = address === null ? intakeAddressProblem(raw) : undefined;
      if (shape !== undefined || (address !== null && raw !== undefined))
        console.warn(
          `mistri: a "${form}" submission was placed in the platform's triage because no tenant matched its address: ` +
            (shape ?? "it is of the right shape, but no active tenant's profile holds it") +
            '.',
        );
    }
    const evidence = captureIntakeEvidence(
      {
        realm: 'intake',
        appId: app.id,
        source: identity.source,
        deployment,
        form,
        tenantId: resolved.tenantId,
        tenantVersion: resolved.tenantVersion,
        platformVersion: resolved.platformVersion,
        column,
        address: intakePlace(resolved) === 'tenant' ? address : null,
        ...(caller ? { caller: tokenActorId(caller.tokenId) } : {}),
        verifiedAt: started,
        validUntil: started + maxLifetimeMs,
        drafting,
      },
      ownership,
    );
    let lastTime = started;
    const active = () => {
      if (retired) return denyTenant();
      const instant = now();
      if (!Number.isSafeInteger(instant) || instant < lastTime || instant >= evidence.validUntil) return denyTenant();
      lastTime = instant;
    };
    const scope = Object.freeze({ principal: evidence, grants, session: async () => active() });
    return { evidence, place: intakePlace(evidence), active, scope };
  };
  type Admitted = Awaited<ReturnType<typeof admit>>;

  /** The command's footprint as a scope of trues: the writer composes the place's scope over it. */
  const footprintOf = (authorization: BusinessCommandAuthorization) =>
    Object.freeze(Object.fromEntries(Object.keys(ownership.ownership).map((table) => [table, authorization.read.includes(table)])));

  /** A lookup's rows: the visitor's own (`resolvePublicRows`) on the tables it looks up, and nothing else. The
   * source composes the placed tenant's fence over them (tenantReadSource.ts bindIntakeReads). */
  const lookupRows = async (authorization: BusinessCommandAuthorization, evidence: Admitted['evidence']): Promise<RowScope> => {
    const tables = authorization.lookupTables!;
    const looked = new Set<string>();
    for (const [source, catalog] of Object.entries(tables.catalogs))
      for (const local of Object.keys(catalog)) looked.add(tables.logical(source, local));
    const rows = await resolvePublicRows!(intakeVisitor(evidence));
    return Object.freeze(
      Object.fromEntries(
        Object.keys(ownership.ownership).map((table) => [table, looked.has(table) && Object.hasOwn(rows, table) ? rows[table] : false]),
      ),
    );
  };

  /** Triage's lookup: the same tables, and no row in any of them. Nothing is read. */
  const nothingToLookUp = (authorization: BusinessCommandAuthorization): CommandLookupReader =>
    Object.freeze<CommandLookupReader>({
      catalogs: authorization.lookupTables!.catalogs,
      query: async () => ({ columns: [], rows: [], ms: 0, sql: { text: '', params: [] } }),
      target: async () => undefined,
    });

  /** One fenced writer transaction in the admitted place, under the command's authorization. `moved` is set
   * when the writer found what was resolved changed before the work ran, with nothing applied. */
  const inPlace = async <T>(
    admitted: Admitted,
    authorization: BusinessCommandAuthorization,
    extractor: (result: unknown) => readonly CommandResultReference[],
    state: { moved: boolean },
    work: (records: WriteTransaction, journal: CommandJournal | undefined) => Promise<T>,
  ): Promise<T> => {
    let workFailure: { error: unknown } | undefined;
    try {
      return await writer.intakeCommandTransaction(
        admitted.evidence,
        footprintOf(authorization),
        (records, journal) =>
          runTenantCommandTransaction(ownership, admitted.scope, authorization, records, journal, extractor, async (tx) => {
            try {
              return await work(tx.records, tx.journal);
            } catch (error) {
              workFailure = { error };
              throw error;
            }
          }),
        admitted.active,
      );
    } catch (error) {
      if (error instanceof TenantIntakeMoved) state.moved = true;
      // The source's confirmed or unknown outcome, around the work's own refusal.
      throw new CommandTransactionFailure(workFailure?.error ?? error, error instanceof TenantWriteFailure ? error.outcome : 'unknown');
    }
  };

  /** One resolution and one fenced attempt. `moved` says the writer found what
   * was resolved changed before the handler ran, with nothing applied. */
  const attempt = async (
    request: TenantIntakeSubmission,
    options: TenantCommandExecutionOptions,
    state: { moved: boolean },
    flagsFor: (actor: BusinessCommandActor, admitted: Admitted) => Promise<CommandFlags | undefined>,
  ): Promise<BusinessCommandResult> => {
    const form = forms.get(request.form),
      draft = request.draft;
    // Which command runs is the form's: its submit, or the named step's own. A page's is the one its route named.
    const reference =
      request.command !== undefined
        ? { id: request.command }
        : !draft || draft.phase === 'submit'
          ? form!.command
          : ((form as SavedIntakeForm).steps.find((step) => step.id === draft.step)?.command ?? denyTenant());
    const id = reference.id,
      command = registry[id],
      extractor = extractors.get(id)!;
    const admitted = await admit(request.form, request.address, draft !== undefined, request.caller);
    const { evidence, place } = admitted;
    const principal = request.caller ? apiPublicActor(app.id, request.form, request.caller.tokenId) : publicPrincipal(app.id, request.form);
    authorizer.authorize(id, principal);
    const flags = await flagsFor(principal, admitted);
    admitted.active();
    /* The tenant's shared profile, which its handler may pick its reply's words by (a clinic's and a garage's thank-you):
       only where the submission landed with a tenant. The platform's triage is no one tenant's, so it reads none. */
    const tenant = place === 'tenant' ? await readSharedProfile(reader, app, evidence.tenantId) : undefined;
    admitted.active();
    /* That tenant's zone for `today()` and `now()`, where `ui.timezone` names a profile column, as its members' commands
       and its jobs count the day (readerZone.ts). Another table's column is read under a member's scope, which a visitor
       has none of: the App's zone stands, as it does for a job. */
    const zone = tenant && zoneColumn(app.ui)?.resource === 'tenant' ? await commandZone(app.ui, deny, tenant) : undefined;
    let run: SavedDraftRun | undefined;
    if (draft) {
      const saved = form as SavedIntakeForm,
        where = drafts.get(request.form) ?? denyTenant();
      run = Object.freeze({
        phase: draft.phase,
        step: draft.step,
        token: placedToken(app.id, request.form, evidence.tenantId, draft.token),
        save: saved.save,
        order: Object.freeze(saved.steps.map((step) => step.id)),
        roots: where.roots[place],
        owned: Object.freeze(platformColumns(saved)),
        ...(draft.claim && saved.link?.sameDevice
          ? {
              claim: Object.freeze({
                columns: saved.link.sameDevice,
                hash: placedClaim(app.id, request.form, evidence.tenantId, draft.claim.hash),
                until: draft.claim.until,
              }),
            }
          : {}),
      });
    }
    let transacted = false,
      kept = 0;
    const binding = Object.freeze<BusinessCommandBinding>({
      scoped: true,
      authorize: (commandId, actor) => {
        if (actor !== principal || commandId !== id) return deny();
        const authorization = authorizer.authorize(commandId, actor);
        return Object.freeze<AuthorizedBusinessCommand>({
          ...authorization,
          transaction: deny,
          intake: place,
          /* Before the transaction, as a member's lookup is. Triage lands in no tenant and a visitor there is no one's,
             so its lookup finds nothing — it is not refused, which would answer an unknown address apart from a
             known one (this file's header). */
          ...(authorization.lookupTables
            ? {
                lookup:
                  place === 'tenant'
                    ? scopedLookupReader(authorization, async () =>
                        reader.bindIntakeReads(evidence, await lookupRows(authorization, evidence)),
                      )
                    : nothingToLookUp(authorization),
              }
            : {}),
          ...(tenant ? { tenant } : {}),
          ...(zone === undefined ? {} : { timezone: zone }),
          ...(place === 'tenant'
            ? { receiptOwner: captureTenantData({ storeId: identity.storeId, sourceId: identity.source.id, tenantId: evidence.tenantId }) }
            : {}),
          ...tenantCommandReadAudit(
            authorization,
            { app: app.id, tenant: place === 'tenant' ? evidence.tenantId : '', actor: request.caller ? principal.id : 'public' },
            identity.source.connection,
            (row, delivery) => writer.appendReadAudit(row, delivery),
          ),
          // A public command names no record: an empty key, and nothing to see.
          assertTarget: async (_records: WriteTransaction, key: Readonly<Record<string, string | number>>) => {
            /* The key is always empty but for a removal of its target's row, which lands here first: the visitor is
               told it was the delete that was refused, and the operator's log what was named (a field report). */
            if (Object.keys(key).length)
              throw recordRefusalCause(
                new BusinessCommandExecutionError('forbidden', 'not_applied', undefined, undefined, PUBLIC_REMOVAL),
                'a public submission names no record: it removes no row of its target, and reads none by key',
              );
          },
          // Its result names no record either: the public reads nothing back through it.
          assertResult: async (_records: WriteTransaction, key: Readonly<Record<string, string | number>>, result: unknown) => {
            if (Object.keys(key).length) deny();
            const returned: unknown = extractor(result);
            if (isPromise(returned)) {
              void Promise.prototype.then.call(returned, undefined, () => {});
              return deny();
            }
            const references = captureTenantData(returned);
            if (!Array.isArray(references) || references.length) deny();
          },
          commandTransaction: async (work) => {
            if (transacted) return deny();
            transacted = true;
            try {
              return await inPlace(admitted, authorization, extractor, state, async (records, journal) => work(records, journal!));
            } catch (error) {
              if (
                error instanceof HeldReadDone ||
                (error instanceof CommandTransactionFailure && error.outcome === 'not_applied' && error.cause instanceof HeldReadDone)
              )
                transacted = false;
              throw error;
            }
          },
          /* A refusal's keep, after the submission's own transaction rolled back: fenced in the same place again,
             inserts only, as the submission's is. Never before it, and at most once with the executor's retries. */
          refusalTransaction: async (work) => {
            if (!transacted || kept >= KEEP_TRANSACTIONS) return deny();
            kept++;
            return inPlace(admitted, authorization, extractor, state, async (records, journal) => work(records, journal!));
          },
        });
      },
    });
    return executeBusinessCommand(
      binding,
      principal,
      {
        command: id,
        commandVersion: command.version,
        key: {},
        expectedVersion: 0,
        idempotencyKey: request.submission,
        input: request.input,
      },
      { ...options, flags, ...(run ? { draft: run } : {}), ...(request.visitor ? { visitor: request.visitor } : {}) },
    );
  };

  /** One resolution and one fenced attempt to hold a file for a public form's command (stock or saved), in the place its
   * address resolves to now: the same admission a submission has, so the file is held where the submission will land. */
  const holdOnce = async (request: TenantIntakeHold, state: { moved: boolean }) => {
    const form = forms.get(request.form)!;
    const said = request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body : {};
    const id = resolveSavedFormFileCommand(form, said as Record<string, unknown>, registry);
    const extractor = extractors.get(id);
    if (!extractor) throw new StageRefusal(403, 'forbidden', 'This file cannot be held.');
    const admitted = await admit(request.form, request.address, false);
    const principal = publicPrincipal(app.id, request.form);
    authorizer.authorize(id, principal);
    admitted.active();
    let transacted = false;
    const binding = Object.freeze<BusinessCommandBinding>({
      scoped: true,
      authorize: (commandId, actor) => {
        if (actor !== principal || commandId !== id) return deny();
        const authorization = authorizer.authorize(commandId, actor);
        return Object.freeze<AuthorizedBusinessCommand>({
          ...authorization,
          transaction: deny,
          intake: admitted.place,
          commandTransaction: async (work) => {
            if (transacted) return deny();
            transacted = true;
            return inPlace(admitted, authorization, extractor, state, async (records, journal) => work(records, journal!));
          },
        });
      },
    });
    return stageCommandFile(binding, principal, { ...said, command: id }, { visitor: request.visitor });
  };
  const hold = async (input: TenantIntakeHold) => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    pending.add(held);
    try {
      if (retired) throw new BusinessCommandExecutionError('temporarily_unavailable');
      let request: TenantIntakeHold;
      try {
        request = captureTenantData(tenantOptions(input, ['form', 'address', 'body', 'visitor'])) as unknown as TenantIntakeHold;
      } catch {
        throw new StageRefusal(400, 'invalid_input', 'A file is held as { command, field, file: { name, type, data } }.');
      }
      // A key that names no declared public form holds nothing.
      if (typeof request.form !== 'string' || !forms.has(request.form))
        throw new StageRefusal(403, 'forbidden', 'This file cannot be held.');
      const first = { moved: false };
      try {
        return await holdOnce(request, first);
      } catch (error) {
        if (!first.moved || retired) throw error;
      }
      return await holdOnce(request, { moved: false });
    } finally {
      pending.delete(held);
      finish();
    }
  };

  /** A saved form's resume, in the place the address resolves to now: the saved steps' ids, never a value. */
  const resume = async (input: TenantIntakeResume): Promise<string[]> => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    pending.add(held);
    try {
      return await resumeOnce(input);
    } finally {
      pending.delete(held);
      finish();
    }
  };
  const resumeOnce = async (input: TenantIntakeResume): Promise<string[]> => {
    if (retired) throw new BusinessCommandExecutionError('temporarily_unavailable');
    let request: TenantIntakeResume;
    try {
      request = captureTenantData(tenantOptions(input, ['form', 'address', 'token'])) as unknown as TenantIntakeResume;
    } catch {
      throw new BusinessCommandExecutionError('invalid_input');
    }
    const where = typeof request.form === 'string' ? drafts.get(request.form) : undefined;
    if (!where) throw new BusinessCommandExecutionError('forbidden');
    if (typeof request.token !== 'string' || !HASH.test(request.token)) return [];
    const saved = forms.get(request.form) as SavedIntakeForm,
      principal = publicPrincipal(app.id, request.form);
    const authorization = authorizer.authorize(where.start, principal),
      extractor = extractors.get(where.start)!;
    const read = async (state: { moved: boolean }) => {
      const admitted = await admit(request.form, request.address, false);
      const token = placedToken(app.id, request.form, admitted.evidence.tenantId, request.token);
      return inPlace(admitted, authorization, extractor, state, (records) =>
        readDraftProgress(
          records,
          authorization.catalog,
          where.roots[admitted.place],
          saved.save,
          token,
          saved.steps.map((step) => step.id),
          new Date(now()),
        ),
      );
    };
    const first = { moved: false };
    try {
      try {
        return await read(first);
      } catch (error) {
        if (!first.moved || retired) throw error;
      }
      return await read({ moved: false });
    } catch (error) {
      if (error instanceof BusinessCommandExecutionError) throw error;
      throw recordRefusalCause(new BusinessCommandExecutionError('temporarily_unavailable'), refusalCause(error) ?? error);
    }
  };

  /**
   * A saved form's status check, step-up or details (forms/statusCheck.ts, statusStepUp.ts), in the place the address
   * resolves to now: a receipt is found only among that place's roots, through the first step's authorization, as on
   * the ordinary host. Admitted as drafting, so the attempt that locks may stamp the root's `alert` column in triage as
   * in a tenant; nothing removes. `use` is told the place's id, which keys its codes, lockouts and sessions. A read the
   * writer found moved is read again once in the place resolved afresh, and refused if that place is another.
   */
  const status = async <T>(input: TenantIntakeStatus, use: (place: SavedFormPlace) => Promise<T>): Promise<T> => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    pending.add(held);
    try {
      if (retired) throw new BusinessCommandExecutionError('temporarily_unavailable');
      let request: TenantIntakeStatus;
      try {
        request = captureTenantData(tenantOptions(input, ['form', 'address'])) as unknown as TenantIntakeStatus;
      } catch {
        throw new BusinessCommandExecutionError('invalid_input');
      }
      const where = typeof request.form === 'string' ? drafts.get(request.form) : undefined;
      const savedForm = typeof request.form === 'string' ? (forms.get(request.form) as SavedIntakeForm | undefined) : undefined;
      if (!where || (!savedForm?.statusCheck && !savedForm?.link)) throw new BusinessCommandExecutionError('forbidden');
      const principal = publicPrincipal(app.id, request.form);
      const authorization = authorizer.authorize(where.start, principal),
        extractor = extractors.get(where.start)!;
      let admitted = await admit(request.form, request.address, true);
      const tenant = String(admitted.evidence.tenantId),
        place = admitted.place;
      const reading = async <R>(run: (records: WriteTransaction) => Promise<R>): Promise<R> => {
        try {
          const first = { moved: false };
          try {
            return await inPlace(admitted, authorization, extractor, first, (records) => run(records));
          } catch (error) {
            if (!first.moved || retired) throw error;
          }
          admitted = await admit(request.form, request.address, true);
          if (String(admitted.evidence.tenantId) !== tenant) throw new BusinessCommandExecutionError('temporarily_unavailable');
          return await inPlace(admitted, authorization, extractor, { moved: false }, (records) => run(records));
        } catch (error) {
          if (error instanceof BusinessCommandExecutionError) throw error;
          throw recordRefusalCause(new BusinessCommandExecutionError('temporarily_unavailable'), refusalCause(error) ?? error);
        }
      };
      return await use(Object.freeze({ tenant, roots: where.roots[place], catalog: authorization.catalog, reading }));
    } finally {
      pending.delete(held);
      finish();
    }
  };

  const submit = async (input: TenantIntakeSubmission, execution: TenantCommandExecutionOptions = {}): Promise<BusinessCommandResult> => {
    let context: ReturnType<typeof captureTenantCommandExecution> | undefined, finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    pending.add(held);
    try {
      if (retired) throw new BusinessCommandExecutionError('temporarily_unavailable');
      let request: TenantIntakeSubmission;
      try {
        request = captureTenantData(
          tenantOptions(input, ['form', 'command', 'address', 'input', 'submission', 'draft', 'visitor', 'caller']),
        ) as unknown as TenantIntakeSubmission;
        if (request.visitor !== undefined && (typeof request.visitor !== 'string' || !STAGED_FILE_ID.test(request.visitor)))
          throw new Error();
        if (request.caller !== undefined) {
          const caller = tenantOptions(request.caller, ['tokenId', 'tenantId']);
          if (
            typeof caller.tokenId !== 'string' ||
            !isTokenActorId(tokenActorId(caller.tokenId)) ||
            typeof caller.tenantId !== 'string' ||
            request.address !== undefined ||
            request.draft !== undefined ||
            request.visitor !== undefined
          )
            throw new Error();
        }
        if (request.draft !== undefined) {
          const draft = tenantOptions(request.draft, ['phase', 'step', 'token', 'claim']);
          if (
            !['start', 'step', 'submit'].includes(draft.phase as string) ||
            typeof draft.step !== 'string' ||
            typeof draft.token !== 'string' ||
            !HASH.test(draft.token)
          )
            throw new Error();
          if (draft.claim !== undefined) {
            const claim = tenantOptions(draft.claim, ['hash', 'until']);
            if (draft.phase !== 'submit' || typeof claim.hash !== 'string' || !HASH.test(claim.hash) || typeof claim.until !== 'string')
              throw new Error();
          }
        }
        context = captureTenantCommandExecution(execution);
        // A public submission is never a trial: it keeps what it submits.
        if (context.options.trial) throw new Error();
      } catch {
        throw new BusinessCommandExecutionError('invalid_input');
      }
      if (typeof request.form !== 'string') throw new BusinessCommandExecutionError('forbidden');
      /* A form runs its own command and names none; a page runs one it names, with no draft and no held file: it
         saves no step, and holds nothing for a visitor (a stock form's `hold` is a form's alone). */
      const page = pages.get(request.form);
      // A token calls a form's command as a verb; a page's commands are its own page's alone.
      if (request.caller !== undefined && !forms.has(request.form)) throw new BusinessCommandExecutionError('forbidden');
      if (
        forms.has(request.form)
          ? request.command !== undefined
          : !page ||
            typeof request.command !== 'string' ||
            !page.includes(request.command) ||
            request.draft !== undefined ||
            request.visitor !== undefined
      )
        throw new BusinessCommandExecutionError('forbidden');
      /* A saved form runs only as its steps and its submit, each with its draft; any other form never with one. A token
         calls its submit command whole, with no draft, as a single-tenant App's verb does. */
      const saved = drafts.has(request.form) && request.caller === undefined,
        draft = request.draft;
      if (
        saved !== (draft !== undefined) ||
        (draft && (draft.phase === 'submit') !== (draft.step === 'submit')) ||
        (draft && draft.phase !== 'submit' && !(forms.get(request.form) as SavedIntakeForm).steps.some((step) => step.id === draft.step)) ||
        (draft?.phase === 'start' && (forms.get(request.form) as SavedIntakeForm).steps[0].id !== draft.step)
      ) {
        throw new BusinessCommandExecutionError('forbidden');
      }
      if (context.options.signal.aborted) throw new BusinessCommandExecutionError('cancelled');
      let capturedPlace: string | undefined, capturedFlags: (() => Promise<CommandFlags>) | undefined;
      const flagsFor = (actor: BusinessCommandActor, admitted: Admitted) => {
        if (!captureFlags) return Promise.resolve(undefined);
        const placement = Object.freeze({
          tenantId: admitted.place === 'tenant' ? admitted.evidence.tenantId : null,
          realm: admitted.place,
        });
        const place = JSON.stringify(placement);
        // One HTTP request cannot transfer tenant decisions into a different
        // destination if admission moves. A fresh request captures that place.
        if (capturedPlace !== undefined && capturedPlace !== place) throw new BusinessCommandExecutionError('temporarily_unavailable');
        capturedFlags ??= commandFlagsOnce(async () => {
          const reader = await captureFlags(actor, placement, () => {
            if (retired || context!.options.signal.aborted) return denyTenant();
          });
          // The HTTP bridge is installed even without a flag runtime. Only
          // undefined means no snapshot: retain legacy rerouting in that case.
          // Any supplied reader pins the place; structural fakes still fail
          // the core's issuer check and cannot opt into this bypass.
          if (reader !== undefined) capturedPlace = place;
          return reader;
        });
        return capturedFlags();
      };
      /* Once more, and only once, when the writer found what was resolved had
         moved before the handler ran: resolved again it lands where it now
         belongs, and answers as any submission there does. A second move is
         a busy server's answer, the same for every address. */
      const first = { moved: false };
      try {
        return await attempt(request, context.options, first, flagsFor);
      } catch (error) {
        if (!first.moved || retired || context.options.signal.aborted) throw error;
      }
      return await attempt(request, context.options, { moved: false }, flagsFor);
    } catch (error) {
      if (error instanceof BusinessCommandExecutionError) throw error;
      const known = tenantCommandDomain(error);
      // As the tenant realm's: the answer is unchanged, the reason is kept for
      // an owner that has to diagnose it rather than dropped at the boundary.
      // As the tenant realm's: the refusal keeps what it objected to, and a
      // cancellation carries neither field nor key.
      const cancelled = !!context?.options.signal.aborted;
      const rebuilt = new BusinessCommandExecutionError(
        cancelled ? 'cancelled' : (known?.code ?? 'temporarily_unavailable'),
        known?.outcome === 'unknown' || (error instanceof TenantWriteFailure && error.outcome === 'unknown') ? 'unknown' : 'not_applied',
        cancelled ? undefined : known?.field,
        cancelled ? undefined : known?.key,
        cancelled ? undefined : known?.reason,
      );
      throw recordRefusalCause(
        !cancelled && known ? carryErrorOwnership(known, rebuilt) : rebuilt,
        refusalCause(known) ?? refusalCause(error) ?? error,
      );
    } finally {
      context?.close();
      pending.delete(held);
      finish();
    }
  };
  return Object.freeze({
    submit,
    resume,
    hold,
    status,
    /** Read-only experiment admission uses exactly the intake resolver. No
     * selector becomes a tenant membership and no placement is disclosed. */
    async withPublicFlags<T>(
      form: string,
      address: unknown,
      use: (owner: {
        readonly tenantId: string | null;
        current(): Promise<void>;
        assertCurrent(): void;
        /** The placed tenant's shared profile (`auth.tenancy.shared`), as a submission is judged by it; none in triage. */
        profile(): Promise<Readonly<Record<string, TenantValue>> | undefined>;
      }) => Promise<T>,
    ): Promise<T> {
      // A public command page's run is placed by the same resolver, so it reads its place (and its flags) as a form does.
      if ((!forms.has(form) && !pages.has(form)) || retired) return denyTenant();
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      pending.add(held);
      let active = true;
      try {
        const admitted = await admit(form, address, false);
        const assertCurrent = () => {
          if (!active) return denyTenant();
          admitted.active();
        };
        const current = async () => {
          assertCurrent();
          const fresh = await admit(form, address, false);
          assertCurrent();
          for (const key of ['tenantId', 'tenantVersion', 'platformVersion', 'address'] as const) {
            if (fresh.evidence[key] !== admitted.evidence[key]) return denyTenant();
          }
        };
        await current();
        const tenantId = admitted.place === 'tenant' ? admitted.evidence.tenantId : null;
        const profile = async () => (tenantId === null ? undefined : await readSharedProfile(reader, app, tenantId));
        const value = await use({ tenantId, current, assertCurrent, profile });
        await current();
        return value;
      } finally {
        active = false;
        pending.delete(held);
        finish();
      }
    },
    retire(): Promise<void> {
      if (retirement) return retirement;
      retired = true;
      retirement = Promise.allSettled([...pending]).then(() => {});
      return retirement;
    },
  });
}
