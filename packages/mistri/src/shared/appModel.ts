/**
 * The App model: the internal shape every server and client reader works
 * from (AppDef and its parts) and the enumerations the parsers and the JSON
 * schema share. The helpers every parse location uses are model.ts's, and a
 * list's presentations listPresentations.ts's: the page and list rules read
 * them too, and those rules are not the App's.
 *
 * The parse front in app.ts, with appResourceBlocks.ts, appAuthGrants.ts,
 * appViews.ts, appHome.ts, appPages.ts and appUi.ts, validates the authored
 * object and normalises it into AppDef. The data half speaks the authored
 * nouns — `sources` with their default, and one ResourceDef per declared
 * resource under its logical name, holding its New form, its actions and its
 * captions; list and dashboard views keyed by id, and the nav tree of
 * references to them. Nothing here imports another app module: they all
 * import this one.
 */
import { parseDuration } from '@mistriwork/engine/shared/duration.js';
import type { FormRule, FormStep } from './formRules.js';
import type { FormStyle } from '@mistriwork/engine/shared/formValues.js';
import type { ThemeDefinition } from '@mistriwork/engine/shared/theme.js';
import type { RecordBrandingSpec } from './branding.js';
import type { TableSizing } from '@mistriwork/engine/shared/tableSizing.js';
import type { AppAction, AppFormCommandReference } from './command.js';
import type { AppIconName } from '@mistriwork/engine/shared/appIcons.js';
import type { SaidCaptions } from '@mistriwork/engine/shared/appMessages.js';
import type { AppNoun } from '@mistriwork/engine/shared/model.js';
import type { AppListEmpty, AppListLink, AppListPresentation, AppListTab, FilterBar } from '@mistriwork/engine/shared/listPresentations.js';
import type { AppAuth, AppFieldAccess, AppRealm, ResourceClone } from './appAuthModel.js';
import type { AppDashboardView, AppDashSection } from './appDashboardModel.js';
export {
  AUTH_PROVIDERS,
  NAMED_PROVIDER,
  OIDC_PROVIDER,
  OPERATIONS_GRANT_ACTIONS,
  RESOURCE_CLONES,
  ROW_SCOPES,
  SAML_PROVIDER,
  SIGN_UP_MODES,
  TENANT_OIDC,
  TENANT_PROVIDERS,
  TENANT_SAML,
  parseRealm,
  signInOf,
  type AppAuth,
  type AppClaimRule,
  type AppFieldAccess,
  type AppPasswordPolicy,
  type AppProfilePolicy,
  type AppProvider,
  type AppPublicGrant,
  type AppRealm,
  type AppRoleFieldAccess,
  type AppRoleGrant,
  type AppRows,
  type AppSessionPolicy,
  type AppSignIn,
  type AppSignUp,
  type AppTenancy,
  type OperationsGrantAction,
  type ResourceClone,
} from './appAuthModel.js';
export {
  BETTER,
  DASH_CHART_SHAPES,
  DASH_KINDS,
  DEFAULT_WINDOWS,
  SECTION_KEYS,
  VIEW_SECTION_KEYS,
  type AppActivityResource,
  type AppDashSection,
  type AppDashboardView,
  type AppPageRecord,
  type AppPageRecordQuery,
  type AppPageRowsEntry,
  type AppPageRowsQuery,
  type DashTarget,
} from './appDashboardModel.js';
export type { FormScalar, FormCondition, FormRule, FormChildGroup, FormStep, AppFormField } from './formRules.js';
export type {
  AppAction,
  AppUpdateAction,
  AppCommandAction,
  AppCommandReference,
  AppCommandField,
  AppFormCommandReference,
} from './command.js';
import {
  isServedForm,
  type AppDisplayRule,
  type AppFileDef,
  type AppForm,
  type AppLanding,
  type AppShell,
  type AppTagsDef,
  type LandingFooter,
  type SeriesColor,
  type ServedFormView,
} from '@mistriwork/engine/shared/servedApp.js';
export type {
  AppAvatarPhoto,
  AppDisplayRule,
  AppFileBucket,
  AppFileDef,
  AppFirstRunStep,
  AppForm,
  AppLanding,
  AppShell,
  AppShellNew,
  AppSidebar,
  AppTagsDef,
  FormLines,
  LandingAction,
  LandingActionIntent,
  LandingFooter,
  LandingBadge,
  LandingHero,
  LandingHeroLayout,
  LandingPoint,
  LandingImage,
  LandingItem,
  LandingLink,
  LandingQuestion,
  LandingSearch,
  LandingSection,
  SeriesColor,
} from '@mistriwork/engine/shared/servedApp.js';
export { navViewKeys, PLACEMENTS, SHELL_HEADERS, SHELL_LAYOUTS, viewOrder } from '@mistriwork/engine/shared/servedApp.js';
export type { AppShellLayout } from '@mistriwork/engine/shared/servedApp.js';

/**
 * A list view: the rows of one resource — how they read (`show`, `tabs`,
 * `filters`), how they draw (`presentation`), how they open (`open`). Keyed
 * in `AppDef.views` by its id, which is also its address: the client keys a
 * room on the view it was opened from, and the address carries it before
 * the list's question (`/{app}/{id}:{query}`) — how a split beside a plain
 * list over one table is told apart. What a person may do with the rows —
 * the New form, the actions — is the resource's (`ResourceDef`).
 */
export interface AppListView {
  /** The table's id — qualified where the engine qualifies things. */
  table: string;
  /** What the list is called. Absent means the table's own name, humanised. */
  label?: string;
  /** Its address after the App's, when not its key (appAddress.ts). */
  path?: string;
  /** The menu's mark for it, one of the App icons (appIcons.ts). */
  icon?: AppIconName;
  /** With the platform realm, whose context the list serves; its menu group's by default. */
  realm?: AppRealm;
  /** The roles that may open it, beside its table grant (appViewRoles.ts). Absent is everyone's. */
  roles?: string[];
  /**
   * A module: conditions this view always stands on — "is_urgent = true"
   * makes the view "Urgent orders", a destination of its own beside the
   * plain "Work orders". Tabs refine on top of it. Conditions only; the
   * shown columns stay the view's `show`.
   */
  query?: string;
  /** Columns or label paths the list shows, in order. Absent means all of them. */
  show?: string[];
  /** A split's single keys, key → the id of an action of the picked record. */
  keys?: Record<string, string>;
  /** false draws the list without its title. */
  heading?: false;
  presentation?: AppListPresentation;
  /** Copy for the list as it opens (its first tab) with no rows; a tab says its own (`tabs[].empty`), and a search or
      filter past the tab keeps the no-matches message. */
  empty?: AppListEmpty;
  /** A link at the list's head to another room, with rows or without: `{ label: 'Plan the week', to: 'planner' }`.
      Served only to a reader the room is served to (appPayload.ts `withAvailableEmptyActions`). */
  link?: AppListLink;
  /** Filter tabs across the top of the list. Absent means one unfiltered list. */
  tabs?: AppListTab[];
  /**
   * Served, never written: what the menu's count counts where it is not
   * `query`. A list over a saved form's root whose tab shows the drafts keeps
   * them out of every other tab, and out of its count too (savedFormLists.ts).
   */
  countQuery?: string;
  /** The menu's count (ui.shell.counts): true counts this list, false never does; absent, the rule
      decides (shared/menuCounts.ts). */
  count?: boolean;
  /** Whether the list's tab strip counts each tab and saved view. Off by default. */
  tabCounts?: boolean;
  /** false: readers save no views of this list. On unless the App turns them off everywhere. */
  savedViews?: false;
  /**
   * Columns offered as quick filters above the list, in order. Absent means
   * the client derives them — enum-vocabulary columns and boolean flags.
   * An empty list means none, on purpose.
   */
  filters?: string[];
  /** 'none' hides this list's filter bar; tabs remain visible. 'rail' draws the
      filters as a rail of facets beside the rows instead (a sheet on a phone). Absent: 'bar'. */
  filterBar?: FilterBar;
  /** A text filter's suggestions as the reader types: the distinct values of these columns of the
      list's own resource, under the list's standing query and the reader's grants (SuggestBox.tsx). */
  suggest?: Record<string, string[]>;
  /** Opt in to the raw query editor and Advanced filter action. Hidden by default. */
  advancedFilters?: boolean;
  /** The shown column a row is titled by in this list alone, where it is read as records (a phone, a related
      list): absent, the record's name (`recordLabel`). A reference says the record it names. */
  primary?: string;
  /** Inline the resource's New form, subject to the ordinary create gates. */
  quickAdd?: true;
  /** The list's own CSV import, or false for none where the resource offers one (appImport.ts). */
  import?: import('./appImportDeclaration.js').AppImportDef | false;
  /** Whether the view carries a Favorites star. Opt-in. */
  favorite?: true;
  /** Numeric columns summed in a footer row over the whole query, not the page. A grid only. */
  totals?: string[];
  /** Up to four of a dashboard's metrics in one strip over the list's tabs, each over the list's resource where it
      names none (appViews.ts parseListSummary). */
  summary?: AppDashSection[];
  /** The column the grid's rows are grouped by, each group under a head with its count and subtotals. A grid only. */
  group?: string;
  /** Row height; 'comfortable' is the default. */
  density?: 'comfortable' | 'compact' | 'workstation';
  /** A ⋯ menu at the end of each row with the record's own actions. A grid only. */
  rowActions?: true;
  /** Cells edited in place, and a selection's "Set field…": every shown
      column the reader may write (`true`), or the columns named. A grid only. */
  editable?: true | string[];
  /** How this list's rows open: the full page (default), a drawer over
      the list, or a modal, centred; both glanced and dismissed, the page
      one click away. */
  open?: import('@mistriwork/engine/shared/servedApp.js').OpenTarget;
  /** A reference column whose record a row opens instead of the row: a join table's list opens what each row is about. A grid only. */
  opens?: string;
  sizing?: TableSizing;
  /**
   * A queue's or a board's selector: the ids of its resource's actions
   * it offers, in this order. Absent means every one of them. The actions
   * themselves are the resource's (`ResourceDef.actions`).
   */
  actions?: string[];
  /** The orders a reader may choose, in a Sort menu beside the filters: each a label and a sort
      written like the query bar ("price", "price desc", "year desc, mileage"). Absent: no menu. */
  sorts?: Array<{ label: string; sort: string }>;
  /** The order the list reads in when nothing else says one, written like the query bar: a tab's own sort
      wins over it, and the Sort menu over both. Kept out of the bar, as a hand order is. Not beside `order`. */
  sort?: string;
  /**
   * The numeric column holding each row's place: the list reads in it,
   * ascending, wherever nothing else sorts the question, and a reader who
   * may edit it puts rows in place — a drag, Alt+↑/↓, or the row's grip.
   * A grid, a checklist, a queue or cards; a board keeps its own in its
   * presentation.
   */
  order?: string;
  /** Served, never authored: the parts of the list the view did not declare and the platform inferred
      (shared/listInference.ts), each from the catalog and the resource. */
  inferred?: InferredListPart[];
  /** Served, never authored: a second line under a shown column, by column, where the list's columns are inferred
      and the column's display rule names none (listInference.ts inferListSubtitles). */
  subtitles?: Record<string, string>;
  /** Served, never authored: the board a grid with no presentation may be switched to, its lanes the states of a
      machine with three to seven open ones (listInference.ts inferBoard). */
  asBoard?: import('@mistriwork/engine/shared/listPresentations.js').AppBoardList;
}

/** A part of a list the platform infers where the view says none. */
export type InferredListPart = 'show' | 'sort' | 'tabs' | 'filters';

/**
 * One node of nav, as authored:a reference to a view — with the menu's own
 * word for it when it has one — or a group of nodes. Nav only arranges; the
 * views it names are `AppDef.views`.
 */
export type AppNavNode =
  | { view: string; label?: string; color?: SeriesColor; roles?: string[]; when?: string }
  | { label: string; to: import('../../schema/app.js').StaticAppTarget; color?: SeriesColor; roles?: string[]; when?: string }
  | {
      group: string;
      label: string;
      icon?: AppIconName;
      realm?: AppRealm;
      /** Who the menu offers it to: arrangement only, access stays with the grants. */
      roles?: string[];
      placement?: 'footer';
      inline?: true;
      folded?: true;
      workspace?: true;
      /** The tenants the menu offers it to, by their shared profile (`tenant.plan in (pro, team)`): arrangement only,
          folded once the App loads and judged per request (appTenantProfile.ts menuFor), never sent to the browser. */
      when?: string;
      children: AppNavNode[];
    };

/** Whose rows a tenant App's resource holds (`auth.rows: 'tenant'`): one
    tenant's, every tenant's read-only (`global`), or the platform realm's. */
const RESOURCE_OWNERS = ['tenant', 'global', 'platform'] as const;
type ResourceOwner = (typeof RESOURCE_OWNERS)[number];

/**
 * A command form view: one form running one command that creates records,
 * keyed in `views` like every view. With steps, every command input
 * belongs to exactly one; without, the form is one page. Presentation only
 * — the handler, registered through `--commands`, owns validation and
 * every write.
 *
 * Signed in unless `public` is set: a room of the App, run through the
 * signed-in grant and served only to a role granted its command. Public: a
 * page at `/{app}/form/{key}` for anyone, run as one public command under
 * a public principal, even for someone signed in.
 */
export interface AppFormView<Field extends string = string> extends ServedFormView {
  /** The form's heading. */
  label: string;
  /** A signed-in form's address after the App's, when not its key. */
  path?: string;
  /** The menu's mark for a signed-in form; a public form is in no menu. */
  icon?: AppIconName;
  /** With the platform realm, whose context the signed-in form serves. */
  realm?: AppRealm;
  /** A signed-in form's: the roles that may open it, beside its command grant (appViewRoles.ts). */
  roles?: string[];
  /** Shown under the heading. */
  description?: string;
  /** The command the form runs: on a form saved each step (`save`), the final submit. */
  command: AppFormCommandReference;
  /** On a saved form, each step runs its own command and asks that command's inputs. */
  steps?: Array<FormStep<Field> & { command?: AppFormCommandReference }>;
  submitLabel?: string;
  /** How the steps are drawn: the stepper (default) or the intake style (a progress bar, one question at a time, a
      sticky bar of actions and an editable review). */
  style?: FormStyle;
  /** Intake: a quiet line over the progress bar. */
  note?: { icon?: AppIconName; text: string };
  /** Intake: whether the last page reviews every answer. Present only as `false`; absent, an intake form reviews. */
  review?: false;
  /** The screen after the receipt, beside the reference the handler returned when it returned one; `reference: false`
      and `home: false` leave out the reference and the link back to the App. */
  done?: { title?: string; description?: string; reference?: false; home?: false };
  public?: true;
  /** The inputs a link's address may start filled (`?stock_ref=FC-1049`): shown, editable, checked like anything typed. */
  prefillable?: string[];
  /** The inputs the link supplies (`?unit=12`): filled from the address, never drawn, judged by the command like the rest. */
  given?: string[];
  /** The inputs it asks, when it names them: the rest are not drawn and take their default (`command-asks`). */
  asks?: string[];
  /** Command input → the App's own input component, drawn in place of the platform's control. Never on a public form. */
  inputs?: Record<string, import('@mistriwork/engine/shared/appComponents.js').ComponentDecl>;
  /** Saved on every step into the App's real tables (appSavedForms.ts): a public form only. */
  save?: import('./appSavedForms.js').AppFormSave;
  /** A saved form's status check: a receipt confirmed by what only the applicant knows, answering a state. */
  statusCheck?: import('./appSavedForms.js').AppStatusCheck;
  /** Linking a submitted application to an account on proven control (appSavedForms.ts, forms/formLink.ts). */
  link?: import('./appSavedForms.js').AppFormLink;
  /** Address register for localized public form copy (`'formal'` | `'informal'`). */
  register?: 'formal' | 'informal';
  /** Placement of the public form locale switcher (`'top'` | `'bottom'` | `false`). */
  localeSwitcher?: 'top' | 'bottom' | false;
}

/** A form view as served, carrying its reason when its reference inputs do not fit this catalog. */
export type ResolvedFormView = AppFormView & { error?: string };

/** Whether a view is a command form: the one kind of view that runs a command. */
export const isFormView: (view: object) => view is AppFormView = isServedForm as (view: object) => view is AppFormView;

/** Whether a view is a public form: a form that says so, and nothing else. */
export const isPublicForm = (view: object | undefined): view is AppFormView & { public: true } =>
  view !== undefined && isFormView(view) && view.public === true;

/** Whether a view is a public free-form page that runs public commands: a door a signed-out visitor submits through, as a
    public form is one (http/pageCommandRoutes.ts). */
export const isPublicCommandPage = (view: object | undefined): view is { page: { public: true; commands: readonly string[] } } => {
  const page = (view as { page?: { public?: unknown; commands?: unknown } } | undefined)?.page;
  return page?.public === true && Array.isArray(page.commands) && page.commands.length > 0;
};

export const LANDING_SECTION_KINDS = ['features', 'steps', 'faq', 'text', 'callToAction', 'contact', 'view', 'search'] as const;
export const LANDING_ACTION_INTENTS = ['primary', 'secondary'] as const;
export const LANDING_HERO_LAYOUTS = ['split', 'overlay'] as const;
/** Every ceiling the landing parser holds a string or a list to, in one place. */
export const LANDING_LIMITS = {
  title: 120,
  heading: 120,
  text: 600,
  prose: 2000,
  label: 60,
  question: 200,
  answer: 1200,
  href: 2048,
  actions: 3,
  sections: 12,
  items: 6,
  questions: 12,
  links: 8,
  shown: 12,
  filters: 6,
  highlights: 4,
  highlight: 60,
  alt: 200,
  badge: 40,
  tiles: 4,
  points: 4,
} as const;

/**
 * The app's look, as overrides of the design tokens the UI already runs
 * on — a whitelist, not a stylesheet: an app may say what its accent is,
 * how round its corners are, and what face its data wears; it may not
 * supply a registered preset for broader visual roles. The legacy tokens
 * remain supported without requiring a full definition. The soft tint is
 * derived from `accent`, so one colour — or one for each ground,
 * `{ light, dark }` — is a complete theme.
 * `font` is the *data* face and the reader's typography preference
 * still wins over it — a brand is not a reason to overrule someone's eyes.
 */
export interface AppTheme {
  preset?: string;
  palette?: string;
  accent?: import('@mistriwork/engine/shared/themePresets.js').AppAccent;
  /** Corner radius for the whole UI, a CSS length: "0", "10px". */
  radius?: string;
  /** The data face, a CSS font stack. Code surfaces keep the code face. */
  font?: string;
  /** A theme per audience (themeResolve.ts): `public` for a signed-out visitor's pages, and one per role. */
  for?: import('@mistriwork/engine/shared/themeResolve.js').ThemeAudiences;
  /** Never authored: the server marks the look it tells a signed-out visitor (appLook), which the reader's pick does
      not move, so a public page is the same for everyone. */
  audience?: 'public';
}

export const THEME_KEYS = ['preset', 'palette', 'accent', 'radius', 'font', 'for'] as const;

export const DISPLAY_FORMATS = [
  'money',
  'percent',
  'number',
  'relative',
  'date',
  'datetime',
  'items',
  'duration',
  'email',
  'phone',
  'url',
  'richText',
  'avatars',
  'rating',
  'color',
  'time',
  'month',
  'year',
  'json',
  'qr',
  'address',
] as const;

/** The roles an App names for people (`auth.roles.<id>.label`), for the sign-in answer: absent where none is labeled. */
export function roleLabelsOf(auth: { roles?: Record<string, { label?: string }> } | undefined): { roleLabels?: Record<string, string> } {
  const labeled = Object.entries(auth?.roles ?? {}).flatMap(([role, grant]) =>
    typeof grant?.label === 'string' ? [[role, grant.label] as const] : [],
  );
  return labeled.length ? { roleLabels: Object.fromEntries(labeled) } : {};
}

/** Whether the App names roles at all: a refusal says "your role" only where one could be the reason. */
export function keepsRoles(auth: { roles?: Record<string, unknown> } | undefined): { hasRoles?: true } {
  return Object.keys(auth?.roles ?? {}).length ? { hasRoles: true } : {};
}

/**
 * What an App's source says that the platform would say without it, found
 * where the raw root is still in hand (the parsed App cannot tell a stated
 * default from an implied one). Read by `check` (appWarnings.ts).
 */
const restatements = new WeakMap<object, readonly string[]>();
export const noteRestated = (app: object, notes: readonly string[]): void => {
  if (notes.length) restatements.set(app, notes);
};
export const restatedOf = (app: object): readonly string[] => restatements.get(app) ?? [];

export interface AppSourceBinding {
  /** A server-configured connection ID or name, never a connection URL. */
  connection: string;
  /** The source whose resources stay bare. Beside others, at most one says
      so, and none has to; a source that stands alone is it unless it says
      `default: false`, which keeps its `source.name` names as others go. */
  default: boolean;
  /** `'platform'`: a platform-only source, read by a tenant App's platform
      realm alone, never the default and never written (appTenancy.ts). */
  realm?: 'platform';
  /** The one engine schema (a PostgreSQL schema) this source
      sees of its connection. Several sources may share a connection this way;
      each sees its own schema's tables and nothing else. */
  schema?: string;
  /** The tables this source brings into the App without a block each:
      `'all'`, or their local names. Each is an implicit `{}` block, which
      grants nothing a block would not. */
  resources?: 'all' | readonly string[];
  /** Horizontal sharding co-location groups and virtual bucket count for a sharded PostgreSQL source (appSharding.ts). */
  sharding?: import('./appSharding.js').AppSourceShardingDef;
}

/**
 * One logical resource, as its block declares it: where its rows live and
 * what the App says about its values. Keyed in `AppDef.resources` by the
 * logical name — bare for the default source (or the single connection),
 * `source.name` for a secondary source — exactly as authored.
 */
/**
 * A resource searched through a search provider (server/app/searchProvider.ts):
 * the columns the index holds, and the provider's connection by its name. The
 * index answers keys; rows are always re-read under the reader's own grants.
 */
export interface AppSearchDef {
  connection: string;
  fields: string[];
}

/**
 * What the durable support write trail keeps of a resource's rows. Under a
 * support session ("enter as dealer") every Save, New, Delete, Undo and
 * command appends one audit entry in the business write's own transaction; a
 * column named here is recorded as a keyed hash instead of its value, in the
 * change and in a delete's before image alike, and every other column keeps
 * its value. `'values'` marks every column of the resource.
 */
/** Options for `audit: { reads: { coalesce?, delivery? } }` on an audited resource. */
export interface AppReadAuditOptions {
  /** How long identical reads (same actor, tenant, resource, record or returned ids) fold into one row. Default `'60 seconds'`. `false` or `'0 seconds'` disables coalescing. */
  coalesce?: string | false;
  /** `'sync'` (default) commits to the audited database before answering; `'outbox'` commits to a local crash-safe SQLite WAL outbox before answering and drains asynchronously. */
  delivery?: 'sync' | 'outbox';
}

/** Normalized per-resource read-audit policy consumed by the server runtime. */
export interface ReadAuditPolicy {
  readonly coalesceMs: number;
  readonly delivery: 'sync' | 'outbox';
}

/** Default per-process read-audit coalescing window (60 seconds). */
export const DEFAULT_READ_AUDIT_COALESCE_MS = 60_000;

export interface AppAuditDef {
  redact?: 'values' | string[];
  /**
   * Every read of these rows is logged in the read audit store: who, when,
   * through which door, and which record or which query found which ids,
   * never a value (server/readAudit.ts). Opt-in, because each audited read
   * costs one write. Set `true` for default sync delivery and 60 s coalescing,
   * or `{ coalesce?, delivery? }` to tune coalescing and opt into the local outbox.
   */
  reads?: true | AppReadAuditOptions;
}

/** Normalized read-audit policy for a resource's `audit.reads` declaration, or undefined when off. */
export function readAuditPolicyOf(reads: AppAuditDef['reads']): ReadAuditPolicy | undefined {
  if (reads === undefined) return undefined;
  if (reads === true) return Object.freeze({ coalesceMs: DEFAULT_READ_AUDIT_COALESCE_MS, delivery: 'sync' });
  const coalesceMs =
    reads.coalesce === false
      ? 0
      : reads.coalesce === undefined
        ? DEFAULT_READ_AUDIT_COALESCE_MS
        : (parseDuration(reads.coalesce) ?? DEFAULT_READ_AUDIT_COALESCE_MS);
  return Object.freeze({ coalesceMs, delivery: reads.delivery ?? 'sync' });
}

/**
 * One App-wide choice (`choose: { site: { from: 'sites', label: 'name' } }`): a row of a declared resource the person
 * picks once — the site they work at — and every page reads as `chosen.<name>`. A filter, never a grant: the picked
 * id is re-read under the person's own row policy on every request (server/app/appChoices.ts).
 */
export interface AppChoice {
  /** The declared resource whose rows are chosen among. */
  from: string;
  /** The column the chooser shows for a row; absent, the record's own label. */
  label?: string;
  /** The shell asks before the first page, as the tenant chooser does. */
  required?: true;
}

/** A resource's `frozen` condition, optionally paired with a user-facing refusal message and command exemptions. */
type AppFrozenRule = string | { readonly when: string; readonly message?: string; readonly except?: readonly string[] };

/** The query condition of a resource's `frozen` rule. */
export const frozenCondition = (frozen: AppFrozenRule | undefined): string | undefined =>
  typeof frozen === 'string' ? frozen : frozen?.when;

/** The optional custom refusal sentence of a resource's `frozen` rule. */
export const frozenMessage = (frozen: AppFrozenRule | undefined): string | undefined =>
  typeof frozen === 'object' ? frozen?.message : undefined;

/** Named commands explicitly exempted from a resource's `frozen` condition. */
export const frozenExcept = (frozen: AppFrozenRule | undefined): readonly string[] =>
  typeof frozen === 'object' && frozen?.except ? frozen.except : [];

export interface ResourceDef {
  /** The physical table in its source's catalog, when the name alone does not find it. */
  physical?: string;
  /**
   * Conditions every read of this resource stands on, in the query language over its table's own columns
   * (`"kind = order"`): one table read as several resources, each its own list, record page and reverse list. A
   * table may be bound again only with a query. A filter, never a grant: the table's row policy still applies, and a
   * row outside it is no record of this resource. A write through it stays inside it (appNarrowed.ts).
   */
  query?: string;
  /** The named source the resource lives in; absent for an App without `sources`. */
  source?: string;
  /** The App's ceiling for this resource. A declared resource reads; `'write'`
      is the one that is written. With role grants, roles grant within it. An
      App serves nothing it does not declare. */
  access?: 'write';
  /** In a tenant App (`auth.rows: 'tenant'`), whose rows these are: one
      tenant's, every tenant's read-only, or the platform realm's. Required on
      every resource there; refused anywhere else. */
  owner?: ResourceOwner;
  /** Horizontal sharding placement for non-tenant sharded databases (`sharded`, `reference`, or `unsharded`). */
  placement?: import('@mistriwork/engine/shared/shardPlan.js').TableShardPlacement;
  /** In a tenant App, what a clone of a tenant into a sandbox copies of this
      tenant-owned resource: `config` rows always, `sample` rows only when the
      clone asks for samples. Unmarked, nothing (tenantClone.ts). */
  clone?: ResourceClone;
  /** `false`: on an App with `live: true`, a write to this resource's table is not announced and no page follows
      it (a hot or log-like table); its pages refresh on focus and after their own saves. Absent: the App's choice. */
  live?: false;
  /** Whether the App deletes this resource's records. Opt-in: absent, the
      server refuses a delete and no Delete is drawn (appDeletable). */
  delete?: true;
  /** Whether the resource's records carry a Favorites star. Opt-in. */
  favorite?: true;
  /** A settings record: the resource's one row, opened from the reader's
      settings (the account menu) under these words. */
  settings?: string;
  /** Rows that take no change: a condition in the query language (`status = closed`) or `{ when, message? }`, judged against the stored row.
      A row it matches is refused every update, delete and command on every door (409 `frozen`) and drawn read-only;
      creating rows is unaffected (appTransitions.ts). */
  frozen?: AppFrozenRule;
  /** Columns that may be set when a record is created and never modified by an update afterwards (e.g. `['created_at', 'created_by']`). */
  immutable?: readonly string[];
  /** What one record is called and several: the New button, a split's detail heading, a page's
      label and a list's when they say none. Absent, the table's own name. */
  noun?: AppNoun;
  /** The column ceiling within `access`. Complete primary keys stay readable. */
  fields?: AppFieldAccess;
  /** Columns no reader of the App is ever served, signed in or not: cut from the catalog
      the server answers with, so every read path refuses them as columns that are not
      there. Intersects every role's field grant; never the primary key. */
  hidden?: string[];
  /** Soft keys: column → the resource it names and the column it is looked up by (absent: the target's
      primary key). Joined like a foreign key within one connection (declaredReferences.ts), read in two steps into
      another (appStitchedReads.ts); never authority for a write. */
  references?: Record<string, { to: string; column?: string }>;
  /** Column → how its values dress, everywhere they appear. */
  display?: Record<string, AppDisplayRule>;
  /** Column → the kind of value a TEXT column holds, where its declared type cannot say: `{ due_on: 'date' }`
      for ISO dates, so windows, timelines, calendars, date presets and date filters take it. SQLite only; the
      served catalog says the column is a date, and the database still holds text (declaredDates). */
  types?: Record<string, DeclaredDateKind>;
  /** Column → the App's own input component, drawn in its edit and New forms in place of the platform's control. */
  inputs?: Record<string, import('@mistriwork/engine/shared/appComponents.js').ComponentDecl>;
  /** Resource invariants, whichever form, action or command submits the write.
      Runtime activation requires authoritative writer enforcement. */
  validation?: FormRule[];
  /**
   * Under a row policy, the database triggers on this resource's table the App accepts: a command's write that fires
   * one runs, and each row its keyed effects reach is proven inside the person's rows before and after the statement
   * (docs/trigger-effects.md). The effects are read from the trigger, never declared; authority.lock records each
   * named trigger's definition, and a changed one is refused until the lock is approved again. A trigger that only
   * validates needs no name; one that is not named and writes stays refused.
   */
  triggers?: string[];
  /** Column → how long its text may be and what form it takes (textRules.ts): judged as the form is typed and on
      every write, over what the database already says (`ColumnMeta.text`). */
  text?: Record<string, import('@mistriwork/engine/shared/textRules.js').TextRule>;
  /** JSON column → the resource whose rows define its fields (definedFields.ts): drawn, edited, filtered and judged as fields. */
  defined?: Record<string, import('@mistriwork/engine/shared/definedFields.js').DefinedBinding>;
  /** Flows whose steps are rows (appFlows.ts): the tables they are kept in, and what their steps may do to a record. */
  flows?: import('./appFlows.js').FlowBinding;
  /** Column or label path → the App's caption for it, wherever the column is shown. */
  labels?: Record<string, string>;
  /** The path that names one record. Unlike a caption, it may follow a reference.
      `false` is an internal restricted-catalog sentinel; authors can only write a string. */
  recordLabel?: string | false;
  /**
   * The curated "New" form: which columns to ask for (the rest are left to
   * the database or to `defaults`), and values filled in before anyone
   * types. Absent means the form the schema writes — every column.
   */
  form?: AppForm;
  /**
   * Buttons on this resource's record page: an update the App has decided
   * in advance ("Mark working" sets `status` to `working`), or a server
   * command. Shown only when `when` matches the record, confirmed first
   * when `confirm` says so. A fixed update goes through the same route,
   * gate and row lock as any edit, so it is scoped like one.
   * Keyed by id where authored and served in that order, each carrying its
   * `id`: a header, a queue and a role name an action by it. Absent when the
   * resource declares none.
   */
  actions?: AppAction[];
  /** The rows are files (appFileRules): the bytes, the name, and where an upload's type and size go. */
  file?: AppFileDef;
  /** Rows from a CSV file (appImport.ts): new records through the ordinary insert, or one command per row. */
  import?: import('./appImportDeclaration.js').AppImportDef;
  /** The records carry tags, rows of `to` linked through `through` (appTagRules). */
  tags?: AppTagsDef;
  /** Where this resource's photographs live (`photos: { from, whose, sort?, aspect? }`): drives `cover`, cards, and `<Photos>`. */
  photos?: { from: string; whose: string; sort?: string; aspect?: string };
  /** Search through a search provider's connection: the columns the index holds. */
  search?: AppSearchDef;
  /** The record's states and verbs (appMachine.ts): its column moves only along the graph, on every door, and its
      verbs lead the resource's `actions`. */
  machine?: import('./appMachine.js').AppMachineDef;
  /** Timers at an instant a column holds (appAt.ts): a command run through the jobs once its time has come and `when` holds. */
  at?: import('./appAt.js').AppAtTimer[];
  /** The page this resource's records open through when two pages share its
      base. The loader also orders that page first among its base's pages
      (orderAppPages), for the readers that take the first. */
  page?: string;
  /** The list view its records are addressed through (appAddress.ts). */
  view?: string;
  /** The natural key column its records are addressed by, instead of the primary key. */
  address?: string;
  /** A slug after a numeric id on public pages. */
  slug?: true;
  /** What the support write trail keeps of these rows: which columns are
      recorded as a keyed hash rather than their value. */
  audit?: AppAuditDef;
  /** Numbers about the rows that point at each record, read like columns
      (appRollups.ts): `line_total` → the sum of its lines' amounts. */
  rollups?: Record<string, AppRollup>;
  /** Virtual columns, each a typed expression over the record's own columns, read like columns and never
      written (computed.ts, appComputed.ts): `is_overdue` → `due_on < today and not completed`. */
  computed?: Record<string, AppComputed>;
  /** Which writes tell which people, kept in each person's inbox (appNotify.ts). */
  notify?: import('./appNotify.js').AppNotifyRule[];
  /** Named queries over the resource's rows (appSegments.ts): a tab, a metric, a related list or a rollup names
      one, and the query language reads one as a word (`overdue and mine`). */
  segments?: Record<string, AppSegment>;
  /** The parent balances a row of this resource uses up (appConsumes.ts): a write of the row moves them in its
      own transaction, and refuses one that would take a balance below zero. */
  consumes?: AppConsumes[];
  /** The parent balances a row of this resource adds to (a receipt's line, a return): `consumes` the other way round. */
  restocks?: AppConsumes[];
  /** Rows of this resource that may not overlap (appDataRules.ts): within the same `by`, no two rows' `[from, to)`
      meet. Held by an exclusion constraint on PostgreSQL and by the App's write layer on SQLite. */
  noOverlap?: AppNoOverlap[];
  /** Named database constraints said as a field's refusal (appDataRules.ts): the constraint's name → the column the
      message is put beside and its fixed words. */
  constraints?: Record<string, AppConstraintRefusal>;
  /** Capability links by name (appLinks.ts): one record, its declared columns and commands, to whoever holds the link. */
  links?: Record<string, import('./appLinks.js').AppLinkDef>;
}

/**
 * One `noOverlap` rule: among rows equal on every `by` column, no two may hold ranges `[from, to)` that meet. `when`
 * (query-language conditions over the row's own stored columns) leaves a row out of the rule altogether.
 */
export interface AppNoOverlap {
  by: string[];
  from: string;
  to: string;
  when?: string;
  /** The column the refusal is put beside; `from` when absent. */
  field?: string;
  message?: string;
  /** The PostgreSQL exclusion constraint's name; `<table>_no_overlap` when absent. */
  constraint?: string;
}

/** What a named database constraint's refusal says, and beside which column: fixed words, never a value. */
export interface AppConstraintRefusal {
  field: string;
  message: string;
}

/** A segment as authored: its conditions in the query language, and what a tab over it is called. */
export interface AppSegment {
  query: string;
  /** Its caption: the authored `label`, else its key said as words (`on_bench` → "On bench"). */
  label: string;
}

/**
 * One `consumes` rule, on the line that uses the stock: `column` is one reference of the line and a number
 * column of the record it names (`part_id.on_hand`); `by` a number column of the line, or one per line where
 * absent. `message` is what a refused write says, its `{placeholders}` read from the parent as it stands.
 */
export interface AppConsumes {
  /** The line's reference column (`part_id`). */
  reference: string;
  /** The parent's balance column (`on_hand`). */
  balance: string;
  by?: string;
  message?: string;
  /** false: the balance may go below zero (a backorder). */
  floor?: false;
}

/**
 * A rollup as authored: `rollup.count('task', { whose: 'account_id', query: 'status = open' })`,
 * `rollup.sum('order_line', 'amount')`. `from` is a resource whose rows point at
 * this one through one reference (`whose`, needed only when there are two),
 * or through two (`whose: 'task_id.project_id'`, appRollups.ts);
 * `query` narrows which of them count, over their own columns.
 */
export interface AppRollup {
  fn: import('@mistriwork/engine/shared/rollups.js').RollupFn;
  from: string;
  column?: string;
  whose?: string;
  query?: string;
  /** A `latest`'s order: the column of `from` whose greatest value is the latest row; its key when absent. */
  by?: string;
}

/** A computed column as authored: what it is, and its expression in the query language's words. */
export interface AppComputed {
  type: import('@mistriwork/engine/shared/computed.js').ComputedType;
  value: string;
}

/** Existing-record save preference; grants no write capability. */
export interface AppEditing {
  save: 'explicit' | 'blur';
}

/** Normalized chrome and formatting. The server-only branding descriptor is
    separated from its static fallback theme during parsing. */
/** `ui.timezone` read per reader: a text column of a resource, `resource.column`, and the App's own zone. */
export interface AppReaderZone {
  column: string;
  default?: string;
}

/**
 * An App's own logo picture (`ui.logo: { src, dark, mark }`): files in its directory, and, once the load has read
 * them, where each is served (`href`, `darkHref`, `markHref`; server/app/appBrand.ts).
 */
export interface AppLogoImage {
  src: string;
  dark?: string;
  mark?: string;
  href?: string;
  darkHref?: string;
  markHref?: string;
  /** The light `src`'s width over its height, read from the file at load (server/app/imageShape.ts): the sign-in door
      places the picture from it before it has loaded. Absent where the file's header does not say. */
  aspect?: number;
}

/** Opt-in offline data capabilities for an installable PWA (`ui.pwa.offline`). */
export interface PwaOfflineConfig {
  /** Cache eligible GET read responses per signed-in scope for offline viewing. */
  reads?: boolean;
  /** Queue offline writes (records changed, added and deleted, and commands) with idempotency keys and replay on reconnect. */
  queue?: boolean;
  /** Maximum cached read responses per scope (default 200). */
  maxEntries?: number;
  /** Maximum age in ms for cached read responses (default 86_400_000 = 24h). */
  maxAgeMs?: number;
  /** Optional write expiry, checked before replay. Defaults to no expiry. */
  queueMaxAgeMs?: number;
}

/** Object form of `ui.pwa`, enabling installable PWA support plus opt-in offline caching/sync. */
export interface PwaConfig {
  offline?: PwaOfflineConfig;
}

export interface AppUi {
  /** Explicit authored choices; omission never infers an App menu. */
  /* Served said: every caption is the reader's words by now (server/app/appMessages.ts). */
  appSwitcher?: SaidCaptions<import('../../schema/app.js').AppSwitcher>;
  /** The App's footer, drawn under every room: a line of small print and a
      row of links. The landing wears it too. */
  footer?: LandingFooter;
  /** Public site chrome worn by signed-out visitors, separate from the desk's `nav` and `ui.shell.placement`. */
  site?: import('@mistriwork/engine/shared/servedApp.js').AppSite;
  /** Decorative brand mark drawn beside the App name: an icon, or the App's own picture. The name remains its
      accessible label. */
  logo?: AppIconName | AppLogoImage;
  theme?: AppTheme;
  /** Internal only: authored as ui.theme: fromRecord(...), never as ui.branding.
      Bind against the logical catalog before reading an authorized row. */
  branding?: RecordBrandingSpec;
  /** Registered themes, offered in the reader's theme picker. */
  customThemes?: ThemeDefinition[];
  /** false hides the Export menu everywhere the app curates, and the server refuses the file as well, over any role's export grant. Default true. */
  export?: boolean;
  /** true makes the App an installable PWA (app/appPwa.ts): its pages carry its manifest and worker registration, and it serves its worker, icons and offline page. Object form `{ offline?: { reads?, queue?, maxEntries?, maxAgeMs? } }` additionally opts into scoped offline read caching and/or queued offline mutation sync. Absent or false, it serves none of those. */
  pwa?: boolean | PwaConfig;
  /** true serves the App headless: its front end is another's (a same-domain Next.js page using `@mistriwork/mistri/react/headless`'s
      hooks), so every data request names a surface in `X-Mistri-Surface` and one that names none is refused (http/surfaceGate.ts). */
  headless?: boolean;
  /** true lets the App's pages ask for the microphone, from the App's own origin alone (a voice note, a dictated field in one of its custom components). Absent or false, every page's Permissions-Policy refuses it, as it always did; nothing else in that header changes. */
  microphone?: boolean;
  /** Moved addresses, old path → new path or `{ to, status }` (`{ '/old/*': '/new/*' }`): supports status codes and vetted `https://` targets (shared/appRedirects.ts). */
  redirects?: import('./appRedirects.js').AppRedirects;
  /** Internal path aliases (`{ '/blog/*': '/posts/*' }`): served directly without an HTTP redirect (shared/appRedirects.ts). */
  rewrites?: import('./appRedirects.js').AppRewrites;
  /** App shell visibility and spacing; omitted settings keep the existing UI. */
  shell?: AppShell;
  /** Omission keeps explicit Save. Workbench always uses explicit review/apply. */
  editing?: AppEditing;
  /** BCP 47 tag every figure the app writes is in — numbers, money, dates, counts ("en-AU",
      "de-DE") — and the language its captions are said in (messages/<locale>.ts). Absent means
      the reader's browser decides the figures and the source catalog the words. Authored as
      `{ column, default }`, this is `default`, and served it is the reader's own (appLocale.ts). */
  locale?: string;
  /** `ui.locale: { column: 'person.locale' }`: the text column each reader's own tag is read from
      (`resource.column`, their first visible row). Never served. */
  localeColumn?: string;
  /** Which shipped catalogs signed-in readers are offered in Preferences (`ui.languages: { signedIn: ['en'] }`).
      Public forms and public pages continue to offer every shipped catalog. Never served as-is. */
  languages?: { readonly signedIn?: readonly string[] };
  /** `ui.messages: fromRecord(...)`: a tenant's own words over the App's catalogs. Never served. */
  messages?: import('./branding.js').RecordMessagesSpec;
  /** `ui.catalog: 'tenant.<column>'`, as the profile column's name: its value names the tenant's messages/ folder.
      Never served. */
  catalog?: string;
  /** IANA zone the app's "today" is reckoned in ("Australia/Sydney"). Date
      phrases — last 30 days, this month — are windows on this calendar.
      Absent means the server's own clock. A TIMESTAMP or DATETIME that carries
      no zone holds the wall clock in this zone (UTC when the App names none) — whatever
      writes it: an action's `now`, a machine's `since`, a `Date` a command
      writes, a New form's `now`. A column with a zone (timestamptz) holds the instant.
      `{ column: 'desk_setting.timezone', default }` reads each reader's days in the
      zone their first visible row of that column names (a tenant's, an account's);
      writes keep `default`, which stands in where the row names none. Read it
      through `appZone` (appUi.ts), never directly. */
  timezone?: string | AppReaderZone;
  /** ISO 4217 default for every money rule that names none. Defaults to USD. */
  currency?: string;
  /** The origins the page opens beside its own for the App's custom components. Opening egress is authority, so
      authority.lock records each. */
  csp?: {
    /** Origins they may send requests to (`https://api.example.com`): the page's `connect-src`. */
    connect?: string[];
    /** Origins they may load pictures from: the page's `img-src`. */
    images?: string[];
  };
}

/**
 * A surface (`surfaces/<key>.surface.ts`, server/app/appSurfaces.ts): what a front end of the App's own — not
 * mistri's — may read and run, declared as a free-form page's reads and commands are, with nothing to draw. A request
 * that names it in `X-Mistri-Surface` is held to it; grants, row policy and field ceilings still decide the rest.
 */
export interface AppSurface {
  key: string;
  label: string;
  description?: string;
  reads: string[];
  commands: string[];
  loader?: string;
  forms?: string[];
  /** The roles it is offered to, as a page's are; absent in an App with no roles. */
  roles?: string[];
}

export interface AppDef {
  /** The App's surfaces by key, read from its surfaces/ files by the loader; never authored in the definition. */
  surfaces?: Record<string, AppSurface>;
  /** The words a value component's `label` gave its column's vocabulary, by "resource.column" (server/app/valueLabels.ts):
      learned against the catalog the App is served on, never authored, and shared by reference with the definition
      said in a reader's other words so one learning serves every reader. */
  valueLabels?: Record<string, Record<string, string>>;
  /** authority.lock's approved trigger digests, by "resource.trigger" (server/commands/triggerLock.ts): read with the
      lock when the App loads, never authored; absent where the App keeps no lock. */
  approvedTriggers?: Record<string, string>;
  /** Private control declarations; browser payloads serve decisions separately. */
  flags?: import('./appFlags.js').FlagCatalog['flags'];
  /** Named audiences that flag rules and experiment eligibility reach by name (appFlags.ts AudienceDefinition). */
  audiences?: import('./appFlags.js').FlagCatalog['audiences'];
  experiments?: Readonly<Record<string, import('./appExperiments.js').ExperimentDeclaration>>;
  /** What the App's behavior analytics collect, emit and funnel; off when absent (appAnalytics.ts). */
  analytics?: import('./appAnalytics.js').AnalyticsDeclaration;
  /** The in-App assistant, offered to signed-in people under their own grants (appAssistant.ts, docs/assistant.md). */
  assistant?: import('./appAssistant.js').AppAssistant;
  /** How long the runtime keeps its history, command and attempt rows; absent windows are their defaults (appRetention.ts). */
  retention?: import('./appRetention.js').AppRetention;
  /** Explicit integration exposure; checked against the logical catalog before loading. */
  api?: import('./appApi.js').AppApiDef;
  /**
   * What the App's commands keep, unless a command says otherwise: `none`,
   * `receipts` (a durable receipt, so a retried request is answered once) or
   * `audit` (the receipt and every change a command made). Whatever is
   * declared, a command reached by a door that retries — the App API, MCP, a
   * job — keeps at least receipts. Absent: none for the browser's own
   * requests.
   */
  track?: 'none' | 'receipts' | 'audit';
  /**
   * Whether the App's open pages follow other people's changes (live sync):
   * on only when it says so. The operator's `--no-live` turns it off whatever
   * the App says. A resource leaves it with its own `live: false`.
   */
  live?: true | { presence?: boolean };
  /**
   * Whether the App enables record-scoped threaded comments at `/api/record-comments`
   * (provisioned via `mistri migrate stores up`). Off by default; also enabled when a
   * view's `drawer` includes `'comments'`.
   */
  comments?: boolean;
  /** false: no list of the App keeps saved views, and no store for them is asked for. */
  savedViews?: false;
  /**
   * The module that draws the App's controls (Preview): a path inside the App directory whose default export is
   * `defineUiKit({ … })`. Compiled with its components and put in place before the first render.
   */
  uiKit?: string;
  id: string;
  name: string;
  /** What a phone's bar and an installed icon say where `name` does not fit; 12 characters or fewer. */
  shortName?: string;
  /** The word every built-in AI mark says (the review queue, a record's proposal line, history); "AI" when absent. */
  ai?: { label: string };
  /** The App-wide choices a person makes once and every page reads (`chosen.site`, `ctx.chosen.site`), by name. */
  choose?: Readonly<Record<string, AppChoice>>;
  /** Connection this app is for, by id or name. Absent means every connection. */
  connection?: string;
  /** Every resource the App declares, by logical name. A physical binding
      is optional: an undeclared binding is inferred from a unique name. */
  resources?: Record<string, ResourceDef>;
  /** Read-only resources over tables that share a shape, each read in one order and one page (appUnions.ts). */
  unions?: readonly import('./appUnions.js').AppUnion[];
  /** Declarative CTE-backed read-only resources (appDerived.ts). */
  derived?: readonly AppDerived[];
  /** Named server-side bindings; connection is normalized to the default binding. */
  sources?: Record<string, AppSourceBinding>;
  /**
   * The App's views by key: the rooms a signed-in visitor opens — every
   * list, dashboard and signed-in form view nav references, every one a
   * home rule names (the one room of an App without nav), and every list
   * view a dashboard embeds, which its "open →" opens though no menu lists
   * it — and every public form, served at its own address.
   */
  views: Record<string, AppListView | AppDashboardView | AppFormView>;
  /** The menu as authored: references to `views`, and groups of them. Empty
      for an App without nav, which draws no menu. */
  nav: AppNavNode[];
  /** Where each visitor starts, as authored: rules read in order, the first
      that matches wins, and the last matches everyone. The server evaluates
      them per request (appHome.ts resolveHome); a view id is one rule. */
  home: AppHomeRule[];
  /** Chrome and formatting, as authored under `ui`. Always present; empty
      when the App sets none of it. */
  ui: AppUi;
  /**
   * Sign-in for this app, through Better Auth, and its role grants. Absent
   * means the server's own trust model (loopback, or a proxy header).
   * Present, every request to the app needs a session, and every write is
   * journaled with who made it.
   */
  auth?: AppAuth;
  /** The front page, under its view key: content only, no data, served
      signed out. Requires auth. */
  landing?: { view: string; content: AppLanding };
  /** What each tenant may change about how the App looks to its people, and who may change it (tenantBranding.ts). */
  branding?: import('./tenantBranding.js').BrandingDeclaration;
}

type Drawered = { drawer?: readonly string[] };

/** True when the App enables record comments (`comments: true`) or any view drawer includes `'comments'`. */
export function appUsesRecordComments(app: Pick<AppDef, 'comments' | 'views'>): boolean {
  if (app.comments === true) return true;
  for (const view of Object.values(app.views ?? {})) {
    /* As the author writes it (`docs: { drawer }` on the view) and as it is read (`presentation.docs`). It was looked
       for on the view itself, where nothing puts it, so no drawer ever turned comments on. */
    const { docs, presentation } = (view ?? {}) as { docs?: Drawered; presentation?: { docs?: Drawered } };
    if ((docs ?? presentation?.docs)?.drawer?.includes('comments')) return true;
  }
  return false;
}

/** Whether one view, as it is served, is a list that keeps the views its readers save. */
export const viewSavesViews = (view: unknown): boolean =>
  typeof (view as { table?: unknown } | null)?.table === 'string' && (view as { savedViews?: unknown }).savedViews !== false;

/** Whether any list of the App keeps saved views: on unless the App, or each of its lists, says `savedViews: false`. */
export const appSavesViews = (app: Pick<AppDef, 'savedViews' | 'views'>): boolean =>
  app.savedViews !== false && Object.values(app.views ?? {}).some(viewSavesViews);

/** One home rule: `signedOut` matches a visitor with no session, `roles` a
    signed-in one holding any of them, and a rule with neither everyone. */
export interface AppHomeRule {
  view: string;
  signedOut?: true;
  roles?: string[];
  realm?: AppRealm;
}

/** How many changes an activity section draws before "Show more", at most, and how many one read answers. */
export const ACTIVITY_MAX = 50;
/** How many steps a first run asks: a start, not a manual. */
export const FIRST_RUN_MAX_STEPS = 6;
export const OPEN_MODES = ['page', 'drawer', 'modal'] as const;
export { FILTER_BARS, type FilterBar } from '@mistriwork/engine/shared/listPresentations.js';
export const SHELL_WIDTHS = ['full', 'wide', 'narrow'] as const;
export const SHELL_HEADER_WIDTHS = ['full', 'content'] as const;
export const SHELL_GUTTERS = ['none', 'compact', 'normal', 'comfortable'] as const;

/**
 * A list view as served: the table re-addressed to its resolved id, the
 * label always filled in, and a view whose table or columns this connection
 * does not have carries its reason instead of vanishing.
 */
export interface ResolvedListView extends Omit<AppListView, 'label'> {
  label: string;
  error?: string;
}

/** The source whose resources stay bare: the one that says `default: true`, if one does. */
export function defaultSourceOf(app: Pick<AppDef, 'sources'>): string | undefined {
  for (const [name, source] of Object.entries(app.sources ?? {})) if (source.default) return name;
  return undefined;
}

/**
 * The App's own source: the connection it is served under, where its
 * accounts, command journal and editing history live. Its default source,
 * or, when none is the default, the first of its own sources. Separate from
 * naming, so an App whose sources all keep `source.name` still has a home.
 * Undefined for an App without named sources.
 */
export function homeSourceOf(app: Pick<AppDef, 'sources'>): string | undefined {
  return defaultSourceOf(app) ?? ownSourceNames(app)[0];
}

/** The platform-only sources (`realm: 'platform'`), in declaration order: none for most Apps. */
export function platformSourceNames(app: Pick<AppDef, 'sources'>): string[] {
  return Object.entries(app.sources ?? {})
    .filter(([, source]) => source.realm === 'platform')
    .map(([name]) => name);
}

/** The App's own sources: every source but its platform-only ones. What has
 * one catalog counts these — the API's, and a tenant App's one source — since
 * a platform-only source is read by the platform realm's reads alone. */
export function ownSourceNames(app: Pick<AppDef, 'sources'>): string[] {
  return Object.keys(app.sources ?? {}).filter((name) => app.sources![name].realm !== 'platform');
}

/** A source's table under its logical name: bare in the default source, `source.name` in any other. */
export function qualifyResource(defaultSource: string | undefined, source: string, local: string): string {
  return source === defaultSource ? local : `${source}.${local}`;
}

/** The logical name of a source's table in this App, which a command, a catalog and a grant all speak. */
export function logicalResource(app: Pick<AppDef, 'sources'>, source: string, local: string): string {
  return qualifyResource(defaultSourceOf(app), source, local);
}

/**
 * One catalog's declared physical bindings, local name → physical table id:
 * those of `source`, or, without one, those of an App without named sources.
 * An undeclared binding is the catalog's to infer from a unique name.
 */
export function physicalBindings(app: Pick<AppDef, 'resources'>, source?: string): Record<string, string> {
  const bindings: Record<string, string> = {};
  for (const [name, resource] of Object.entries(app.resources ?? {})) {
    if (resource.physical === undefined || resource.source !== source) continue;
    bindings[name.slice(name.indexOf('.') + 1)] = resource.physical;
  }
  return bindings;
}

/**
 * One catalog's narrowed resources, local name → the conditions its reads stand on (`ResourceDef.query`): of
 * `source`, or, without one, of an App without named sources.
 */
export function narrowedBindings(app: Pick<AppDef, 'resources'>, source?: string): Record<string, string> {
  const narrowed: Record<string, string> = {};
  for (const [name, resource] of Object.entries(app.resources ?? {})) {
    if (resource.query === undefined || resource.source !== source) continue;
    narrowed[name.slice(name.indexOf('.') + 1)] = resource.query;
  }
  return narrowed;
}

/** The source a reference's target belongs to: its resource block's, as parsing recorded it. */
const targetSource = (app: Pick<AppDef, 'resources'>, to: string): string | undefined => app.resources?.[to]?.source;

/** The App's declared references within one source (the whole App, without sources), in that source's local names. */
export function declaredReferences(
  app: Pick<AppDef, 'resources'>,
  source?: string,
): import('@mistriwork/engine/shared/declaredReferences.js').DeclaredReference[] {
  const local = (name: string) => name.slice(name.indexOf('.') + 1);
  return Object.entries(app.resources ?? {}).flatMap(([name, resource]) =>
    resource.source !== source
      ? []
      : Object.entries(resource.references ?? {})
          .filter(([, reference]) => targetSource(app, reference.to) === source)
          .map(([column, reference]) => ({
            table: local(name),
            column,
            to: local(reference.to),
            ...(reference.column ? { toColumn: reference.column } : {}),
          })),
  );
}

/**
 * The App's declared references from one source to another, in the App's
 * resource names (`stock_move` → `catalog.product`). Joined in SQL where the
 * two sources share a connection, read in two steps where they do not
 * (appSourceCatalog.ts).
 */
export function crossSourceReferences(
  app: Pick<AppDef, 'resources'>,
): import('@mistriwork/engine/shared/declaredReferences.js').DeclaredReference[] {
  return Object.entries(app.resources ?? {}).flatMap(([name, resource]) =>
    Object.entries(resource.references ?? {})
      .filter(([, reference]) => targetSource(app, reference.to) !== resource.source)
      .map(([column, reference]) => ({
        table: name,
        column,
        to: reference.to,
        ...(reference.column ? { toColumn: reference.column } : {}),
      })),
  );
}

/** What a declared type says a TEXT column holds: ISO dates (`2026-09-24`) or date-times (`2026-09-24 14:30:00`). */
type DeclaredDateKind = 'date' | 'datetime';
/** A text column an App declares a date, in its source's local names. */
export interface DeclaredDate {
  table: string;
  column: string;
  as: DeclaredDateKind;
}

/** The App's `types` declarations within one source (`undefined`: the App's only source), in local names. */
export function declaredDates(app: Pick<AppDef, 'resources'>, source?: string): DeclaredDate[] {
  const local = (name: string) => name.slice(name.indexOf('.') + 1);
  return Object.entries(app.resources ?? {}).flatMap(([name, resource]) =>
    resource.source !== source ? [] : Object.entries(resource.types ?? {}).map(([column, as]) => ({ table: local(name), column, as })),
  );
}

/** The App grants by role: sign-in with default-deny role grants within the resource ceilings. */
export function grantsByRole(app: Pick<AppDef, 'auth'>): boolean {
  return app.auth?.roles !== undefined;
}

/** Rows scoped by a server-defined row policy (`auth.rows: 'policy'`). */
export function isRowPolicyApp(app: Pick<AppDef, 'auth'>): boolean {
  return app.auth?.rows === 'policy';
}

/** Rows scoped by tenant membership (`auth.rows: 'tenant'`). */
export function isTenantApp(app: Pick<AppDef, 'auth'>): boolean {
  return app.auth?.rows === 'tenant';
}

export { FILE_MAX_BYTES_CEILING, FILE_MAX_BYTES_DEFAULT } from '@mistriwork/engine/shared/fileBounds.js';

/**
 * The resource ceilings by logical name, in declaration order: `read` is
 * every declared resource (a resource reads unless it says otherwise),
 * `write` those whose access is 'write',
 * `fields` the column ceilings. What the resources say, unchecked; the
 * resolver re-checks it (checkedGrants) before any grant is judged.
 */
export function resourceCeiling(app: Pick<AppDef, 'resources'>): {
  read: string[];
  write: string[];
  fields?: Record<string, AppFieldAccess>;
} {
  const declared = Object.entries(app.resources ?? {});
  const fielded = declared.filter(([, resource]) => resource.fields);
  return {
    read: declared.map(([name]) => name),
    write: declared.filter(([, resource]) => resource.access === 'write').map(([name]) => name),
    ...(fielded.length ? { fields: Object.fromEntries(fielded.map(([name, resource]) => [name, resource.fields!])) } : {}),
  };
}

/** Every resource's invariants by logical name, or undefined when none declares any. */
export function resourceValidation(app: Pick<AppDef, 'resources'>): Record<string, FormRule[]> | undefined {
  const declared = Object.entries(app.resources ?? {}).filter(([, resource]) => resource.validation);
  return declared.length ? Object.fromEntries(declared.map(([name, resource]) => [name, resource.validation!])) : undefined;
}

/**
 * Why a key the types declare ahead of its feature is refused. Each such
 * key is parsed and refused with one of these, so an author learns the
 * feature is not built yet rather than that the key is a typo. The keys
 * are the work that turns each one on; the texts never name it.
 */
export const LATER = {
  T8: 'is not supported yet: it needs support sessions',
} as const;

export interface AppDerivedStep {
  readonly from: string;
  readonly alias?: string;
  readonly where?: string;
  readonly join?: readonly {
    readonly target: string;
    readonly alias?: string;
    readonly kind?: 'inner' | 'left';
    readonly on: readonly [string, string];
  }[];
  readonly groupBy?: readonly (
    | string
    | { readonly column: string; readonly bucket?: import('@mistriwork/engine/shared/filter.js').DateUnit; readonly as?: string }
  )[];
  readonly measures?: Readonly<Record<string, { readonly fn: 'count' | 'sum' | 'avg' | 'min' | 'max'; readonly column?: string }>>;
  readonly select?: Readonly<Record<string, string>>;
  readonly orderBy?: readonly { readonly column: string; readonly direction?: 'asc' | 'desc' }[];
  readonly limit?: number;
}

export interface AppDerived extends AppDerivedStep {
  readonly name: string;
  readonly with?: Readonly<Record<string, AppDerivedStep>>;
}
