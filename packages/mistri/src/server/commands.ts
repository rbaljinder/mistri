/** Server-only package entry. Never import this module into an App manifest. */
export { defineCommand, defineCommands, BusinessCommandDefinitionError } from './commands/businessCommands.js';
export type {
  BusinessCommand,
  BusinessCommandActor,
  BusinessCommandContext,
  BusinessCommandInitialContext,
  BusinessCommandAvailabilityContext,
  BusinessCommandRegistry,
  BusinessCommandLookupContext,
  BusinessCommandValidationContext,
  CommandDefinition,
  CommandFile,
  CommandMiddleware,
  CommandMiddlewareInfo,
  CommandOutput,
  DefineCommandsOptions,
  StandardSchema,
} from './commands/businessCommands.js';
/* A command's input: `field.*` writes each field, the declaration is fields
   keyed by name, and the value it parses to is what a handler or a `validate`
   written apart from its defineCommand reads. The server sends the browser the
   parsed declaration with the App, which names the command and never imports it. */
export { field } from './commands/commandFields.js';
export type { CommandInput, CommandInputOf } from '../shared/command.js';
/* A refusal: the handler's one way to say no, typed `never`. */
export { refuse } from './commands/commandErrors.js';
/* The running chain's zone, wherever server code is below a command, a loader or a tenant's row policy. */
export { currentZone } from './commands/currentZone.js';
export type { RefusalCode, RefusalKeepDb, RefusalKeepTable } from './commands/commandErrors.js';
/* The typed source a command names, and the `db` its handler reads and
   writes through: a row type, a read-only view of some tables for a helper,
   and the table and query shapes. */
export { defineSource } from './commands/commandDb.js';
export type {
  CommandDb,
  CommandSource,
  CteRef,
  CteRefs,
  CteRunner,
  DbByOptions,
  DbIncludeSpec,
  DbReadOptions,
  JoinedQuery,
  LookupOrDbReadTable,
  Query,
  ReadDb,
  ReadTable,
  RowOf,
  RowQuery,
  Where,
  WriteOptions,
  WriteTable,
} from './commands/commandDb.js';
/* Bounded keyset cursor pagination, array batching, and DST-safe wall-clock helpers. */
export { chunked, readAll } from './commands/commandHelpers.js';
export type { ReadAllOptions } from './commands/commandHelpers.js';
export { formatWallMinute, instantOfWall, shiftDays, wallParts } from './commands/wallClock.js';
export type { WallClockInput, WallParts } from './commands/wallClock.js';
/* Sums and groups on a query (`where(…).groupBy(…).aggregate({ posted: sum('amount') })`), a date's period as a
   group's key, and a page's boundary, which is plain data a caller keeps. */
export { avg, count, max, min, period, sum } from './commands/commandDb.js';
export type {
  Aggregated,
  Boundary,
  GroupBy,
  Grouped,
  GroupKey,
  GroupRow,
  Measure,
  Measures,
  MeasureWord,
  Page,
  Period,
} from './commands/commandDb.js';
/* A free-form page's loader (@mistriwork/mistri/page): server code that reads for the
   page as the reader, read-only and bounded, exported beside the commands as
   `export const loaders = defineLoaders({ … })`. */
export { defineLoader, defineLoaders } from './commands/pageLoaders.js';
export type { PageLoader, PageLoaderContext, PageLoaderViewer } from './commands/pageLoaders.js';
/* The human check a public door asks (`auth.challenge`): a provider pack's verifier, exported beside the commands as
   `export const challenges = defineChallenges({ … })`. Core ships the seam only. */
export { defineChallenges } from './commands/challenges.js';
export type { ChallengeRequest, HumanCheck } from './commands/challenges.js';
/* The shapes `output` is written with. */
export { bool, date, id, int, list, literal, nullable, number, oneOf, optional, shape, text } from './commands/commandShapes.js';
export type { Shape, ShapeOf } from './commands/commandShapes.js';
/* A public form's receipt: random, opaque, never a key or a counter. */
export { publicReference, publicReferencePattern } from './forms/publicReference.js';
/* A command's committed facts: the typed event it declares under `events`,
   and the projection of its validated output into that event's payload. The
   jobs module (`@mistriwork/mistri/jobs`) subscribes to them. */
export { defineEvent, defineEventProjection } from './commands/businessEvents.js';
export type { BusinessEvent, BusinessEventProjection } from './commands/businessEvents.js';
/* Beyond the command's own database: `lookup` reads the App's other sources
   before the transaction opens, through read-only handles, and `effects`
   post the validated output to a webhook after it commits. */
export { post } from './commands/commandEffects.js';
export type { CommandEffect, EffectPayload, PostOptions } from './commands/commandEffects.js';
/* A message on an integration's channel, after commit: consent, opt-out and quiet hours are core's. */
export { send, withdraw } from './commands/commandEffects.js';
export type { ChannelMessageProjection } from './commands/commandEffects.js';
export type { LookupSources, LookupTable } from './commands/commandLookup.js';
/* The one-time steps a deployment runs on its stopped database — migrating the command journal, the
   PostgreSQL authentication store, the tenant stores and the support audit, and verifying the audit — are
   in `@mistriwork/mistri/maintenance`, beside `provisionStores`; this entry is what an App's server code imports. The
   binding they take is the App id, the source name and its connection id, and the policy's `storeId`. */
export type { TenantStoreBinding } from './tenant/tenantStoreContract.js';

/** Committed-event metrics, declared beside the command registry. */
export { defineExperimentConversion } from './experiments/declarations.js';
export type { ExperimentConversion } from './experiments/declarations.js';

/** Custom server routes (`routes/<path>.route.ts`), webhooks (`defineWebhook`), and scoped/composable middleware (`middleware.ts`). */
export { defineRoute, defineWebhook } from './app/appRoutes.js';
export type {
  AppRoute,
  AppRouteActor,
  AppRouteAuth,
  AppRouteContext,
  AppRouteMethod,
  AppWebhookContext,
  RouteResponseHelpers,
  RouteReturn,
  WebhookHmacVerify,
  WebhookVerify,
  WebhookVerifyContext,
} from './app/appRoutes.js';
export { defineMiddleware } from './app/appMiddleware.js';
export type {
  AppMiddleware,
  AppMiddlewareActor,
  AppMiddlewareContext,
  AppMiddlewareControl,
  AppMiddlewareDecision,
  AppMiddlewareMatchContext,
  AppMiddlewareMatcher,
} from './app/appMiddleware.js';
/** Signed-in draft synchronization and persistent draft stores for collaborative rich text fields. */
export { createRichTextSync } from './app/richTextSync.js';
export type { RichTextDraft, RichTextDraftStore, RichTextGrant } from './app/richTextSync.js';
export { createPostgresRichTextDraftStore, createSqliteRichTextDraftStore } from './app/richTextDraftStore.js';
export type {
  ManagedRichTextDraftStore,
  PostgresRichTextDraftStoreOptions,
  RichTextPgQuery,
  SqliteRichTextDraftStoreOptions,
} from './app/richTextDraftStore.js';
