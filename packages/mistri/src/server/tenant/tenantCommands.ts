import { addAbortListener } from 'node:events';
import { isProxy } from 'node:util/types';
import type { WriteTransaction } from '@mistriwork/engine/adapters/adapter.js';
import { CommandTransactionFailure } from '../../adapters/commands/commandJournal.js';
import { AppAccessDenied } from '../app/appAccess.js';
import { commandZone } from '../app/readerZone.js';
import { scopedLocale } from '../app/readerLocale.js';
import { localeColumn } from '@mistriwork/engine/shared/appLocale.js';
import { logicalResource } from '../../shared/app.js';
import { zoneColumn } from '../../shared/appUi.js';
import { readChosen } from '../app/appChoices.js';
import { sessionActorWords } from '../app/appStamps.js';
import {
  registerTenantCommandEventBinding,
  type AuthorizedBusinessCommand,
  type BusinessCommandBinding,
} from '../commands/businessCommandAccess.js';
import { createBusinessCommandAuthorizer } from '../commands/businessCommandAuthorization.js';
import { carryErrorOwnership } from '../commands/commandErrors.js';
import {
  BusinessCommandExecutionError,
  executeBusinessCommand,
  trialBusinessCommand,
  lookupBusinessCommandStatus,
  type BusinessCommandResult,
  type BusinessCommandStatus,
} from '../commands/businessCommandExecution.js';
import { unofferedRefusal, validateBusinessCommandReferences } from '../commands/businessCommandLoader.js';
import { StagedFilesFull } from '../../adapters/commands/commandStaging.js';
import { StageRefusal, stageCommandFile, stagedFullRefusal } from '../commands/stagedFiles.js';
import {
  BusinessCommandDefinitionError,
  CommandLookupRefusal,
  defineCommands,
  type BusinessCommandRegistry,
} from '../commands/businessCommands.js';
import { assertLookupOwners, scopedLookupReader } from '../commands/commandLookup.js';
import { apiScopeName } from '../api/apiRowScope.js';
import {
  CommandInputError,
  parseCommandPrepareRequest,
  parseCommandAvailability,
  type CommandAvailabilityResult,
} from '../commands/commandPayload.js';
import { collectTenantAvailability } from './tenantCommandAvailability.js';
import { readPreparedRecord, withPreparedAhead, type PreparedCommand } from '../commands/commandPrepare.js';
import { checkCommandStep, checkedNames } from '../commands/commandCheck.js';
import { captureTenantData, tenantOptions, refusalCause, recordRefusalCause } from '@mistriwork/engine/server/evidence.js';
import { refusalSaid } from '@mistriwork/engine/shared/refusal.js';
import { runTenantCommandTransaction, type TenantCommandRecords } from './tenantCommandTransaction.js';
import {
  captureTenantRequestRuntime,
  createTenantRequestRuntime,
  tenantMembershipRefused,
  type TenantRequestRuntime,
} from './tenantRequestRuntime.js';
import type { TenantWriteRuntimeOptions } from './tenantWriteRuntime.js';
import { TenantWriteFailure } from './tenantWriteSource.js';
import type { CommandResultReference } from '../commands/scopedBusinessCommandAccess.js';
import { narrowTenantInvocation, type TenantInvocationGuard } from './tenantInvocation.js';
import type { CommandFlags } from '../commands/commandFlags.js';
import { authorizedCommandFlags, commandFlagsOnce } from '../commands/commandFlagCapture.js';
import type { TenantMembershipEvidence } from './tenantMembership.js';
import { actingPrincipal, requestScope } from './tenantApiRequest.js';
import { runDraftRoute } from '../forms/draftHttp.js';
import { ProposalRefusal, runProposalStep } from '../commands/proposals.js';
import { tenantCommandReadAudit } from './tenantReadAudit.js';
import { PLATFORM_TENANT_ID } from './tenantPlatform.js';

export interface TenantCommandOptions<Request> extends TenantWriteRuntimeOptions<Request> {
  readonly commands: {
    readonly registry: BusinessCommandRegistry;
    readonly captureFlags?: (
      principal: TenantMembershipEvidence,
      request: Request,
    ) => CommandFlags | undefined | Promise<CommandFlags | undefined>;
    readonly resultReferences: Readonly<Record<string, (result: unknown) => readonly CommandResultReference[]>>;
    /** What this member has stored for the App's `choose` in this tenant (app/appPreferences.ts): `ctx.chosen`'s fallback where the tab sends no pick. */
    readonly storedPicks?: (accountId: string, tenant: string) => Promise<Record<string, string>>;
  };
}
export interface TenantCommandExecutionOptions {
  readonly signal?: AbortSignal;
  readonly requestId?: string;
  /** The door the handler is told: the tenant API's `api` or App MCP's `mcp`; absent, the screen. */
  readonly entry?: 'api' | 'mcp';
  /** The locale its door resolved for whoever asked (readerLocale.ts): the command's `ctx.locale`, clamped by the executor. */
  readonly locale?: string;
  /** The signed-in account's display name, off its verified session (`actor.name`); absent where the store keeps none. */
  readonly name?: string;
  /** The request's `x-mistri-chosen` (app/appChoices.ts), read again under the member's own reader before a handler sees it. */
  readonly chosenHeader?: string;
  /**
   * An execute run as a trial (businessCommandExecution.ts trialBusinessCommand): under the same lease, grants and row
   * policy, always rolled back, keeping no receipt. An import's check (tenantImport.ts); a tenant's own command only.
   */
  readonly trial?: true;
}
/** What holding a file answers: the file as held, or the refusal as the ordinary host says it. */
type StagedFileAnswer =
  | { id: string; name: string; type: string; size: number }
  | { refused: { status: number; code: string; message: string } };
/** What a step's check answers: each problem of the answers so far, by path (commandCheck.ts). */
type StepProblems = { problems: Record<string, string> };
type Mode = 'availability' | 'prepare' | 'check' | 'execute' | 'status' | 'draft' | 'stage' | 'proposals';
const deny = (): never => {
  throw new AppAccessDenied();
};
function domain(error: unknown): BusinessCommandExecutionError | undefined {
  if (error instanceof BusinessCommandExecutionError) return error;
  if (error instanceof CommandTransactionFailure) {
    const cause = domain(error.cause);
    // A proposal's refusal is its own status (410 for one past its time): rebuilt, it would be a plain 409.
    if (cause instanceof ProposalRefusal) return cause;
    // What the refusal objected to travels with it: a field named here is the
    // only way an App author or an agent learns which part was rejected.
    return cause
      ? carryErrorOwnership(
          cause,
          new BusinessCommandExecutionError(
            cause.code,
            error.outcome === 'unknown' || cause.outcome === 'unknown' ? 'unknown' : 'not_applied',
            cause.field,
            cause.key,
            cause.reason,
          ),
        )
      : undefined;
  }
  /* The refusal's recorded reason travels: the operator's log names the write it refused. And the sentence its rule said for
     the caller ("Your role has no grant for …", sayRefusal) is said in place of the fixed one, as a single-tenant member's
     refusal says it (commandErrors.ts): a tenant member's test read "not available to this account" and nothing more. */
  if (error instanceof AppAccessDenied)
    return recordRefusalCause(
      new BusinessCommandExecutionError('forbidden', 'not_applied', undefined, undefined, refusalSaid(error)),
      error,
    );
  if (error instanceof CommandInputError) return new BusinessCommandExecutionError('invalid_input', 'not_applied', error.field);
  return undefined;
}
/** The same classification for the platform realm's commands. */
export const tenantCommandDomain = domain;
/** Capture host options without accepting replacement getters or a forged signal.
 * Handlers get an independently owned native signal, not the mutable input. */
export function captureTenantCommandExecution(input: TenantCommandExecutionOptions) {
  const raw = tenantOptions(input, ['signal', 'requestId', 'entry', 'locale', 'name', 'trial', 'chosenHeader']);
  const trial = captureTenantData(raw.trial);
  if (trial !== undefined && trial !== true) throw new CommandInputError('trial');
  const requestId = captureTenantData(raw.requestId);
  if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId)))
    throw new CommandInputError('requestId');
  const entry = captureTenantData(raw.entry);
  if (entry !== undefined && entry !== 'api' && entry !== 'mcp') throw new CommandInputError('entry');
  // A tag, never a sentence: the executor clamps it to the App's catalogs.
  const locale = captureTenantData(raw.locale);
  const name = captureTenantData(raw.name);
  const chosenHeader = captureTenantData(raw.chosenHeader);
  if (chosenHeader !== undefined && (typeof chosenHeader !== 'string' || chosenHeader.length > 1024))
    throw new CommandInputError('chosenHeader');
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 200 || /\p{Cc}/u.test(name)))
    throw new CommandInputError('name');
  if (locale !== undefined && (typeof locale !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(locale))) throw new CommandInputError('locale');
  const origin = raw.signal as AbortSignal | undefined,
    controller = new AbortController();
  const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
  const add = EventTarget.prototype.addEventListener,
    remove = EventTarget.prototype.removeEventListener;
  const cancel = () => {
    if (origin && aborted.call(origin)) controller.abort();
  };
  let listener: ReturnType<typeof addAbortListener> | undefined;
  if (origin !== undefined) {
    if (isProxy(origin)) throw new CommandInputError('signal');
    try {
      aborted.call(origin);
      // Node's resistant listener uses the public EventTarget methods. Delegate
      // only to native methods on the brand-checked original, never its mutable
      // getters/methods. This bridge stays private and is not a handler signal.
      const target = Object.freeze({
        get aborted() {
          return aborted.call(origin) as boolean;
        },
        addEventListener: (type: string, callback: EventListener, options: AddEventListenerOptions) =>
          add.call(origin, type, callback, options),
        removeEventListener: (type: string, callback: EventListener) => remove.call(origin, type, callback),
      });
      listener = addAbortListener(target as AbortSignal, cancel);
      cancel();
    } catch {
      listener?.[Symbol.dispose]();
      throw new CommandInputError('signal');
    }
  }
  // Node mutates native signal slots during abort; freezing the whole signal
  // would prevent cancellation. Protect only the read used by the executor.
  const signal = controller.signal;
  Object.defineProperty(signal, 'aborted', { get: () => aborted.call(signal) || (!!origin && aborted.call(origin)) });
  return {
    options: {
      signal,
      ...(requestId === undefined ? {} : { requestId }),
      ...(entry === undefined ? {} : { entry: entry as 'api' | 'mcp' }),
      ...(locale === undefined ? {} : { locale }),
      ...(name === undefined ? {} : { name }),
      ...(chosenHeader === undefined ? {} : { chosenHeader }),
      ...(trial === true ? { trial: true as const } : {}),
    },
    close: () => {
      try {
        listener?.[Symbol.dispose]();
      } catch {
        /* Cleanup cannot reclassify a settled transaction. */
      }
    },
  };
}

/** Private authenticated single-source commands. No public tenant enrollment,
 * handler journal access, generic CRUD grant or generic Undo is installed. */
export function createTenantCommands<Request>(options: TenantCommandOptions<Request>) {
  try {
    return createCommands(options);
  } catch (error) {
    // A lookup the App cannot run says why and what is allowed; anything else stays one fixed refusal.
    throw error instanceof CommandLookupRefusal
      ? error
      : new BusinessCommandDefinitionError('The tenant commands could not be configured.');
  }
}
function createCommands<Request>(options: TenantCommandOptions<Request>) {
  const raw = tenantOptions(options, [
    'app',
    'reader',
    'writer',
    'deployment',
    'roles',
    'maxLifetimeMs',
    'verifySession',
    'resolveMembershipRows',
    'resolveRows',
    'authorizeDeletedRecord',
    'now',
    'commands',
  ]);
  const runtime = createTenantRequestRuntime(
    Object.fromEntries(Object.entries(raw).filter(([key]) => key !== 'commands')) as unknown as TenantWriteRuntimeOptions<Request>,
  );
  return Object.freeze({
    ...bindTenantCommands(runtime, raw.commands as TenantCommandOptions<Request>['commands']),
    retire: runtime.retire,
  });
}

/** Internal command authority over the shared genuine request owner; no source
 * acquisition or retirement is exposed alongside the command methods. */
export function bindTenantCommands<Request>(input: TenantRequestRuntime<Request>, commands: TenantCommandOptions<Request>['commands']) {
  const runtime = captureTenantRequestRuntime(input);
  const configured = tenantOptions(commands, ['registry', 'resultReferences', 'captureFlags', 'storedPicks']);
  if (configured.captureFlags !== undefined && (typeof configured.captureFlags !== 'function' || isProxy(configured.captureFlags))) deny();
  if (configured.storedPicks !== undefined && (typeof configured.storedPicks !== 'function' || isProxy(configured.storedPicks))) deny();
  const storedPicks = configured.storedPicks as TenantCommandOptions<Request>['commands']['storedPicks'];
  const captureFlags = configured.captureFlags as TenantCommandOptions<Request>['commands']['captureFlags'];
  if (!configured.registry || typeof configured.registry !== 'object' || isProxy(configured.registry)) deny();
  const registry = defineCommands(
    tenantOptions(configured.registry, Object.keys(Object.getOwnPropertyDescriptors(configured.registry))) as BusinessCommandRegistry,
  );
  const { app, ownership, identity } = runtime;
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
    // A tenant's people are its own rows, keyed by account (appMe.ts lookupTenantPerson): `me` is found by the
    // actor's account, never its email. A people table of another realm, or a shared one, holds nobody here.
    peopleByAccount: !!app.auth?.me && ownership.ownership[app.auth.me.from]?.kind === 'tenant',
  });
  // The App's whole registry pins its references; only a tenant's commands run
  // here. A public-only command (`targets: 'none'`) runs only through public intake
  // (tenantIntake.ts), never in a member's context; a unified `public: true, targets: 'one'`
  // command may also be granted to roles and invoked by authenticated members.
  const isPublicOnly = (command: { public?: true; targets?: string }) => command.public === true && command.targets === 'none';
  for (const command of Object.values(registry)) {
    if (command.realm === 'platform' || isPublicOnly(command)) continue;
    if (command.source !== identity.source.id || command.write.some((table) => ownership.ownership[table]?.kind !== 'tenant')) deny();
  }
  // Decided, may be revisited: a tenant's command looks up global rows and its own tenant's, whatever the App declares.
  assertLookupOwners(app, registry, ownership.ownership);
  const own = (id: string) => {
    if (Object.hasOwn(registry, id) && (registry[id].realm === 'platform' || isPublicOnly(registry[id]))) deny();
  };
  const declarations = tenantOptions(configured.resultReferences, Object.keys(registry));
  if (Object.keys(declarations).length !== Object.keys(registry).length) deny();
  const extractors = new Map(
    Object.entries(declarations).map(([id, value]) => {
      if (typeof value !== 'function' || isProxy(value)) return deny();
      return [id, value as (result: unknown) => readonly CommandResultReference[]] as const;
    }),
  );
  const references = validateBusinessCommandReferences(app, registry, { schema: ownership.schema });
  const operation = async (
    mode: Mode,
    request: Request,
    selectors: readonly string[],
    body: unknown,
    input: TenantCommandExecutionOptions = {},
    guard?: TenantInvocationGuard,
  ): Promise<BusinessCommandStatus | PreparedCommand | CommandAvailabilityResult | StagedFileAnswer | StepProblems> => {
    let commandError: BusinessCommandExecutionError | undefined, context: ReturnType<typeof captureTenantCommandExecution> | undefined;
    let running = mode === 'execute' || mode === 'draft';
    try {
      let captured: unknown;
      try {
        captured = captureTenantData(body);
        context = captureTenantCommandExecution(input);
      } catch {
        throw new BusinessCommandExecutionError('invalid_input', mode === 'prepare' ? 'not_applied' : 'unknown');
      }
      if (context.options.signal.aborted)
        throw new BusinessCommandExecutionError('cancelled', mode === 'prepare' ? 'not_applied' : 'unknown');
      /* An approval's run is the one proposal step that runs a command, and is told what an execute is told. */
      running = mode === 'execute' || mode === 'draft' || (mode === 'proposals' && (captured as { step?: unknown } | null)?.step === 'run');
      return await runtime.run(
        request,
        selectors,
        async (scope) => {
          // A token's command acts under the token's own roles (tenantApiRequest.ts).
          // Its email is the verified session's (scope.who), as a single App's actor carries: what `me` writes
          // beside a text column, and what a stamp needs to know someone proven is signed in (appStamps.ts written).
          // A row-scoped token's scope (api.scopes) is what its commands are told (`actor.scope`); the runtime already narrowed the rows.
          const rowScope = requestScope(request);
          const words = sessionActorWords({ id: scope.principal.accountId, who: scope.who(), name: context!.options.name });
          const memberName = scope.principal.displayName?.trim().replace(/\0/g, '').slice(0, 200) || undefined;
          const accountName = words.name;
          const effectiveName = memberName ?? accountName;
          const actor = captureTenantData({
            id: scope.principal.accountId,
            appId: app.id,
            roles: actingPrincipal(request, scope.principal).roles,
            ...(words.email ? { email: words.email } : {}),
            ...(effectiveName ? { name: effectiveName } : {}),
            ...(accountName ? { accountName } : {}),
            ...(rowScope ? { scope: { name: rowScope.name, key: rowScope.key } } : {}),
          });
          /* This tenant's zone for `today()` and `now()` (readerZone.ts), where `ui.timezone` names a column,
             this member's own locale (`ctx.locale`), and the App-wide choices (`ctx.chosen`): asked together
             on one shared snapshot when any of them reads the database, instead of sequential snapshots. */
          const acting = running;
          const { name: _name, chosenHeader, trial, ...asked } = context!.options;
          // Only an execute is tried: every other step either reads or keeps what it does.
          if (trial && mode !== 'execute') throw new AppAccessDenied();
          /* A token (`entry` is its door) is not a person: it has no stored pick, only what its call named, and a name it
             left out is unset rather than null (api/apiChosen.ts). */
          const token = asked.entry !== undefined;
          const namedZone = acting ? zoneColumn(app.ui) : undefined;
          const wantsZoneDb = namedZone !== undefined && !(scope.tenant && namedZone.resource === 'tenant');
          const namedLocale = acting ? localeColumn(app.ui) : undefined;
          const wantsLocaleDb =
            namedLocale !== undefined &&
            namedLocale.resource !== 'tenant' &&
            !(app.auth?.me?.from === namedLocale.resource && (typeof scope.principal.accountId !== 'string' || !scope.principal.accountId));
          const wantsChosen = Boolean(acting && app.choose && (!token || chosenHeader));
          const dbPreReads = (wantsZoneDb ? 1 : 0) + (wantsLocaleDb ? 1 : 0) + (wantsChosen ? 1 : 0);
          let zone: string | undefined, person: string | undefined, read: Readonly<Record<string, string | number | null>> | undefined;
          if (dbPreReads === 0) {
            if (acting && namedZone) zone = await commandZone(app.ui, () => scope.reads(), scope.tenant);
          } else {
            const runPreReads = () =>
              Promise.all([
                acting && namedZone ? commandZone(app.ui, () => scope.reads(), scope.tenant) : undefined,
                wantsLocaleDb ? scopedLocale(app, scope.principal.accountId, () => scope.reads()) : undefined,
                wantsChosen
                  ? (async () => {
                      const [reader, picks] = await Promise.all([
                        scope.reads(),
                        token
                          ? undefined
                          : storedPicks?.(scope.principal.accountId, scope.principal.tenantId).catch((): Record<string, string> => ({})),
                      ]);
                      return readChosen(app, ownership.schema, reader, chosenHeader, picks);
                    })()
                  : undefined,
              ]);
            [zone, person, read] = await (wantsChosen || dbPreReads > 1 ? scope.together(runPreReads) : runPreReads());
          }
          const named = token && chosenHeader ? new URLSearchParams(chosenHeader) : undefined;
          const chosen = read && named ? Object.fromEntries(Object.entries(read).filter(([name]) => named.has(name))) : read;
          const said = { ...asked, ...(person ? { locale: person } : {}), ...(chosen ? { chosen } : {}) };
          const flags = commandFlagsOnce(async () => {
            await scope.session();
            const captured = await captureFlags?.(scope.principal, request);
            await scope.session();
            return captured;
          });
          try {
            if (mode === 'availability')
              return await collectTenantAvailability({
                checks: parseCommandAvailability(captured),
                ownership,
                scope,
                signal: context!.options.signal,
                requestId: context!.options.requestId,
                captureFlags: flags,
                ...(scope.principal.tenantId === PLATFORM_TENANT_ID ? {} : { tenant: scope.tenant }),
                authorize: (command) => {
                  own(command);
                  const authorization = authorizer.authorize(command, actor);
                  if (!references.has(command)) throw unofferedRefusal(new AppAccessDenied(), command);
                  return authorization;
                },
                extractor: (command) => extractors.get(command)!,
              });
            if (mode === 'prepare') {
              const prepared = parseCommandPrepareRequest(captured, { creating: (id) => authorizer.creates(id) });
              own(prepared.command);
              const authorization = authorizer.authorize(prepared.command, actor);
              if (prepared.commandVersion !== authorization.command.version)
                throw new BusinessCommandExecutionError('command_version_mismatch', 'unknown');
              if (!references.has(prepared.command)) throw unofferedRefusal(new AppAccessDenied(), prepared.command);
              const capturedFlags = await flags();
              return await withPreparedAhead(authorization.command, authorization.catalog, prepared.key, () =>
                scope.commandTransaction(
                  (raw, journal) =>
                    runTenantCommandTransaction(
                      ownership,
                      scope,
                      authorization,
                      raw,
                      journal,
                      extractors.get(prepared.command)!,
                      async (tx) => {
                        if (context!.options.signal.aborted) throw new BusinessCommandExecutionError('cancelled');
                        // A signed-in form's command names no record to check (`targets: 'none'`).
                        if (authorization.command.targets !== 'none') await tx.target(prepared.key);
                        // The revision, and the starting values when the command declares them, in this one transaction.
                        const result = await readPreparedRecord(tx.records, {
                          command: authorization.command,
                          commandId: prepared.command,
                          actor: authorization.actor,
                          key: prepared.key,
                          catalog: authorization.catalog,
                          ...(authorization.people ? { people: authorization.people } : {}),
                          ...(authorization.insertOnly ? { insertOnly: authorization.insertOnly } : {}),
                          // The tenant's shared profile, which an input's `when` and default may read (`tenant.<column>`).
                          ...(scope.principal.tenantId === PLATFORM_TENANT_ID ? {} : { tenant: scope.tenant }),
                          signal: context!.options.signal,
                          flags: capturedFlags,
                        });
                        if (context!.options.signal.aborted) throw new BusinessCommandExecutionError('cancelled');
                        return result;
                      },
                    ),
                  authorization.read,
                  authorization.write,
                ),
              );
            }
            /* A multistep form's step, checked before it is left (commandCheck.ts): the ordinary host's check, asked of
               this member, on the answers alone and the tenant's shared profile; nothing is read or run. */
            if (mode === 'check') {
              const request = (captured && typeof captured === 'object' ? captured : {}) as Record<string, unknown>;
              if (typeof request.command !== 'string') throw new BusinessCommandExecutionError('invalid_input', 'unknown', 'command');
              own(request.command);
              const authorization = authorizer.authorize(request.command, actor);
              if (!references.has(request.command)) throw unofferedRefusal(new AppAccessDenied(), request.command);
              if (request.commandVersion !== authorization.command.version)
                throw new BusinessCommandExecutionError('command_version_mismatch', 'unknown');
              const asked = checkedNames(authorization.command, request.fields);
              if (!asked) throw new BusinessCommandExecutionError('invalid_input', 'unknown', 'fields');
              return {
                problems: checkCommandStep(
                  authorization.command,
                  request.input,
                  asked,
                  undefined,
                  scope.principal.tenantId === PLATFORM_TENANT_ID ? {} : { tenant: scope.tenant },
                ),
              };
            }
            const binding = registerTenantCommandEventBinding(
              runtime,
              Object.freeze<BusinessCommandBinding>({
                scoped: true,
                // A signed-in form's command names no record (`targets: 'none'`): its envelope's key is empty, as on a single App.
                creates: (id: string): boolean => authorizer.creates(id),
                authorize: (id, supplied) => {
                  if (supplied !== actor) return deny();
                  own(id);
                  const authorization = authorizer.authorize(id, actor);
                  const contexts = new WeakMap<WriteTransaction, TenantCommandRecords>();
                  return Object.freeze<AuthorizedBusinessCommand>({
                    ...authorization,
                    ...(zone === undefined ? {} : { timezone: zone, ownZone: zone }),
                    ...(scope.principal.tenantId === PLATFORM_TENANT_ID ? {} : { tenant: scope.tenant, members: scope.members }),
                    transaction: deny,
                    /* No plain transaction here either: what a signed-in draft finds (the person's open draft, its
                       version) and a decision's inputs are read in this command's own fenced transaction, scoped to
                       the tenant's rows, and write nothing (draftHttp.ts, decideReads.ts). */
                    readsInCommand: true,
                    ...(authorization.lookupTables ? { lookup: scopedLookupReader(authorization, () => scope.reads()) } : {}),
                    ...tenantCommandReadAudit(
                      authorization,
                      {
                        app: app.id,
                        tenant: scope.principal.tenantId,
                        actor: scope.principal.accountId,
                        roles: actor.roles,
                        membership: scope.principal.membershipId,
                        ...(actor.scope ? { scope: apiScopeName(actor.scope) } : {}),
                      },
                      identity.source.connection,
                      scope.appendReadAudit,
                    ),
                    receiptOwner: captureTenantData({
                      storeId: identity.storeId,
                      sourceId: identity.source.id,
                      tenantId: scope.principal.tenantId,
                    }),
                    assertTarget: (records: WriteTransaction, key: Readonly<Record<string, string | number>>) =>
                      contexts.get(records)?.target(key) ?? deny(),
                    assertResult: (records: WriteTransaction, key: Readonly<Record<string, string | number>>, result: unknown) =>
                      contexts.get(records)?.result(key, result) ?? deny(),
                    commandTransaction: (run) =>
                      scope.commandTransaction(
                        (raw, journal) =>
                          runTenantCommandTransaction(ownership, scope, authorization, raw, journal, extractors.get(id)!, async (tx) => {
                            contexts.set(tx.records, tx);
                            try {
                              return await run(tx.records, tx.journal!);
                            } finally {
                              contexts.delete(tx.records);
                            }
                          }),
                        authorization.read,
                        authorization.write,
                        authorization.command.elevate?.bypassScope
                          ? authorization.command.elevate.read.map((local) => logicalResource(app, authorization.command.source, local))
                          : undefined,
                      ),
                    refusalTransaction: (run) =>
                      scope.refusalTransaction(
                        (raw, journal) =>
                          runTenantCommandTransaction(ownership, scope, authorization, raw, journal, extractors.get(id)!, async (tx) => {
                            contexts.set(tx.records, tx);
                            try {
                              return await run(tx.records, tx.journal!);
                            } finally {
                              contexts.delete(tx.records);
                            }
                          }),
                        authorization.read,
                        authorization.write,
                      ),
                  });
                },
              }),
            );
            /* A signed-in form saved on every step (draftHttp.ts): the same route as a single App's, on this binding, so
               every step, resume and start-over runs under this member's grant in the tenant's own rows, and the draft
               is found by its owner, this member's row of the tenant's people. */
            if (mode === 'draft')
              return (await runDraftRoute({
                app,
                commands: registry,
                binding,
                actor,
                body: captured,
                execution: { signal: said.signal, requestId: said.requestId, locale: said.locale, chosen: said.chosen },
                flagsFor: (envelope) => authorizedCommandFlags(binding, actor, envelope, flags),
                // One transaction per tenant request: the host reads the step's draft back with a resume (tenantHttp.ts).
                stepSummary: false,
              })) as BusinessCommandStatus;
            /* A proposal, decided or listed under this member's grant in the tenant's own journal rows (proposals.ts):
               one step per request, since this request opens one transaction; the host composes an approval. */
            if (mode === 'proposals')
              return (await runProposalStep({
                step: captured,
                binding,
                actor,
                offered: references,
                unoffered: (command) => unofferedRefusal(new AppAccessDenied(), command),
                execute: async (envelope, proposalId) =>
                  executeBusinessCommand(binding, actor, envelope, {
                    ...said,
                    flags: await authorizedCommandFlags(binding, actor, envelope, flags),
                    proposalId,
                  }),
              })) as BusinessCommandStatus;
            /* A file held for this member's own command (stagedFiles.ts): in the tenant's journal store, under the
               member's grant, for `actor:<account>`. A refusal is the answer, never a thrown denial. */
            if (mode === 'stage') {
              try {
                return await stageCommandFile(binding, actor, captured);
              } catch (error) {
                if (error instanceof StageRefusal) return { refused: { status: error.status, code: error.code, message: error.message } };
                throw error;
              }
            }
            const execution = { ...said, flags: await authorizedCommandFlags(binding, actor, captured, flags) };
            return mode === 'status'
              ? await lookupBusinessCommandStatus(binding, actor, captured, execution)
              : trial
                ? ((await trialBusinessCommand(binding, actor, captured, execution)) as unknown as BusinessCommandStatus)
                : await executeBusinessCommand(binding, actor, captured, execution);
            /* The refusal is kept here because the writer replaces the error on
           its way out with a value-free TenantWriteFailure; the reason it
           carries has to be kept with it for the same reason. */
          } catch (error) {
            commandError = domain(error);
            if (commandError) recordRefusalCause(commandError, refusalCause(error) ?? error);
            throw error;
          }
        },
        narrowTenantInvocation(guard, () => {
          if (context!.options.signal.aborted) throw new BusinessCommandExecutionError('cancelled');
        }),
      );
    } catch (error) {
      /* A member at their count is answered, not failed. The store's refusal fails the transaction it was said in,
         whatever the callback does with it, and arrives here as the cause of the write's own failure. */
      if (mode === 'stage') {
        for (let cause: unknown = error, depth = 0; cause && depth < 8; cause = refusalCause(cause) ?? (cause as Error).cause, depth++) {
          if (cause instanceof StagedFilesFull) {
            const { status, code, message } = stagedFullRefusal(cause);
            return { refused: { status, code, message } };
          }
        }
      }
      /* A membership that no longer holds is the answer, whatever else the
         request met: a refusal, never a database that could not answer
         (tenantRequestRuntime.ts). Its outcome stays unknown for execute and
         status, as every refusal before the receipt is read does: an earlier
         attempt with the same key may have committed. */
      const known = tenantMembershipRefused(error)
        ? recordRefusalCause(new BusinessCommandExecutionError('forbidden', 'unknown'), refusalCause(error) ?? error)
        : (commandError ?? domain(error));
      const unknown =
        mode === 'status' ||
        known?.outcome === 'unknown' ||
        (error instanceof TenantWriteFailure && error.outcome === 'unknown') ||
        (running && !known);
      /* The refusal a caller hears is unchanged, and so is what travels with
         it. What the realm boundary must stop discarding is the reason: a
         replacement error with the original dropped is why an unexplained
         `temporarily_unavailable` could not be chased past this line. The
         recorded cause is symbol-keyed and non-enumerable, readable only by
         an owner holding the reader (commandErrors.ts). */
      // A cancellation replaces the refusal, so it carries neither field nor
      // key: they would describe something this answer is no longer about.
      const cancelled = !!context?.options.signal.aborted;
      if (!cancelled && known instanceof ProposalRefusal) throw known;
      const rebuilt = new BusinessCommandExecutionError(
        cancelled ? 'cancelled' : (known?.code ?? 'temporarily_unavailable'),
        unknown ? 'unknown' : 'not_applied',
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
    }
  };
  return Object.freeze({
    availability: (
      request: Request,
      selectors: readonly string[],
      body: unknown,
      options?: TenantCommandExecutionOptions,
      guard?: TenantInvocationGuard,
    ) => operation('availability', request, selectors, body, options, guard) as Promise<CommandAvailabilityResult>,
    prepare: (
      request: Request,
      selectors: readonly string[],
      body: unknown,
      options?: TenantCommandExecutionOptions,
      guard?: TenantInvocationGuard,
    ) => operation('prepare', request, selectors, body, options, guard) as Promise<PreparedCommand>,
    execute: (
      request: Request,
      selectors: readonly string[],
      body: unknown,
      options?: TenantCommandExecutionOptions,
      guard?: TenantInvocationGuard,
    ) => operation('execute', request, selectors, body, options, guard) as Promise<BusinessCommandResult>,
    status: (
      request: Request,
      selectors: readonly string[],
      body: unknown,
      options?: TenantCommandExecutionOptions,
      guard?: TenantInvocationGuard,
    ) => operation('status', request, selectors, body, options, guard) as Promise<BusinessCommandStatus>,
    /** A multistep form's step checked before it is left: `{ problems }` by path, nothing run. */
    check: (
      request: Request,
      selectors: readonly string[],
      body: unknown,
      options?: TenantCommandExecutionOptions,
      guard?: TenantInvocationGuard,
    ) => operation('check', request, selectors, body, options, guard) as Promise<StepProblems>,
    /** A step, resume, review or start-over of a signed-in saved form (draftHttp.ts): its answer is the route's own. */
    draft: (
      request: Request,
      selectors: readonly string[],
      body: unknown,
      options?: TenantCommandExecutionOptions,
      guard?: TenantInvocationGuard,
    ) => operation('draft', request, selectors, body, options, guard) as Promise<unknown>,
    /** A file held for a signed-in form's command: its id and name, or the refusal's status, code and sentence. */
    stage: (
      request: Request,
      selectors: readonly string[],
      body: unknown,
      options?: TenantCommandExecutionOptions,
      guard?: TenantInvocationGuard,
    ) => operation('stage', request, selectors, body, options, guard) as Promise<StagedFileAnswer>,
    /** One step of a proposal route (proposals.ts `runProposalStep`): the body is the host's step, never the client's. */
    proposals: (
      request: Request,
      selectors: readonly string[],
      body: unknown,
      options?: TenantCommandExecutionOptions,
      guard?: TenantInvocationGuard,
    ) => operation('proposals', request, selectors, body, options, guard) as Promise<unknown>,
  });
}
