/** Fixed private API token extension: the tenant membership binding and the
 * OAuth authorization server's rows beside the token table
 * (sqliteApiTokenLayout.ts says what each holds). Core native auth meta and
 * the token store's own binding live in the shared `store_meta` table. JSON
 * canonicalization/role uniqueness and authority belong to the record codec,
 * not these storage constraints. No account FK or deletion cascade. */
import { RUNTIME_SCHEMA, runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import type { PostgresRelationDescription } from '../commands/postgresCommandJournal.js';

/** The token store's identity in `store_meta`. */
export const API_TOKEN_STORE_ID = 'api-tokens';

/* Both dialects' token stores are at this version. It is said here rather than in sqliteApiTokenLayout.ts because the
   PostgreSQL auth store loads this module on every startup path, `--mcp` included, and SQLite's layout need not come
   with it. */
export const API_TOKEN_STORE_VERSION = 1;

type ApiTokenStoreBinding = Readonly<{
  app_id: string;
  store_id: string;
  format: 'twa1';
}>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/;

/** Canonical JSON binding stored in `store_meta.binding_json` for the `api-tokens` store. */
export function encodeApiTokenStoreBinding(appId: string, storeId: string): string {
  return JSON.stringify({ app_id: appId, format: 'twa1', store_id: storeId });
}

/** Validates and parses the `api-tokens` binding JSON from `store_meta`. Returns null on any mismatch. */
export function parseApiTokenStoreBinding(bindingJson: string | null): ApiTokenStoreBinding | null {
  if (typeof bindingJson !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bindingJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed);
  if (keys.length !== 3) return null;
  const record = parsed as Record<string, unknown>;
  const { app_id, store_id, format } = record;
  if (format !== 'twa1') return null;
  if (
    typeof app_id !== 'string' ||
    app_id.length === 0 ||
    Buffer.byteLength(app_id, 'utf8') > 256 ||
    app_id !== app_id.trim() ||
    /[\p{Cc}\p{Cs}]/u.test(app_id)
  )
    return null;
  if (typeof store_id !== 'string' || !UUID_PATTERN.test(store_id)) return null;
  return Object.freeze({ app_id, store_id, format: 'twa1' });
}

/* The tables sit in the runtime schema beside the sign-in store's, under the same `auth_` prefix
   (postgresAuthStore.ts), so the one attestation of `auth_` relations covers both. */
const t = (name: string) => runtimeTable('postgres', name);
const whitespace = [
  9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279,
]
  .map((code) => `chr(${code})`)
  .join(' || ');
const text = (name: string, max: number, nullable = false) =>
  `${name} text COLLATE "C"${nullable ? '' : ' NOT NULL'} CHECK (${nullable ? `${name} IS NULL OR ` : ''}(octet_length(${name}) BETWEEN 1 AND ${max} AND ${name} = btrim(${name}, ${whitespace}) AND ${name} !~ ('[' || chr(1) || '-' || chr(31) || chr(127) || '-' || chr(159) || ']')))`;
const uuid = (name: string) =>
  `${text(name, 36)} CHECK (${name} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')`;
const instant = (name: string, nullable = false) =>
  `${name} bigint${nullable ? '' : ' NOT NULL'} CHECK (${nullable ? `${name} IS NULL OR ` : ''}(${name} BETWEEN 0 AND 8640000000000000))`;

const nullableUuid = (name: string) =>
  `${text(name, 36, true)} CHECK (${name} IS NULL OR ${name} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')`;
const digest = (name: string) => `${text(name, 64)} CHECK (${name} ~ '^[0-9a-f]{64}$')`;
const apiVersion = (name: string, nullable = false) =>
  `${name} bigint${nullable ? '' : ' NOT NULL'} CHECK (${nullable ? `${name} IS NULL OR ` : ''}(${name} BETWEEN 1 AND 9007199254740991))`;
const roles = (name: string, nullable = false) =>
  `${text(name, 131072, nullable)} CHECK (${nullable ? `${name} IS NULL OR ` : ''}(jsonb_typeof(${name}::jsonb) = 'array' AND jsonb_array_length(${name}::jsonb) BETWEEN 1 AND 128))`;
const tenantColumns = `${text('tenant_id', 128, true)} CHECK (tenant_id IS NULL OR tenant_id ~ '^[a-z0-9][a-z0-9_-]{0,127}$'),
  ${text('membership_id', 3072, true)},
  ${text('membership_version', 128, true)} CHECK (membership_version IS NULL OR membership_version ~ '^[1-9][0-9]{0,127}$')`;
const tenantBound = 'CHECK ((tenant_id IS NULL) = (membership_id IS NULL) AND (tenant_id IS NULL) = (membership_version IS NULL))';
/* An account token is bound to a tenant through its membership or not at all, and a tenant service token (api.service)
   is bound to its tenant with no membership, because no person stands behind it. The OAuth rows keep the plain binding. */
const tokenTenantBound =
  "CHECK (((tenant_id IS NULL) = (membership_id IS NULL) AND (tenant_id IS NULL) = (membership_version IS NULL)) OR (subject_kind = 'service' AND tenant_id IS NOT NULL AND membership_id IS NULL AND membership_version IS NULL))";
/** A service subject is a role name or a jobs principal. */
const serviceSubject = "CHECK (subject_kind <> 'service' OR subject_id ~ '^[a-z][a-z0-9_-]{0,62}$')";

/** A row-scoped token's scope: a declared scope's name, its key, and a `$scope` child's parent token. */
const scopeColumns = [
  `${text('scope_name', 64, true)} CHECK (scope_name IS NULL OR scope_name ~ '^[A-Za-z_][A-Za-z0-9_]{0,63}$')`,
  `${text('scope_key', 256, true)}`,
  `${text('scope_parent_id', 36, true)} CHECK (scope_parent_id IS NULL OR scope_parent_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')`,
];
const scopeBound = 'CHECK ((scope_name IS NULL) = (scope_key IS NULL) AND (scope_name IS NOT NULL OR scope_parent_id IS NULL))';

const scopeParentIndex = `CREATE INDEX auth_api_token_scope_parent_idx ON ${t('auth_api_token')} (scope_parent_id)`;
const oauthGrantIndex = `CREATE INDEX auth_api_token_oauth_grant_idx ON ${t('auth_api_token')} (oauth_grant_id)`;

export function postgresApiTokenDdl(): readonly string[] {
  return Object.freeze([
    `CREATE TABLE ${t('auth_oauth_client')} (
  ${text('client_id', 41)} CHECK (client_id ~ '^twc1[.][0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') PRIMARY KEY,
  ${text('name', 400, true)},
  ${text('redirect_uris_json', 16384)} CHECK (jsonb_typeof(redirect_uris_json::jsonb) = 'array' AND jsonb_array_length(redirect_uris_json::jsonb) BETWEEN 1 AND 5),
  ${instant('created_at')},
  ${instant('consented_at', true)},
  CHECK (consented_at IS NULL OR consented_at >= created_at)
)`,
    `CREATE TABLE ${t('auth_oauth_grant')} (
  ${uuid('grant_id')} PRIMARY KEY,
  ${text('client_id', 41)} REFERENCES ${t('auth_oauth_client')} (client_id),
  ${text('subject', 3072)},
  ${text('app_id', 256)},
  ${apiVersion('version')},
  ${roles('roles_json')},
  ${tenantColumns},
  ${instant('created_at')},
  ${instant('expires_at')},
  ${instant('revoked_at', true)},
  ${tenantBound},
  CHECK (expires_at > created_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
)`,
    `CREATE TABLE ${t('auth_api_token')} (
  ${uuid('token_id')} PRIMARY KEY,
  ${text('app_id', 256)},
  ${text('subject_kind', 7)} CHECK (subject_kind IN ('account', 'service')),
  ${text('subject_id', 3072)},
  ${text('label', 512)},
  ${text('roles_json', 131072)} CHECK (jsonb_typeof(roles_json::jsonb) = 'array' AND jsonb_array_length(roles_json::jsonb) BETWEEN 1 AND 128),
  ${text('operations_json', 131072, true)} CHECK (operations_json IS NULL OR (jsonb_typeof(operations_json::jsonb) = 'array' AND jsonb_array_length(operations_json::jsonb) BETWEEN 0 AND 1024)),
  ${instant('created_at')},
  ${text('created_by', 3072)},
  ${instant('expires_at')},
  ${instant('revoked_at', true)},
  ${text('revoked_by', 3072, true)},
  ${instant('last_used_at', true)},
  ${text('format', 4)} CHECK (format = 'twa1'),
  ${text('digest', 64)} CHECK (digest ~ '^[0-9a-f]{64}$'),
  ${text('version', 128)} CHECK (version ~ '^[1-9][0-9]{0,127}$'),
  ${text('tenant_id', 128, true)} CHECK (tenant_id IS NULL OR tenant_id ~ '^[a-z0-9][a-z0-9_-]{0,127}$'),
  ${text('membership_id', 3072, true)},
  ${text('membership_version', 128, true)} CHECK (membership_version IS NULL OR membership_version ~ '^[1-9][0-9]{0,127}$'),
  ${scopeColumns.join(',\n  ')},
  ${nullableUuid('oauth_grant_id')} REFERENCES ${t('auth_oauth_grant')} (grant_id),
  ${apiVersion('oauth_api_version', true)},
  ${tokenTenantBound},
  CHECK (expires_at > created_at),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CHECK (last_used_at IS NULL OR last_used_at >= created_at),
  ${serviceSubject},
  ${scopeBound},
  CHECK ((oauth_grant_id IS NULL) = (oauth_api_version IS NULL))
)`,
    `CREATE TABLE ${t('auth_oauth_credential')} (
  ${digest('digest')} PRIMARY KEY,
  ${text('kind', 7)} CHECK (kind IN ('code', 'refresh')),
  ${nullableUuid('grant_id')} REFERENCES ${t('auth_oauth_grant')} (grant_id),
  ${text('client_id', 41, true)} REFERENCES ${t('auth_oauth_client')} (client_id),
  ${text('subject', 3072, true)},
  ${text('redirect_uri', 2048, true)},
  ${text('challenge', 43, true)} CHECK (challenge IS NULL OR challenge ~ '^[A-Za-z0-9_-]{43}$'),
  ${text('app_id', 256, true)},
  ${apiVersion('version', true)},
  ${roles('roles_json', true)},
  ${tenantColumns},
  ${instant('issued_at', true)},
  ${instant('expires_at', true)},
  ${instant('used_at', true)},
  ${tenantBound},
  CHECK (kind <> 'refresh' OR (grant_id IS NOT NULL AND issued_at IS NOT NULL AND (used_at IS NULL OR used_at >= issued_at) AND client_id IS NULL AND subject IS NULL AND redirect_uri IS NULL AND challenge IS NULL AND app_id IS NULL AND version IS NULL AND roles_json IS NULL AND tenant_id IS NULL AND expires_at IS NULL)),
  CHECK (kind <> 'code' OR (client_id IS NOT NULL AND subject IS NOT NULL AND redirect_uri IS NOT NULL AND challenge IS NOT NULL AND app_id IS NOT NULL AND version IS NOT NULL AND roles_json IS NOT NULL AND expires_at IS NOT NULL AND issued_at IS NULL AND (grant_id IS NULL OR used_at IS NOT NULL)))
)`,
    scopeParentIndex,
    oauthGrantIndex,
    `CREATE INDEX auth_oauth_grant_subject_idx ON ${t('auth_oauth_grant')} (subject)`,
    `CREATE INDEX auth_oauth_credential_grant_idx ON ${t('auth_oauth_credential')} (grant_id)`,
  ]);
}

/** Fixed description, never learned from a deployment. A fresh copy on every call. */
export function postgresApiTokenCatalog(): readonly PostgresRelationDescription[] {
  return structuredClone([tokenRelation(), ...oauthPinned()].sort((a, b) => byCodeUnit(a.name, b.name)));
}

/* PostgreSQL's deparsed spelling of the DDL helpers above, as pg_get_constraintdef
   prints them: each binary operator parenthesized, BETWEEN as two comparisons, a
   literal past int4 cast to bigint. */
const deparsedWhitespace = [
  9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279,
].reduce((chain, code, index) => (index === 0 ? `chr(${code})` : `(${chain} || chr(${code}))`), '');
const deparsedControls = "((((((('['::text || chr(1)) || '-'::text) || chr(31)) || chr(127)) || '-'::text) || chr(159)) || ']'::text)";
const textCheck = (name: string, max: number, nullable = false) => {
  const body = `((((octet_length(${name}) >= 1) AND (octet_length(${name}) <= ${max})) AND (${name} = btrim(${name}, ${deparsedWhitespace}))) AND (${name} !~ ${deparsedControls}))`;
  return nullable ? `CHECK (((${name} IS NULL) OR ${body}))` : `CHECK (${body})`;
};
const between = (name: string, low: number, high: string) => `((${name} >= ${low}) AND (${name} <= '${high}'::bigint))`;
const instantCheck = (name: string, nullable = false) =>
  nullable ? `CHECK (((${name} IS NULL) OR ${between(name, 0, '8640000000000000')}))` : `CHECK (${between(name, 0, '8640000000000000')})`;
const apiVersionCheck = (name: string, nullable = false) =>
  nullable ? `CHECK (((${name} IS NULL) OR ${between(name, 1, '9007199254740991')}))` : `CHECK (${between(name, 1, '9007199254740991')})`;
const matchCheck = (name: string, pattern: string, nullable = false) =>
  nullable ? `CHECK (((${name} IS NULL) OR (${name} ~ '${pattern}'::text)))` : `CHECK ((${name} ~ '${pattern}'::text))`;
const arrayCheck = (name: string, low: number, high: number, nullable = false) => {
  const body = `((jsonb_typeof((${name})::jsonb) = 'array'::text) AND ((jsonb_array_length((${name})::jsonb) >= ${low}) AND (jsonb_array_length((${name})::jsonb) <= ${high})))`;
  return nullable ? `CHECK (((${name} IS NULL) OR ${body}))` : `CHECK (${body})`;
};
const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
const tenantChecks = [
  textCheck('tenant_id', 128, true),
  matchCheck('tenant_id', '^[a-z0-9][a-z0-9_-]{0,127}$', true),
  textCheck('membership_id', 3072, true),
  textCheck('membership_version', 128, true),
  matchCheck('membership_version', '^[1-9][0-9]{0,127}$', true),
  'CHECK ((((tenant_id IS NULL) = (membership_id IS NULL)) AND ((tenant_id IS NULL) = (membership_version IS NULL))))',
];
type Column = PostgresRelationDescription['columns'][number];
const textColumn = (name: string, notnull = true): Column => ({ name, type: 'text', notnull, collation: 'C', default: null });
const bigintColumn = (name: string, notnull = true): Column => ({ name, type: 'bigint', notnull, collation: null, default: null });
const tenantColumnsPinned = [textColumn('tenant_id', false), textColumn('membership_id', false), textColumn('membership_version', false)];
const relation = (name: string, columns: Column[], constraints: string[], indexes: string[]): PostgresRelationDescription => ({
  schema: RUNTIME_SCHEMA,
  name,
  kind: 'r',
  rls: false,
  columns,
  constraints: [...constraints].sort(byCodeUnit),
  indexes: [...indexes].sort(byCodeUnit),
  triggers: 0,
  rules: 0,
  policies: 0,
});
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const primary = (table: string, column: string) => [
  `PRIMARY KEY (${column})`,
  `CREATE UNIQUE INDEX ${table}_pkey ON ${RUNTIME_SCHEMA}.${table} USING btree (${column})`,
];
const secondary = (table: string, column: string, name: string) =>
  `CREATE INDEX ${name} ON ${RUNTIME_SCHEMA}.${table} USING btree (${column})`;

function scopePinned(): string[] {
  return [
    textCheck('scope_name', 64, true),
    matchCheck('scope_name', '^[A-Za-z_][A-Za-z0-9_]{0,63}$', true),
    textCheck('scope_key', 256, true),
    textCheck('scope_parent_id', 36, true),
    matchCheck('scope_parent_id', UUID, true),
    'CHECK ((((scope_name IS NULL) = (scope_key IS NULL)) AND ((scope_name IS NOT NULL) OR (scope_parent_id IS NULL))))',
  ];
}

/** Exported for the spelling check against the captured token table. */
export const deparsedTextCheck = textCheck;

function tokenRelation(): PostgresRelationDescription {
  return relation(
    'auth_api_token',
    [
      textColumn('token_id'),
      textColumn('app_id'),
      textColumn('subject_kind'),
      textColumn('subject_id'),
      textColumn('label'),
      textColumn('roles_json'),
      textColumn('operations_json', false),
      bigintColumn('created_at'),
      textColumn('created_by'),
      bigintColumn('expires_at'),
      bigintColumn('revoked_at', false),
      textColumn('revoked_by', false),
      bigintColumn('last_used_at', false),
      textColumn('format'),
      textColumn('digest'),
      textColumn('version'),
      ...tenantColumnsPinned,
      textColumn('scope_name', false),
      textColumn('scope_key', false),
      textColumn('scope_parent_id', false),
      textColumn('oauth_grant_id', false),
      bigintColumn('oauth_api_version', false),
    ],
    [
      textCheck('token_id', 36),
      matchCheck('token_id', UUID),
      textCheck('app_id', 256),
      textCheck('subject_kind', 7),
      "CHECK ((subject_kind = ANY (ARRAY['account'::text, 'service'::text])))",
      textCheck('subject_id', 3072),
      textCheck('label', 512),
      textCheck('roles_json', 131072),
      arrayCheck('roles_json', 1, 128),
      textCheck('operations_json', 131072, true),
      arrayCheck('operations_json', 0, 1024, true),
      instantCheck('created_at'),
      textCheck('created_by', 3072),
      instantCheck('expires_at'),
      instantCheck('revoked_at', true),
      textCheck('revoked_by', 3072, true),
      instantCheck('last_used_at', true),
      textCheck('format', 4),
      "CHECK ((format = 'twa1'::text))",
      textCheck('digest', 64),
      matchCheck('digest', '^[0-9a-f]{64}$'),
      textCheck('version', 128),
      matchCheck('version', '^[1-9][0-9]{0,127}$'),
      textCheck('tenant_id', 128, true),
      matchCheck('tenant_id', '^[a-z0-9][a-z0-9_-]{0,127}$', true),
      textCheck('membership_id', 3072, true),
      textCheck('membership_version', 128, true),
      matchCheck('membership_version', '^[1-9][0-9]{0,127}$', true),
      ...scopePinned(),
      textCheck('oauth_grant_id', 36, true),
      matchCheck('oauth_grant_id', UUID, true),
      apiVersionCheck('oauth_api_version', true),
      "CHECK (((((tenant_id IS NULL) = (membership_id IS NULL)) AND ((tenant_id IS NULL) = (membership_version IS NULL))) OR ((subject_kind = 'service'::text) AND (tenant_id IS NOT NULL) AND (membership_id IS NULL) AND (membership_version IS NULL))))",
      'CHECK ((expires_at > created_at))',
      'CHECK (((revoked_at IS NULL) = (revoked_by IS NULL)))',
      'CHECK (((revoked_at IS NULL) OR (revoked_at >= created_at)))',
      'CHECK (((last_used_at IS NULL) OR (last_used_at >= created_at)))',
      "CHECK (((subject_kind <> 'service'::text) OR (subject_id ~ '^[a-z][a-z0-9_-]{0,62}$'::text)))",
      'CHECK (((oauth_grant_id IS NULL) = (oauth_api_version IS NULL)))',
      primary('auth_api_token', 'token_id')[0],
      'FOREIGN KEY (oauth_grant_id) REFERENCES auth_oauth_grant(grant_id)',
    ],
    [
      primary('auth_api_token', 'token_id')[1],
      secondary('auth_api_token', 'scope_parent_id', 'auth_api_token_scope_parent_idx'),
      secondary('auth_api_token', 'oauth_grant_id', 'auth_api_token_oauth_grant_idx'),
    ],
  );
}

function oauthPinned(): PostgresRelationDescription[] {
  return [
    relation(
      'auth_oauth_client',
      [
        textColumn('client_id'),
        textColumn('name', false),
        textColumn('redirect_uris_json'),
        bigintColumn('created_at'),
        bigintColumn('consented_at', false),
      ],
      [
        textCheck('client_id', 41),
        matchCheck('client_id', '^twc1[.][0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
        textCheck('name', 400, true),
        textCheck('redirect_uris_json', 16384),
        arrayCheck('redirect_uris_json', 1, 5),
        instantCheck('created_at'),
        instantCheck('consented_at', true),
        'CHECK (((consented_at IS NULL) OR (consented_at >= created_at)))',
        primary('auth_oauth_client', 'client_id')[0],
      ],
      [primary('auth_oauth_client', 'client_id')[1]],
    ),
    relation(
      'auth_oauth_credential',
      [
        textColumn('digest'),
        textColumn('kind'),
        textColumn('grant_id', false),
        textColumn('client_id', false),
        textColumn('subject', false),
        textColumn('redirect_uri', false),
        textColumn('challenge', false),
        textColumn('app_id', false),
        bigintColumn('version', false),
        textColumn('roles_json', false),
        ...tenantColumnsPinned,
        bigintColumn('issued_at', false),
        bigintColumn('expires_at', false),
        bigintColumn('used_at', false),
      ],
      [
        textCheck('digest', 64),
        matchCheck('digest', '^[0-9a-f]{64}$'),
        textCheck('kind', 7),
        "CHECK ((kind = ANY (ARRAY['code'::text, 'refresh'::text])))",
        textCheck('grant_id', 36, true),
        matchCheck('grant_id', UUID, true),
        textCheck('client_id', 41, true),
        textCheck('subject', 3072, true),
        textCheck('redirect_uri', 2048, true),
        textCheck('challenge', 43, true),
        matchCheck('challenge', '^[A-Za-z0-9_-]{43}$', true),
        textCheck('app_id', 256, true),
        apiVersionCheck('version', true),
        textCheck('roles_json', 131072, true),
        arrayCheck('roles_json', 1, 128, true),
        ...tenantChecks,
        instantCheck('issued_at', true),
        instantCheck('expires_at', true),
        instantCheck('used_at', true),
        "CHECK (((kind <> 'refresh'::text) OR ((grant_id IS NOT NULL) AND (issued_at IS NOT NULL) AND ((used_at IS NULL) OR (used_at >= issued_at)) AND (client_id IS NULL) AND (subject IS NULL) AND (redirect_uri IS NULL) AND (challenge IS NULL) AND (app_id IS NULL) AND (version IS NULL) AND (roles_json IS NULL) AND (tenant_id IS NULL) AND (expires_at IS NULL))))",
        "CHECK (((kind <> 'code'::text) OR ((client_id IS NOT NULL) AND (subject IS NOT NULL) AND (redirect_uri IS NOT NULL) AND (challenge IS NOT NULL) AND (app_id IS NOT NULL) AND (version IS NOT NULL) AND (roles_json IS NOT NULL) AND (expires_at IS NOT NULL) AND (issued_at IS NULL) AND ((grant_id IS NULL) OR (used_at IS NOT NULL)))))",
        primary('auth_oauth_credential', 'digest')[0],
        'FOREIGN KEY (client_id) REFERENCES auth_oauth_client(client_id)',
        'FOREIGN KEY (grant_id) REFERENCES auth_oauth_grant(grant_id)',
      ],
      [primary('auth_oauth_credential', 'digest')[1], secondary('auth_oauth_credential', 'grant_id', 'auth_oauth_credential_grant_idx')],
    ),
    relation(
      'auth_oauth_grant',
      [
        textColumn('grant_id'),
        textColumn('client_id'),
        textColumn('subject'),
        textColumn('app_id'),
        bigintColumn('version'),
        textColumn('roles_json'),
        ...tenantColumnsPinned,
        bigintColumn('created_at'),
        bigintColumn('expires_at'),
        bigintColumn('revoked_at', false),
      ],
      [
        textCheck('grant_id', 36),
        matchCheck('grant_id', UUID),
        textCheck('client_id', 41),
        textCheck('subject', 3072),
        textCheck('app_id', 256),
        apiVersionCheck('version'),
        textCheck('roles_json', 131072),
        arrayCheck('roles_json', 1, 128),
        ...tenantChecks,
        instantCheck('created_at'),
        instantCheck('expires_at'),
        instantCheck('revoked_at', true),
        'CHECK ((expires_at > created_at))',
        'CHECK (((revoked_at IS NULL) OR (revoked_at >= created_at)))',
        primary('auth_oauth_grant', 'grant_id')[0],
        'FOREIGN KEY (client_id) REFERENCES auth_oauth_client(client_id)',
      ],
      [primary('auth_oauth_grant', 'grant_id')[1], secondary('auth_oauth_grant', 'subject', 'auth_oauth_grant_subject_idx')],
    ),
  ];
}
