/**
 * TypeScript contract definitions for business commands: actors, contexts,
 * command definitions, registered command shapes, middleware interfaces, and
 * output inference helpers. Split from `businessCommands.ts` so runtime
 * registration and validation stay compact while preserving all public types.
 */
import type { TenantValue } from '@mistriwork/engine/shared/queryOperands.js';
import type { WriteTransaction } from '@mistriwork/engine/adapters/adapter.js';
import type { AppCommandField, CommandInitialOf, CommandInput, CommandInputOf } from '../../shared/command.js';
import type { DraftRule } from '../../shared/commandDraft.js';
import type { BusinessEventPick, BusinessEventProjection } from './businessEvents.js';
import type { CommandEffect } from './commandEffects.js';
import type { CommandSource, CommandTables, CteRunner, LocalName, ReadTable, RowOf, SourceTables, UntypedRow } from './commandDb.js';
import type { LookupSources, LookupTable } from './commandLookup.js';
import type { IntegrationCalls, IntegrationCallsOf, IntegrationUses } from '../integrations/integrationModule.js';
import type { SavedDraftContext } from '../forms/savedForms.js';
import type { CommandFile } from '../../../schema/command.js';
import type { Shape } from './commandShapes.js';
import type { CommandFlagGate, CommandFlags } from './commandFlags.js';
import type { CommandHandlerDoor } from './commandTrack.js';
import type { BusinessCommandExecutionError } from './commandErrors.js';

/**
 * A Standard Schema (standardschema.dev): what valibot, zod and arktype
 * implement, and what `validate` may be instead of a function. mistri
 * depends on none of them; an author who wants one brings it.
 */
export interface StandardSchema<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output };
  };
}
export type StandardResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly { readonly message: string; readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] }[] };

/* Written as a method, so its parameter is bivariant: a command over
   particular fields is still a registered command over any. */
type ValidateFunction<I extends CommandInput, Input> = {
  check(input: CommandInputOf<I>, context: BusinessCommandValidationContext): Input | void;
}['check'];
/** A command's own rules over its parsed input: a synchronous function, or a Standard Schema. */
type CommandValidate<I extends CommandInput, Input> = ValidateFunction<I, Input> | StandardSchema<CommandInputOf<I>, Input>;

/** What a command's `validate` knows beside the parsed input: who asked, and which command. */
export interface BusinessCommandValidationContext {
  readonly actor: BusinessCommandActor;
  readonly commandId: string;
  readonly version: number;
}

export interface BusinessCommandActor {
  readonly id: string;
  readonly appId: string;
  readonly roles: readonly string[];
  /**
   * The signed-in account's email, as its verified session says — the value
   * `me` means beside a text column and the one the change history records —
   * so a handler can write who acted (`moved_by: actor.email`) or the row a
   * person is (`auth.me`). Set by the server from the session, never from a
   * request body; absent for a public or service principal, and for an
   * account the session names no email for.
   */
  readonly email?: string;
  /**
   * The actor's display name for this context: in a tenant App, the admin-controlled
   * tenant membership display name when set, falling back to the signed-in account's
   * own display name from the verified session.
   */
  readonly name?: string;
  /**
   * The signed-in account's own self-managed display name from the verified session,
   * when it has one. In a tenant App where the membership sets an admin-controlled
   * display name, `actor.name` carries the membership display name while
   * `actor.accountName` preserves the account's own name.
   */
  readonly accountName?: string;
  /**
   * Absent for a signed-in user. `'public'`: whoever submits a public form,
   * signed out or not, with no roles and no session, running only a command
   * marked `public`. `'service'`: a principal the server's jobs module
   * declares, id `service:<name>`, holding the role names it declares; it
   * runs a job's command, never a public one, and a role granting generic
   * writes or operations is refused for it. `'link'`: whoever holds a
   * capability link (shared/appLinks.ts), id `link:<link id>`, with no roles;
   * it runs only the commands the link declares, on the one record it was
   * minted for, and reads only the columns it shows.
   */
  readonly kind?: 'public' | 'service' | 'link';
  /** The capability link a link principal holds: its id, name, resource and the record's key (commandKeyText). */
  readonly link?: Readonly<{ id: string; name: string; resource: string; key: string }>;
  /** The public form the public principal came through; its id is `public:<form>`. */
  readonly form?: string;
  /**
   * The row scope an App API token carries (`api.scopes`, `$scope`, `--scope`):
   * the declared scope's name and the key of the one row it is narrowed to.
   * Set by the server from the token, never from a request; absent for an
   * unscoped token and for every session. The command already reads and
   * writes only inside it.
   */
  readonly scope?: Readonly<{ name: string; key: string }>;
  /**
   * Whether this principal is a lender's operator inside a dealer, under an
   * audited support session. Orthogonal to `kind`, not one of its values: such
   * an operator is a signed-in user holding one of the dealer's own roles, and
   * the create-path rules that read `kind` are about public and service
   * principals, not about this.
   *
   * It is set by the runtime that admitted the session, from support evidence
   * the support owner minted, exactly as `kind: 'service'` is set by the jobs
   * runtime — never from anything a request carries. Its only effect is that a
   * command declaring `support: 'refuse'` will not run for it.
   */
  readonly support?: true;
}

/** What every handler context holds, whatever the command's shape. */
interface CommandContextBase {
  readonly flags: CommandFlags;
  readonly actor: BusinessCommandActor;
  readonly requestId: string;
  readonly commandId: string;
  readonly version: number;
  readonly source: string;
  readonly signal: AbortSignal;
  readonly now: () => Date;
}

/**
 * A handler's context, untyped: the shape a helper outside a definition can
 * name. A definition's own `handle` receives the typed twin — its `db` holds
 * exactly its footprint's tables, and `record` or `records` is present
 * exactly when the command names a record.
 */
export interface BusinessCommandContext extends CommandContextBase {
  /**
   * Which door the request came through, as the server knows it: `ui` (an
   * action, a form, an import or a public form), `api`, `mcp`, `job` or
   * `workflow`. Never read from the request.
   */
  readonly door: CommandHandlerDoor;
  /** The day `now()` falls on in `timezone`, as `YYYY-MM-DD`: the day a DATE column's `today` stamp writes, so a
      handler's day and a stamp's agree wherever the server runs. */
  readonly today: () => string;
  /** The IANA zone `today()` counts in: a tenant App's running tenant's own (`ui.timezone: { column }`), else the
      App's `ui.timezone`, else `UTC`. For code that says a moment to a person, as a reminder's text does. */
  readonly timezone: string;
  /** The BCP 47 tag the person who asked is served in — `es-US` — always one of the App's catalogs (its region kept),
      else the App's own `ui.locale`: a signed-in person's row (else their pick in this browser), a public form's
      visitor's pick or browser, a job's or an inbound message's tenant, else the App's. Resolved by the server,
      never read from the input. `refuse(msg('…'))` is said in it. */
  readonly locale: string;
  /**
   * The App's `choose`, by name: the key of the row the person picked in the shell (the site they work at), read
   * again under their grants for this request; undefined where nothing is chosen. A job, a workflow step and an API
   * or App MCP call run with nothing chosen (`{}`): no person is at a desk, and the pick is the person's, so a
   * handler that needs a site takes it as input. A `where` text can say `chosen.<name>` as well.
   */
  readonly chosen: Readonly<Record<string, string | number | undefined>>;
  readonly db: Readonly<Record<string, ReadTable<UntypedRow>>>;
  /** Execute a scoped multi-stage SQL CTE (`WITH ... AS (...) SELECT ...`) over declared tables. */
  readonly cte: CteRunner;
  /** The target, read and checked in this transaction: a one-target command that names a record. */
  readonly record?: UntypedRow;
  /** Every target, in request order: a `targets: 'many'` command. */
  readonly records?: readonly UntypedRow[];
  /** The raw transaction under the same footprint, audit and cancellation: the escape hatch. */
  readonly tx: WriteTransaction;
  /** The next number of the App's sequence `name` — `nextNumber('lead', { per: dealer_id, start: 1001 })` —
   * taken in this transaction: never the same twice, spent only if the command commits, gaps possible.
   * Counted per `per` and, in a tenant App, per tenant; it reads no rows, so a row policy does not hide the count.
   * `after` is the highest number rows already hold (a seed's, an import's): the number taken is past it too. */
  readonly nextNumber: CommandNextNumber;
  /**
   * Mints a capability link to the record this command runs on, as its resource declares it (`links.<name>`), in this
   * transaction: kept if the command commits. Answers a reference that reads `mistri-link:<id>.<seal>` wherever it is
   * stored — a receipt, an effect's body — and becomes the link's URL only in the command's HTTP answer and when an
   * effect is delivered. A one-target command on an existing record, run by a person or a service, mints one; any
   * other refuses.
   */
  readonly link: CommandLinkMint;
  /** Revokes this record's live links of one declared name, or of every name: the count revoked. */
  readonly revokeLinks: CommandLinkRevoke;
  /**
   * A link to one of the App's public views — a public form, a public page, a list the public grant reads — by its
   * view key, as the client's `publicLink(view)` makes one. Answers a reference that reads `mistri-public:<view>.<seal>`
   * wherever it is stored and becomes the view's URL where a capability link does: the command's HTTP answer and an
   * effect's delivery. In a tenant App the URL is the tenant's, carrying its public address (its intake address, for
   * a form) as that address stands when it is delivered; in an App that is not a tenant App, it is under the address
   * the server was started on. Where no address is known (no server) an answer keeps the reference and an effect's
   * delivery fails, as a capability link's does. A view that is not public refuses, naming it.
   */
  readonly publicLink: CommandPublicLink;
  /** The deployment's configured public origin (`MISTRI_PUBLIC_URL`, normalized without trailing slash), when configured. */
  readonly publicOrigin?: string;
  /** What `lookup` returned, when the command looks up. */
  readonly lookup?: unknown;
  /**
   * A tenant App's public form only: where this submission lands, decided by
   * the server from the intake address the visitor's link carried. `'tenant'`
   * when it names one active tenant — insert that tenant's rows, the owner
   * injected — and `'platform'` otherwise, for the platform's triage — its own
   * rows only. Absent on every other command. Answer both alike: the visitor
   * must not be able to tell them apart.
   */
  readonly intake?: 'tenant' | 'platform';
  /**
   * A tenant App's signed-in command, and a public submission that landed with a tenant (`intake: 'tenant'`): the
   * columns of this tenant's profile row the App shares with its members (`auth.tenancy.shared`), read once for the
   * request — `tenant.country`, `tenant.plan` — and null where the row has none. A public handler picks its reply's
   * `message` by it among the literals its output declares. Absent off a tenant App, on the platform realm and in the
   * platform's triage, where no one tenant is meant.
   */
  readonly tenant?: Readonly<Record<string, TenantValue>>;
  /**
   * In a tenant App, the identifier of the tenant this command runs in — matching `lookup`'s `tenantId` (the signed-in
   * member's tenant, the job's tenant, or a placed public form's destination tenant). Absent off a tenant App, on the
   * platform realm, and in platform triage.
   */
  readonly tenantId?: string;
  /** A placed public form's admitted destination, captured by its source owner.
   * This is not native tenant membership and carries no binding or anchors. */
  readonly placement?: Readonly<{ tenantId: string }>;
  /**
   * A step of a public form saved on every step (a step that runs its own command), and its
   * submit: the application this request runs in. On the first step `start`
   * holds the columns the root row is inserted with — spread them into it —
   * and `root` is null; on every later step and the submit `root` is the root
   * row's key, which the server found from the applicant's cookie. Every read
   * and write is fenced to that one application: the root by its key, the
   * tables that reference it by their link (filled in on insert). Absent on
   * every other command.
   */
  readonly draft?: SavedDraftContext;
  /**
   * Files the platform received for this run and hands to it beside the input
   * — an inbound email's attachments (the jobs module's `mail.receive`), or a
   * delivery's `files` at a `defineInbound({ files })` endpoint — each checked
   * against the file resource it names. Store one with
   * `db.<file resource>.insertFile(file, values)`. Absent on every other run.
   */
  readonly files?: readonly CommandFile[];
}

/** What `initial` reads through: the target at the revision prepare reads, and reads only. A signed-in form's
    command (`targets: 'none'`) has no `record`. */
export interface BusinessCommandInitialContext extends CommandContextBase {
  readonly db: Readonly<Record<string, ReadTable<UntypedRow>>>;
  readonly record?: UntypedRow;
  readonly tx: Pick<WriteTransaction, 'query' | 'count'>;
}

/** Read-only, bounded batch eligibility. No input, writes or raw transaction.
 * Provisional host integration: declaring this alone does not filter UI yet. */
export interface BusinessCommandAvailabilityContext extends CommandContextBase {
  readonly db: Readonly<Record<string, ReadTable<UntypedRow>>>;
  readonly records: readonly UntypedRow[];
}

/** What a lookup reads of the files its form attached (stagedFiles.ts readHeldFile). */
interface LookupFiles {
  /**
   * The file this held id names, where the command's input names it in a `field.files` or `field.signature`, read
   * and left held, so the handler is handed it as it would have been: a lookup can send it to a model before the
   * transaction opens. An id the input does not name, or one not held for this sender — another visitor's, one used
   * already, one past its day — refuses at its field, as the handler's take would.
   */
  read(id: string): Promise<CommandFile>;
}

/**
 * What `lookup` reads through, before the transaction opens: the declared
 * sources' tables, read only, and the target as it stood then. The handler's
 * `record` is read again inside the transaction, at the form's revision.
 */
export interface BusinessCommandLookupContext extends CommandContextBase {
  /** As the handler's (BusinessCommandContext `locale`). */
  readonly locale: string;
  readonly sources: LookupSources;
  readonly files: LookupFiles;
  /** The integrations the command declares, each action a function of its input. */
  readonly integrations: IntegrationCalls;
  /**
   * In a tenant App, the tenant this command runs in: the person's own, the one a public form's link placed it in,
   * or the one a job runs for. Known before the transaction opens, so work for that tenant (an outside service
   * keyed by it) happens here rather than holding the writer in the handler. Absent off a tenant App.
   */
  readonly tenant?: string;
  /** In a tenant App, the identifier of the tenant this command runs in, consistent with `handle`'s `tenantId`. */
  readonly tenantId?: string;
  /** The deployment's configured public origin (`MISTRI_PUBLIC_URL`, normalized without trailing slash), when configured. */
  readonly publicOrigin?: string;
  readonly record?: UntypedRow;
  readonly records?: readonly UntypedRow[];
}

/** A public command defaults to naming no record (`targets: 'none'`), unless it declares `targets: 'one'`. */
type Names<Many, Pub> = [Pub] extends [true] ? ([Many] extends ['one'] ? 'one' : 'none') : Many;
type RecordPart<Row, Many> = [Many] extends ['none']
  ? object
  : [Many] extends ['many']
    ? { readonly records: readonly Row[] }
    : { readonly record: Row };
export type Tables<Src, Target extends string> = SourceTables<Src, Target>;
type Reads<Target extends string, Read extends readonly string[], Write extends readonly string[]> =
  | LocalName<Target>
  | Read[number]
  | Write[number];
type Writes<Target extends string, Write extends readonly string[]> = LocalName<Target> | Write[number];

/** A minted capability link: see BusinessCommandContext.link. Its JSON and text are `mistri-link:<id>.<seal>`. */
interface CommandLinkRef {
  readonly id: string;
  toJSON(): string;
  toString(): string;
}
type CommandLinkMint = (name: string) => Promise<CommandLinkRef>;
/** A public view's link: see BusinessCommandContext.publicLink. Its JSON and text are `mistri-public:<view>.<seal>`. */
interface CommandPublicLinkRef {
  readonly view: string;
  toJSON(): string;
  toString(): string;
}
type CommandPublicLink = (view: string) => CommandPublicLinkRef;
type CommandLinkRevoke = (name?: string) => Promise<number>;

/** A handler's sequence: see BusinessCommandContext.nextNumber. */
type CommandNextNumber = (
  name: string,
  options?: { readonly per?: string | number; readonly start?: number; readonly after?: number | null },
) => Promise<number>;

/** A definition's handler context, typed by its source, target and footprint. */
type CommandHandlerContext<
  Src,
  Target extends string,
  Read extends readonly string[],
  Write extends readonly string[],
  Many,
  Lookup,
  Pub = undefined,
> = CommandContextBase & {
  readonly door: CommandHandlerDoor;
  readonly today: BusinessCommandContext['today'];
  readonly timezone: BusinessCommandContext['timezone'];
  readonly locale: BusinessCommandContext['locale'];
  readonly chosen: BusinessCommandContext['chosen'];
  readonly db: CommandTables<Tables<Src, Target>, Reads<Target, Read, Write>, Writes<Target, Write>>;
  /** Execute a scoped multi-stage SQL CTE (`WITH ... AS (...) SELECT ...`) over declared tables. */
  readonly cte: CteRunner;
  readonly tx: WriteTransaction;
  readonly nextNumber: CommandNextNumber;
  readonly link: CommandLinkMint;
  readonly revokeLinks: CommandLinkRevoke;
  readonly publicLink: CommandPublicLink;
  readonly publicOrigin?: string;
  readonly intake?: BusinessCommandContext['intake'];
  readonly tenant?: BusinessCommandContext['tenant'];
  readonly tenantId?: BusinessCommandContext['tenantId'];
  readonly placement?: BusinessCommandContext['placement'];
  readonly draft?: SavedDraftContext;
  readonly files?: BusinessCommandContext['files'];
  readonly lookup: Lookup;
  /** Result of the command's pre-transaction `prepare` (or `lookup`) hook, frozen before the DB transaction opens. */
  readonly prepared: Lookup;
} & RecordPart<RowOf<Src, Target>, Names<Many, Pub>>;

type LookupRowOf<Src, SourceName extends string, TableName extends string> =
  Src extends CommandSource<infer R>
    ? unknown extends R
      ? UntypedRow
      : `${SourceName}.${TableName}` extends keyof R
        ? R[`${SourceName}.${TableName}`]
        : TableName extends keyof R
          ? R[TableName]
          : UntypedRow
    : UntypedRow;

type LookupSourcesOf<Src, Declared extends Readonly<Record<string, readonly string[]>>> = string extends keyof Declared
  ? LookupSources
  : {
      readonly [S in keyof Declared & string]: Declared[S] extends readonly (infer T extends string)[]
        ? { readonly [Table in T]: LookupTable<LookupRowOf<Src, S, Table>> }
        : Readonly<Record<string, LookupTable<UntypedRow>>>;
    };

/** A definition's `lookup` context: the declared sources, and the target as it stood before the transaction. */
type CommandLookupContext<
  Src,
  Target extends string,
  Many,
  Pub = undefined,
  Uses = object,
  DeclaredSources extends Readonly<Record<string, readonly string[]>> = Readonly<Record<string, readonly string[]>>,
> = CommandContextBase & {
  readonly locale: BusinessCommandContext['locale'];
  readonly sources: LookupSourcesOf<Src, DeclaredSources>;
  /** `files.read(id)`: a file the input names by its held id, read and left held for the handler. */
  readonly files: LookupFiles;
  /** `integrations.<name>.<action>(input)`: one recorded, idempotent call, typed by the package's action. */
  readonly integrations: IntegrationCallsOf<Uses>;
  /** In a tenant App, the tenant this command runs in, known before the transaction; absent off a tenant App. */
  readonly tenant?: string;
  /** In a tenant App, the identifier of the tenant this command runs in, consistent with `handle`'s `tenantId`. */
  readonly tenantId?: string;
  /** The deployment's configured public origin (`MISTRI_PUBLIC_URL`, normalized without trailing slash), when configured. */
  readonly publicOrigin?: string;
} & RecordPart<RowOf<Src, Target>, Names<Many, Pub>>;

/** A definition's `initial` context: every footprint table read-only, and the target — none for a form's command. */
type CommandInitialContext<
  Src,
  Target extends string,
  Read extends readonly string[],
  Write extends readonly string[],
  Many = 'one',
> = CommandContextBase & {
  readonly db: CommandTables<Tables<Src, Target>, Reads<Target, Read, Write>, never>;
  readonly tx: Pick<WriteTransaction, 'query' | 'count'>;
} & RecordPart<RowOf<Src, Target>, Many>;

type CommandAvailabilityContext<
  Src,
  Target extends string,
  Read extends readonly string[],
  Write extends readonly string[],
> = CommandContextBase & {
  readonly db: CommandTables<Tables<Src, Target>, Reads<Target, Read, Write>, never>;
  readonly records: readonly RowOf<Src, Target>[];
};

/* A key an `initial` sets to undefined: a key with no value is left out (`...(bin === undefined ? {} : { bin })`),
   since a prefill of undefined is no value the form can hold and is refused when it is served. An optional key
   (`-?` drops the undefined its `?` adds) is fine; a key whose value may itself be undefined is not. */
type Present<T> = { [K in keyof T]-?: T[K] };
type UndefinedKeys<T> = T extends readonly (infer E)[]
  ? UndefinedKeys<E>
  : T extends object
    ? string extends keyof T
      ? never
      : { [K in keyof T]-?: undefined extends Present<T>[K] ? K : UndefinedKeys<Present<T>[K]> }[keyof T]
    : never;
export type InitialSaysValues<Init> = [UndefinedKeys<Init>] extends [never]
  ? unknown
  : { initial: `An initial value is a value: leave "${UndefinedKeys<Init> & string}" out rather than set it to undefined.` };

/**
 * What `defineCommand` takes: the whole command, in the server-only module.
 * Its name is its key in `defineCommands`, which is how the App names it;
 * there is no version to write — authority.lock keeps each contract's, and
 * `mistri check --bump <name>` moves it when a published contract breaks.
 */
export interface CommandDefinition<
  I extends CommandInput,
  Output,
  Input,
  Src,
  Target extends string,
  Read extends readonly string[],
  Write extends readonly string[],
  Many extends 'one' | 'many' | 'none' | undefined,
  Lookup = undefined,
  Init extends CommandInitialOf<I> = CommandInitialOf<I>,
  Pub extends true | undefined = undefined,
  Uses extends IntegrationUses = {},
  DeclaredSources extends Readonly<Record<string, readonly string[]>> = Readonly<Record<string, readonly string[]>>,
> {
  /** A `defineSource` handle, or the source's name (untyped). */
  readonly source: Src;
  /** The table it acts on — or, naming no record (`targets: 'none'`), the one it creates rows in. Source-local, or
      qualified with its own source. */
  readonly target: Target;
  /** How many existing records one request names: `'one'` (the default) is read into `record` and checked at the
      revision the form read; `'many'`, a queue's selection, into `records`; `'none'`, a form's command, names none. */
  readonly targets?: Many;
  /** Tables read beyond the target and what is written. */
  readonly read?: Read;
  /** Tables written beyond the target. The target is always read and written. */
  readonly write?: Write;
  /** `true`: the command only adds rows beside its target (a note, a comment, an attachment) and has nothing of the
      target's to overwrite. It is then refused as `stale_record` at its first write to the target, if it makes one and
      the record moved since the request read it, not before the handler, so a record other people keep editing still
      takes the note. Needs a table in `write` beyond the target. Left out, every command is refused up front, as
      before. */
  readonly appendOnly?: true;
  /** Do not enqueue this command in the browser for later replay. */
  readonly offline?: 'reject';
  /** The tables a refusal may still write: `refused: { writes: ['attempt'] }`. A handler that refuses with
      `refuse(code, { keep: async (db) => db.attempt.insert(…) })` has its own writes rolled back, then `keep` runs
      in a fresh transaction under the same person, and the refusal is answered once that commits: a failed sign-in
      attempt counted, a lockout set. Only these tables, only insert and update. */
  readonly refused?: { readonly writes: readonly NoInfer<LocalName<Target> | Write[number]>[] };
  /** Tables of `read` the handler reads under the command's own authority, not the caller's:
      `elevate: { read: ['rate_card'] }`. A role granted the command need not read them; what the handler
      reads there reaches the caller only as the declared output. It may also name a table the command writes (and the
      role cannot read): the handler reads that log's earlier lines, and the role still only adds rows there.
      `mistri check --design` lists each one. */
  readonly elevate?: {
    readonly read: readonly NoInfer<Read[number] | Write[number]>[];
    /** Explicitly opt-in, read-only bypass of row-scoped (`$scope`) API token narrowing for tenant-wide invariant checks. */
    readonly bypassScope?: boolean;
  };
  /** The App's sources, and the resources of each, that `lookup` reads before the transaction: `{ valuations: ['estimate'] }`. */
  readonly sources?: DeclaredSources;
  /** The integrations `lookup` calls, and the actions of each: `{ fakepay: ['charge'] }`. Each call carries an
      idempotency key and is recorded; a replay of the request is answered from the record, never by the provider. */
  readonly integrations?: Uses;
  /** The input, fields keyed by name, `field.*` from @mistriwork/mistri/commands: what the form asks and the handler reads.
      Left out, the command asks nothing. */
  readonly input?: I;
  /** What must hold of the target, or it is `ineligible_state`, in the query language: `'status = open and owner_id = me'`. The
      App's buttons for the command carry it, so a selection is prepared against the same condition. */
  readonly when?: string;
  /** Conditions over the whole draft, each said at the first field it names when it does not hold, judged in the form
      as someone types, at each step's check and as the command runs, after the input's own rules and before
      `validate`: `rules: [{ must: 'confirm_email = email', message: 'The email addresses do not match.' }]`. */
  readonly rules?: readonly { readonly must: string; readonly when?: string; readonly message: string }[];
  /** A feature condition, additional to all ordinary command and row permissions. */
  readonly enabledBy?: CommandFlagGate;
  /** What its form and button are called, where the name said as words is not it (`reschedule` is "Reschedule"): the
      same `label` an action and a view carry. A public command's returned `message` is what its visitor is told. */
  readonly label?: string;
  /**
   * The rule the declaration cannot state, over the parsed input, before any
   * transaction: a synchronous function (`refuse('invalid_input', 'field')`,
   * or return the input to run with), or a Standard Schema.
   */
  readonly validate?: CommandValidate<I, Input>;
  /** Starting values for the form: over the record, read at the revision prepare serves; or, for a signed-in
      form's command (`targets: 'none'`), over no record. */
  initial?(context: CommandInitialContext<Src, Target, Read, Write, Names<Many, Pub>>): Init | Promise<Init>;
  /** Optional read-only eligibility per record, in order. Host integration is
   * provisional; handlers must retain their authorization checks. */
  availability?(context: CommandAvailabilityContext<Src, Target, Read, Write>): readonly boolean[] | Promise<readonly boolean[]>;
  /**
   * Reads `sources` (when it names any: a lookup that reads none declares
   * none) after `validate`, before the transaction opens; what it
   * returns (JSON, at most 64 KiB) reaches `handle` as `lookup`. A failure
   * refuses a first attempt, temporarily_unavailable; a replay still answers.
   */
  lookup?(context: CommandLookupContext<Src, Target, Many, Pub, Uses, DeclaredSources>, input: Input): Lookup | Promise<Lookup>;
  /**
   * Two-phase non-transactional hook: runs BEFORE the database write transaction
   * opens (ideal for LLM calls, MCP/ACP turns, or Git worktree commands) so the
   * SQLite/PostgreSQL write lock is never held across slow I/O. Its JSON result
   * (up to 512 KiB) is frozen and handed to `handle` as `context.prepared`.
   */
  prepare?(context: CommandLookupContext<Src, Target, Many, Pub, Uses, DeclaredSources>, input: Input): Lookup | Promise<Lookup>;
  /** The result's shape: the handler's return type, checked before commit and before a replay.
      Omitted, the handler returns nothing and the receipt keeps an empty body. */
  readonly output?: Shape<Output>;
  /** Named facts projected only from validated, authorized fresh output. */
  readonly events?: Readonly<Record<string, BusinessEventProjection<NoInfer<Output>> | BusinessEventPick<NoInfer<Output>>>>;
  /** What to ask of other systems once the command commits, by name: `post(webhook, project)`. A post's projection
      may read rows through `{ db }`, the command's db, read-only. */
  readonly effects?: Readonly<
    Record<string, CommandEffect<NoInfer<Output>, CommandTables<Tables<Src, Target>, Reads<Target, Read, Write>, never>>>
  >;
  readonly public?: Pub;
  readonly realm?: 'tenant' | 'platform';
  /** A platform command acting in one tenant: the input field that names it (`tenant: 'customer_id'`). Its handler
      writes that tenant's rows as a member's would, owner placed for it, and the platform's own rows; nothing of any
      other tenant's. The field is a required text or reference field, asked whatever the record says. */
  readonly tenant?: keyof I & string;
  readonly audit?: BusinessCommandAudit;
  /** Every read the handler makes sees the database as of one moment, so a total and the rows behind it agree while
      others write (PostgreSQL REPEATABLE READ; SQLite's writer is one snapshot already). A row that moved after the
      snapshot and is then written is refused as `stale_record`, which a job or workflow retries. */
  readonly snapshot?: true;
  /** The most rows the command may change for one target, and the most `insertMany` or `updateWhere` takes in one call.
      Absent, 4,096 changes per target and 1,000 rows per call; at most 16,384. The audit's 4 MiB bound stays. */
  readonly maxChanges?: number;
  /** What the command keeps: `none`, `receipts` or `audit`; overrides the App's `track`. See BusinessCommand. */
  readonly track?: 'none' | 'receipts' | 'audit';
  readonly support?: 'refuse';
  /** `'ai'`: a call made by no person (the assistant, a job, a decision, a flow) becomes a proposal a person approves
      before it runs (proposals.ts); a person running the command runs it at once. */
  readonly approval?: 'ai';
  /** Arbitrary frozen metadata attached to the command (e.g., opt-out flags inspected by `defineCommands(registry, { wrap })` middleware). */
  readonly meta?: Readonly<Record<string, unknown>>;
  handle(
    context: CommandHandlerContext<Src, Target, Read, Write, Many, Lookup, Pub>,
    input: Input,
  ): Loose<NoInfer<Output>> | Promise<Loose<NoInfer<Output>>>;
}

/* What a handler's return is checked against: the output's shape with each
   literal loosened to its primitive. The output type is the shape's alone
   (NoInfer), and TypeScript types a returned `'Lead converted.'` as string
   before it knows that shape, so the exact literal is the shape's to check,
   at run time, as it checks every value. A free text output (`text()`, typed
   string) also takes a link reference: the answer renders it to its URL where
   it reaches a person, so a handler returns `link(...)` or `publicLink(...)`
   as it is. A literal output (a choice) does not: no URL is one of its words. */
type Loose<T> = T extends string
  ? string extends T
    ? string | CommandLinkRef | CommandPublicLinkRef
    : string
  : T extends number
    ? number
    : T extends boolean
      ? boolean
      : T extends readonly (infer Item)[]
        ? Loose<Item>[]
        : T extends object
          ? { [K in keyof T]: Loose<T[K]> }
          : T;

/** A registered command, as the executor and the authorizer read it. */
export interface BusinessCommand<Input, Output, I extends CommandInput = CommandInput> {
  /** The contract's version: 1, or authority.lock's once a breaking change was bumped. Keys receipts, jobs and API routes. */
  readonly version: number;
  readonly source: string;
  /** Source-local. */
  readonly target: string;
  /** The whole footprint, the target first. */
  readonly read: readonly string[];
  /** The whole written footprint, the target first. */
  readonly write: readonly string[];
  /** Tables of `read` read under the command's own authority, not the caller's (CommandDefinition.elevate). */
  readonly elevate?: { readonly read: readonly string[]; readonly bypassScope?: true };
  /** The input declaration, the only one: the App is served it. */
  readonly input: I;
  /** The declaration parsed into its field list: what the server reads a request by, and what the browser draws. */
  readonly fields: readonly AppCommandField[];
  readonly when?: string;
  /** Rules over the whole draft, judged after the input's own and before `validate` (CommandRule). */
  readonly rules?: readonly DraftRule[];
  readonly enabledBy?: CommandFlagGate;
  readonly label?: string;
  readonly validate?: CommandValidate<I, Input>;
  initial?(context: BusinessCommandInitialContext): CommandInitialOf<I> | Promise<CommandInitialOf<I>>;
  availability?(context: BusinessCommandAvailabilityContext): readonly boolean[] | Promise<readonly boolean[]>;
  readonly output: Shape<Output>;
  readonly events?: Readonly<Record<string, BusinessEventProjection<NoInfer<Output>> | BusinessEventPick<NoInfer<Output>>>>;
  /** Posted to their webhooks once the command commits; recorded as the platform's `effect.<name>` events. */
  readonly effects?: Readonly<Record<string, CommandEffect<Output>>>;
  /** What `lookup` reads, by source. */
  readonly sources?: Readonly<Record<string, readonly string[]>>;
  /** What `lookup` calls, by integration. */
  readonly integrations?: Readonly<Record<string, readonly string[]>>;
  lookup?(context: BusinessCommandLookupContext, input: Input): unknown;
  prepare?(context: BusinessCommandLookupContext, input: Input): unknown;
  /**
   * Runnable by a public principal through an App's public form, and by nothing
   * else: a public command may not be granted to a role. It names no existing
   * row (it implies `targets: 'none'`) and reads only within its own footprint.
   */
  readonly public?: true;
  /**
   * `'many'` accepts an ordered list of keys in one request and hands the
   * handler `records`; the whole list commits or nothing does. Neither a
   * public nor an event-emitting command may be `'many'` yet. `'none'` names
   * no record: a form's command, public or signed in.
   */
  readonly targets?: 'one' | 'many' | 'none';
  /**
   * The realm the command runs in: a tenant's (the default), or the platform
   * realm's (`auth.tenancy.platform`). A platform command writes platform rows
   * and updates a tenant's, across tenants; it never inserts or deletes a
   * tenant's row, never sets an owner, and is neither public nor
   * event-emitting — unless it names one tenant to act in (`tenant`).
   */
  readonly realm?: 'tenant' | 'platform';
  /**
   * A platform command that acts in one tenant names the input field that
   * says which. The runtime reads that tenant's row, active, before the
   * transaction and fences it there; the handler then inserts, updates and
   * removes that tenant's rows as a member's command would, owner placed for
   * it, beside the platform's own rows, and no other tenant's row is in its
   * scope. The receipt is the platform member's; every audit row names the
   * tenant (or the platform, for a platform row).
   */
  readonly tenant?: keyof I & string;
  /**
   * What the command audit keeps of each write's before and after image.
   * `redact: 'values'` keeps every operation, resource, record key and column
   * name and replaces each value with {@link AUDIT_REDACTED}; a list of column
   * names replaces only those columns' values, in every resource the command
   * writes. Record keys are identity and are always kept. Omitted, the audit
   * keeps full values — except on a `public` command, whose default is
   * `'values'`. Receipts, replay and the idempotency fingerprint are
   * unaffected, so changing it is not a breaking change.
   */
  readonly audit?: BusinessCommandAudit;
  /**
   * What running the command keeps, beyond its own writes:
   * - `none`: nothing. A retry after a lost answer runs it again.
   * - `receipts`: a receipt per request, so a retry with the same
   *   idempotency key is answered by the first run instead of a second one.
   * - `audit`: the receipt and every change the command made, before and
   *   after (as `audit` redacts it).
   * Overrides the App's `track`; absent, the App's, else `none`. A command
   * reached through a door that retries — the App API, MCP, a job, a request
   * with an Idempotency-Key header — keeps at least receipts whatever is
   * declared, and one that records events keeps its audit.
   */
  readonly track?: 'none' | 'receipts' | 'audit';
  /** Every read sees one snapshot (CommandDefinition.snapshot, snapshotRead.ts). */
  readonly snapshot?: true;
  /** CommandDefinition.maxChanges. */
  readonly maxChanges?: number;
  /**
   * Whether an operator inside a dealer may run this command. Commands are
   * allowed under a support session by default, because a session exists to get
   * the dealer's work done and every change it makes is recorded beside it.
   * `'refuse'` withholds one anyway: an operation whose consequence leaves the
   * dealer's own records — paying out, sending to a customer, closing an
   * account for good — is the dealer's to run, not the lender's to run for
   * them. It narrows nothing else: the same command stays available to the
   * dealer's own members.
   */
  readonly support?: 'refuse';
  /** See CommandDefinition.approval: what no person calls is proposed, not run. */
  readonly approval?: 'ai';
  /** See CommandDefinition.appendOnly: the stale check waits for a write to the target, if the command makes one. */
  readonly appendOnly?: true;
  /** Do not enqueue this command in the browser for later replay. */
  readonly offline?: 'reject';
  /** See CommandDefinition.refused: the tables a refusal's `keep` writes, each in the write footprint. */
  readonly refused?: { readonly writes: readonly string[] };
  /** Arbitrary frozen metadata attached to the command for middleware (`defineCommands(registry, { wrap })`). */
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly handle: (context: BusinessCommandContext, input: Input) => Output | Promise<Output>;
}

/** Command descriptor passed to `defineCommands(registry, { wrap })` middleware hooks. */
export interface CommandMiddlewareInfo {
  readonly id: string;
  readonly target: string;
  readonly source: string;
  readonly meta: Readonly<Record<string, unknown>>;
  readonly public?: true;
}

/** Composable cross-cutting middleware registered via `defineCommands(registry, { wrap })`. */
export interface CommandMiddleware {
  /** Runs before the command's `lookup` / `prepare` phase. */
  beforeLookup?(context: BusinessCommandLookupContext, input: unknown, info: CommandMiddlewareInfo): void | Promise<void>;
  /** Wraps the command's `handle` execution inside the transaction. */
  aroundHandle?<Output>(
    context: BusinessCommandContext,
    input: unknown,
    next: () => Promise<Output>,
    info: CommandMiddlewareInfo,
  ): Promise<Output>;
  /** Observes domain refusals thrown from `lookup` or `handle` (never swallows the refusal). */
  onRefuse?(
    error: BusinessCommandExecutionError,
    context: BusinessCommandContext | BusinessCommandLookupContext,
    input: unknown,
    info: CommandMiddlewareInfo,
  ): void | Promise<void>;
}

/** Optional registry-level options accepted by `defineCommands`. */
export interface DefineCommandsOptions {
  /** One or more middlewares applied in declaration order (outermost first) to every command in the registry. */
  readonly wrap?: CommandMiddleware | readonly CommandMiddleware[];
}

export interface BusinessCommandAudit {
  readonly redact?: 'values' | readonly string[];
}

// A registry is heterogeneous. Its named members retain their concrete input/output types.
// The eventual dispatcher must parse unknown input before calling an erased member.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyBusinessCommand = BusinessCommand<any, any, any>;

export type BusinessCommandRegistry = Readonly<Record<string, AnyBusinessCommand>>;

/**
 * What a command's applied outcome carries to the browser: its declared
 * `output`, or undefined for a command that declares none. A command without
 * `output` infers it as unknown, and the executor sends nothing for it, so
 * unknown here means "no output", not "anything" (mistri-commands.d.ts).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type CommandOutput<C> =
  C extends BusinessCommand<any, infer Output, any>
    ? unknown extends Output
      ? undefined
      : [Output] extends [void]
        ? undefined
        : Output
    : unknown;
