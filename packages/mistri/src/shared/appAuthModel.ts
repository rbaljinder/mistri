/**
 * Authentication, sign-in, role grant, tenancy, and realm model types and
 * enumerations shared by `appModel.ts` and the App auth/tenancy parsers.
 *
 * Leaf module: never imports `appModel.ts`.
 */

export const AUTH_PROVIDERS = ['email', 'github', 'google'] as const;
/** An identity provider the deployment's config names (`oidc('workforce')` is `'oidc:workforce'`, `saml('corp')`
    `'saml:corp'`), or `'oidc:*'` / `'saml:*'`: each tenant's own provider of that kind, found by the email's
    domain, in a tenant App. */
type OidcProvider = `oidc:${string}`;
type SamlProvider = `saml:${string}`;
export type AppProvider = (typeof AUTH_PROVIDERS)[number] | OidcProvider | SamlProvider;
/** The name after `oidc:`: a config entry's name, lower-case, never one of the built-in providers'. */
export const OIDC_PROVIDER = /^oidc:([a-z][a-z0-9-]{0,39})$/;
export const TENANT_OIDC = 'oidc:*';
/** The name after `saml:`, as for `oidc:`. One namespace: an oidc and a saml entry never share a name. */
export const SAML_PROVIDER = /^saml:([a-z][a-z0-9-]{0,39})$/;
export const TENANT_SAML = 'saml:*';
/** A provider the config file names, either kind: the name after the colon. */
export const NAMED_PROVIDER = /^(?:oidc|saml):([a-z][a-z0-9-]{0,39})$/;
/** Each tenant's own providers, either kind. */
export const TENANT_PROVIDERS: readonly string[] = [TENANT_OIDC, TENANT_SAML];
export const SIGN_UP_MODES = ['open', 'invite'] as const;
/** Just-in-time sign-up: an account is made at its first sign-in through one of these providers, or with a
    verified email in one of these domains, or both when both are said. */
interface AppJustInTime {
  providers?: AppProvider[];
  domains?: string[];
}
export type AppSignUp = (typeof SIGN_UP_MODES)[number] | AppJustInTime;
/** A role an identity provider's claims give: a claim (a name, or a dotted path into one) and the values that
    mean the role, in `match`. Any listed value of any listed claim gives it, and only in a sign-in through
    `provider` (authored `claims: { provider: oidc('workforce'), … }`), or one of a list of them where the same
    role comes from several (`provider: [oidc('workforce'), saml('corp')]`). An App with one identity provider may
    leave it out and loading binds the rule to that one; an App with several must say (`claim-any-provider`). */
export interface AppClaimRule {
  provider?: AppProvider | AppProvider[];
  match: Record<string, string[]>;
}
/** Row scoping within the role grants: every row, a server-defined row policy, or tenant membership. */
export const ROW_SCOPES = ['all', 'policy', 'tenant'] as const;
export type AppRows = (typeof ROW_SCOPES)[number];

/** Whose context something belongs to in a tenant App with the platform realm
    (`auth.tenancy.platform`): a tenant's own, or the platform realm's, which
    reads across tenants. Absent means the App's own realm, `tenant`. */
const REALMS = ['tenant', 'platform'] as const;
export type AppRealm = (typeof REALMS)[number];
export function parseRealm(value: unknown, at: string): AppRealm {
  if (value !== 'tenant' && value !== 'platform') throw new Error(`${at} has a "realm" of "${String(value)}". Use "tenant" or "platform".`);
  return value;
}

/** What a tenant clone copies of a tenant-owned resource (`clone`): its rows
    always (`config`), or only when the clone asks for samples (`sample`). */
export const RESOURCE_CLONES = ['config', 'sample'] as const;
export type ResourceClone = (typeof RESOURCE_CLONES)[number];
/** `auth.tenancy`: what a tenant is called, the platform's table of tenants,
    and the platform realm. */
export interface AppTenancy {
  /** What one tenant is called in the UI ("Dealer"). Default "Tenant". */
  label?: string;
  /** The platform-owned resource with one row per tenant: the one platform
      resource a tenant row may reference, and only by its ownership column. */
  profile?: string;
  /** Columns of the tenant's profile row its members read, as `tenant.<column>` in queries, row scopes, `when` and
      handlers. Read once per request; a tenant with no row reads nulls. Needs `profile`. */
  shared?: string[];
  /** `false`: a tenant's members are not told who else is a member. Absent, any member reads the members' names and
      ids (never an address or a role), which is what `useTeam()` lists for a reader who does not manage the team. */
  team?: false;
  /** Tenant roles whose signed-in members read this tenant's read audit (`Settings -> Reads` and `useReadAudit()`),
      where a resource has `audit: { reads: true }`. Absent, the roles that edit its domains, else its branding. */
  readAudit?: string[];
  /** Declares the platform realm; its label names the platform context ("Lender"). `me` is who the word is there,
      as `auth.me` says it in a tenant's: a row of the platform's table of its staff, by the column holding their
      account id. Absent, `me` in the platform realm is nobody's row. */
  platform?: { label: string; me?: { from: string; column: string } };
}

/** How people sign in: what the auth runtime captures at startup, so changing it needs a restart. */
export interface AppSignIn {
  /** Local-first loopback-only zero-sign-in mode (`mode: 'local'`). Refuses non-loopback hosts and production. */
  mode?: 'local';
  /** How people sign in: email + password, and the social providers whose
      client id and secret the environment holds. Default: email. */
  providers: AppProvider[];
  /** `invite`: an admin creates accounts; `open`: anyone may sign up; `{ providers, domains }`: an account
      is made at its first sign-in through an identity provider, within those. Default: invite. */
  signUp: AppSignUp;
  /** The SQLite file sessions and accounts live in. Default: the mistri
      config directory, named for the app — never the app's own database and
      never the app directory, which is committed. */
  store?: string;
  /** The role a new account gets. Default: user. */
  defaultRole: string;
  /** Session timeout policy (`auth.session`): sliding idle window and/or hard absolute lifetime in seconds. */
  session?: AppSessionPolicy;
  /** Opt-in TOTP + backup-code MFA (`better-auth/plugins/two-factor`). */
  twoFactor?: boolean | Readonly<{ issuer?: string }>;
  /** Opt-in passwordless email magic-link sign-in (`better-auth/plugins/magic-link`). */
  magicLink?: boolean | Readonly<{ expiresIn?: number }>;
  /** Opt-in one-time email verification/sign-in codes (`better-auth/plugins/email-otp`). */
  emailOtp?: boolean | Readonly<{ expiresIn?: number; otpLength?: number }>;
  /** Opt-in WebAuthn passkeys (requires optional `@better-auth/passkey` package). */
  passkey?: boolean | Readonly<{ rpID?: string; rpName?: string }>;
  /** Profile self-edit rules (`auth.profile`): lock display name (`name: false`) or picture (`image: false`). */
  profile?: AppProfilePolicy;
  /** Password rules (`auth.password`): minimum length (8–128) and optional common-password refusal (`refuse: 'common'`). */
  password?: AppPasswordPolicy;
}

/** Parsed `auth.profile` self-edit policy. */
export interface AppProfilePolicy {
  readonly name?: boolean;
  readonly image?: boolean;
}

/** Parsed `auth.password` policy. */
export interface AppPasswordPolicy {
  readonly minLength?: number;
  readonly refuse?: 'common';
}

/** Parsed `auth.session` timeouts, in seconds. */
export interface AppSessionPolicy {
  readonly idleSeconds?: number;
  readonly absoluteSeconds?: number;
}

/**
 * `auth`: sign-in, and who may do what once signed in. Its grants are made
 * within the resource ceilings (`ResourceDef.access` and `fields`): one
 * ceiling model, with or without sign-in.
 */
export interface AppAuth extends AppSignIn {
  /** Row scoping within the grants. Default: all. */
  rows: AppRows;
  /** Default-deny grants within the resource ceilings, by role. Absent: a
      signed-in App with no grants, which scopes nothing. */
  roles?: Record<string, AppRoleGrant>;
  /** What a signed-out visitor reads (`auth.public`): these resources, read-only,
      narrowed by `fields`. Absent: a signed-out visitor opens only the landing
      and public forms. */
  public?: AppPublicGrant;
  /** The human check every public door asks first (`auth.challenge`): a verifier the commands module's `challenges`
      names (commands/challenges.ts). Absent: the doors rely on their ticket, honeypot and budgets. */
  challenge?: string;
  /** Tenancy (`auth.rows: 'tenant'`): what a tenant is called, its profile, and
      the platform realm. Absent: tenants only, no platform realm. */
  tenancy?: AppTenancy;
  /** Who `me` is as a row (appMe.ts): the table people are rows of, and its
      column holding their sign-in email — in a tenant App, their account's id, one row per membership.
      Absent, `me` is the email alone. */
  me?: { from: string; column: string; by?: 'account'; create?: { name?: string } };
}

/** A signed-out visitor's reads: every resource named, never `true`, and nothing written. */
export interface AppPublicGrant {
  read: string[];
  /** A narrowing of the column ceiling for signed-out visitors; reads only. */
  fields?: Record<string, AppFieldAccess>;
  /** Of `read`, the resources a visitor opens one record at a time, by its key, and never lists: a link's page, not a directory. */
  byKey?: string[];
  /** Optional ISR / CDN caching policy for anonymous public HTML pages (Preview). */
  cache?: import('./appPublicCache.js').AppPublicCache;
}

export interface AppRoleGrant {
  /** The role's name as people read it, wherever a screen names the role (accounts, grants, invitations); the id otherwise. */
  label?: string;
  /** The role whose grants it holds too. Its grants below already include them (appAuthGrants.ts inheritedGrants); the
      name says where they came from. */
  extends?: string;
  flags?: readonly import('./appFlagCapabilities.js').FlagCapability[];
  experiments?: readonly import('./appFlagCapabilities.js').ExperimentCapability[];
  /** true grants the App's ceiling, never every database resource. */
  read: boolean | string[];
  write: boolean | string[];
  /** Of what it writes, what the role makes new rows in: absent, all of it;
      false, none (it edits and never creates); a list, those. A table the list
      names that `write` does not is append-only for the role: it reads it and
      makes new rows there, and never edits or removes one. */
  create?: false | string[];
  /** Tables the role may export (a CSV/JSON file of every matching row): a grant of its own, which writing does not
      imply. Of what it reads. Absent (or authored `false`): none. */
  export?: string[];
  /** Explicit server command IDs only. Absent denies; never grants generic CRUD. */
  commands?: string[];
  /** Fixed actions this role may run on a resource it reads and does not
      write, by id (`{ pay_run: ['submit'] }`). The action's own
      `set`, `when` and reason are the whole of the write; never generic CRUD. */
  actions?: Record<string, string[]>;
  /** Operator reads this role may make: readiness, the support bundle and/or the durable workflows room. Absent denies. */
  operations?: OperationsGrantAction[];
  /** A narrowing of the column ceiling for this role. */
  fields?: Record<string, AppRoleFieldAccess>;
  /** With the platform realm, whose context the role holds: a tenant's or the
      platform's. Required on every role then; roles of the two realms never
      combine. A platform role edits only the platform's own writable rows
      (appTenancy.ts) and changes a tenant's through commands. */
  realm?: AppRealm;
  /** Authored as `operations: ['support']` on a tenant role: it may read its own dealer's support sessions: who
      entered, why, when, how it ended, and the field changes this role's own
      grants already let it read. Never the operator's email, the native
      session, a version or a MAC. Declared, never defaulted. */
  supportLog?: true;
  /** Authored as `operations: ['support']` on a platform role: it may read every dealer's support sessions, the one
      view where the operator's email appears. Declared, never defaulted. */
  supportAudit?: true;
  /** The identity provider's claims that give this role, re-read at every sign-in through an `oidc:` provider
      (auth/identityRoles.ts). A role with it is the provider's to give and take away. */
  claims?: AppClaimRule;
  /** A role only a service principal holds — a jobs module's principal, an App API token — never a person: a
      free-form page is offered to it only where the page names it, and it is never the default role or a
      claim's. Declared, never inferred: the jobs module is read after the App. */
  service?: true;
  /** A role the App's own public holds (a customer, a patient, a resident), who came for their own things: the shell
      offers its holder what they can use and none of the office's tools (appAudience.ts). It arranges and grants
      nothing: the grants above still decide every read and write. Declared, never inferred. */
  portal?: true;
}

export interface AppFieldAccess {
  /** Local column names, not reference paths. Complete primary keys stay readable. */
  read: string[];
  write?: string[];
}
/** A role's narrowing: `read` absent is the resource's own read ceiling, so the role narrows only `write`. */
export type AppRoleFieldAccess = Omit<AppFieldAccess, 'read'> & { read?: string[]; create?: string[] };

export const OPERATIONS_GRANT_ACTIONS = [
  'readiness',
  'support',
  'workflows',
  'jobs',
  'deliveries',
  'stores',
  'analytics',
  'agents',
] as const;
export type OperationsGrantAction = (typeof OPERATIONS_GRANT_ACTIONS)[number];

/** The sign-in half of `auth`, without its grants: what the auth runtime
    captures, and so what a reload may not change. Comparisons normalise
    both sides with it, so a runtime's captured settings and the App's
    `auth` are judged on the same four facts. */
export function signInOf(auth: AppSignIn): AppSignIn;
export function signInOf(auth: AppSignIn | undefined): AppSignIn | undefined;
export function signInOf(auth: AppSignIn | undefined): AppSignIn | undefined {
  if (!auth) return undefined;
  return {
    ...(auth.mode === undefined ? {} : { mode: auth.mode }),
    providers: auth.providers,
    signUp: auth.signUp,
    ...(auth.store === undefined ? {} : { store: auth.store }),
    defaultRole: auth.defaultRole,
    ...(auth.session === undefined ? {} : { session: auth.session }),
    ...(auth.twoFactor === undefined ? {} : { twoFactor: auth.twoFactor }),
    ...(auth.magicLink === undefined ? {} : { magicLink: auth.magicLink }),
    ...(auth.emailOtp === undefined ? {} : { emailOtp: auth.emailOtp }),
    ...(auth.passkey === undefined ? {} : { passkey: auth.passkey }),
    ...(auth.profile === undefined ? {} : { profile: auth.profile }),
    ...(auth.password === undefined ? {} : { password: auth.password }),
  };
}
