/** Fixed private token extension: the tenant membership binding and the
 * OAuth 2.1 authorization server's rows (server/auth/oauthServer.ts): the
 * registered clients, the grants a person consented to, the one-time codes
 * and rotating refresh digests (`__mistri_oauth_credential`), and the bearer
 * / OAuth access tokens (`__mistri_api_token`). No provisioning or caller-defined
 * objects. JSON canonical form, Unicode/trim semantics and grants remain
 * codec/owner checks; these physical constraints never constitute token authorization. */
import { STORE_META_TABLE } from '@mistriwork/engine/adapters/storeMeta.js';
import {
  API_TOKEN_STORE_ID,
  API_TOKEN_STORE_VERSION,
  encodeApiTokenStoreBinding,
  parseApiTokenStoreBinding,
} from './postgresApiTokenLayout.js';

export { API_TOKEN_STORE_ID, API_TOKEN_STORE_VERSION, encodeApiTokenStoreBinding, parseApiTokenStoreBinding };
export const SQLITE_API_TOKEN_TABLES = Object.freeze({
  meta: STORE_META_TABLE,
  token: '__mistri_api_token',
  client: '__mistri_oauth_client',
  grant: '__mistri_oauth_grant',
  credential: '__mistri_oauth_credential',
});
const whitespace = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)';
const text = (name: string, max: number, nullable = false) =>
  `${name} TEXT COLLATE BINARY${nullable ? '' : ' NOT NULL'} CHECK (${nullable ? `${name} IS NULL OR ` : ''}(typeof(${name}) = 'text' AND instr(${name}, char(0)) = 0 AND ${name} NOT GLOB ('*[' || char(1) || '-' || char(31) || char(127) || '-' || char(159) || ']*') AND ${name} = trim(${name}, ${whitespace}) AND length(CAST(${name} AS BLOB)) BETWEEN 1 AND ${max}))`;
const hex = '[0-9a-f]';
const uuidPattern = `${hex.repeat(8)}-${hex.repeat(4)}-4${hex.repeat(3)}-[89ab]${hex.repeat(3)}-${hex.repeat(12)}`;
// The not-null spelling is exact, character for character: the catalog check compares the text.
const uuid = (name: string, nullable = false) =>
  nullable
    ? `${text(name, 36, true)} CHECK (${name} IS NULL OR (length(${name}) = 36 AND ${name} GLOB '${uuidPattern}'))`
    : `${text(name, 36)} CHECK (length(${name}) = 36 AND ${name} GLOB '${uuidPattern}')`;
const instant = (name: string, nullable = false) =>
  `${name} INTEGER${nullable ? '' : ' NOT NULL'} CHECK (${nullable ? `${name} IS NULL OR ` : ''}(typeof(${name}) = 'integer' AND ${name} BETWEEN 0 AND 8640000000000000))`;
const digest = (name: string) => `${text(name, 64)} CHECK (length(${name}) = 64 AND ${name} NOT GLOB '*[^0-9a-f]*')`;
/** An App API version: a positive safe integer, as the App declares it. */
const apiVersion = (name: string, nullable = false) =>
  `${name} INTEGER${nullable ? '' : ' NOT NULL'} CHECK (${nullable ? `${name} IS NULL OR ` : ''}(typeof(${name}) = 'integer' AND ${name} BETWEEN 1 AND 9007199254740991))`;
const roles = (name: string, nullable = false) =>
  `${text(name, 131072, nullable)} CHECK (${nullable ? `${name} IS NULL OR ` : ''}(json_valid(${name}) AND json_type(${name}) = 'array' AND json_array_length(${name}) BETWEEN 1 AND 128))`;
/** The tenant membership binding, as the token table spells it. */
const tenantColumns = [
  `${text('tenant_id', 128, true)} CHECK (tenant_id IS NULL OR (tenant_id GLOB '[a-z0-9]*' AND tenant_id NOT GLOB '*[^a-z0-9_-]*'))`,
  `${text('membership_id', 3072, true)}`,
  `${text('membership_version', 128, true)} CHECK (membership_version IS NULL OR (membership_version GLOB '[1-9]*' AND membership_version NOT GLOB '*[^0-9]*'))`,
];
const tenantBound = 'CHECK ((tenant_id IS NULL) = (membership_id IS NULL) AND (tenant_id IS NULL) = (membership_version IS NULL))';
/* A tenant service token (api.service) is bound to its tenant with no membership, because no person stands behind it. */
const tokenTenantBound =
  "CHECK (((tenant_id IS NULL) = (membership_id IS NULL) AND (tenant_id IS NULL) = (membership_version IS NULL)) OR (subject_kind = 'service' AND tenant_id IS NOT NULL AND membership_id IS NULL AND membership_version IS NULL))";
/** A row-scoped token's scope: a declared scope's name, its key, and a `$scope` child's parent token. */
const scopeColumns = [
  `${text('scope_name', 64, true)} CHECK (scope_name IS NULL OR (scope_name GLOB '[A-Za-z_]*' AND scope_name NOT GLOB '*[^A-Za-z0-9_]*'))`,
  `${text('scope_key', 256, true)}`,
  `${uuid('scope_parent_id', true)}`,
];
const scopeBound = 'CHECK ((scope_name IS NULL) = (scope_key IS NULL) AND (scope_name IS NOT NULL OR scope_parent_id IS NULL))';
const tables = SQLITE_API_TOKEN_TABLES;

const CLIENT_DDL = `CREATE TABLE "${tables.client}" (
  ${text('client_id', 41)} CHECK (length(client_id) = 41 AND client_id GLOB 'twc1.${uuidPattern}') PRIMARY KEY,
  ${text('name', 400, true)},
  ${text('redirect_uris_json', 16384)} CHECK (json_valid(redirect_uris_json) AND json_type(redirect_uris_json) = 'array' AND json_array_length(redirect_uris_json) BETWEEN 1 AND 5),
  ${instant('created_at')},
  ${instant('consented_at', true)},
  CHECK (consented_at IS NULL OR consented_at >= created_at)
)`;

const GRANT_DDL = `CREATE TABLE "${tables.grant}" (
  ${uuid('grant_id')} PRIMARY KEY,
  ${text('client_id', 41)} REFERENCES "${tables.client}" (client_id),
  ${text('subject', 3072)},
  ${text('app_id', 256)},
  ${apiVersion('version')},
  ${roles('roles_json')},
  ${tenantColumns.join(',\n  ')},
  ${instant('created_at')},
  ${instant('expires_at')},
  ${instant('revoked_at', true)},
  ${tenantBound},
  CHECK (expires_at > created_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
)`;

const TOKEN_DDL = `CREATE TABLE "${tables.token}" (
  ${uuid('token_id')} PRIMARY KEY,
  ${text('app_id', 256)},
  ${text('subject_kind', 7)} CHECK (subject_kind IN ('account', 'service')),
  ${text('subject_id', 3072)},
  ${text('label', 512)},
  ${text('roles_json', 131072)} CHECK (json_valid(roles_json) AND json_type(roles_json) = 'array' AND json_array_length(roles_json) BETWEEN 1 AND 128),
  ${text('operations_json', 131072, true)} CHECK (operations_json IS NULL OR (json_valid(operations_json) AND json_type(operations_json) = 'array' AND json_array_length(operations_json) BETWEEN 0 AND 1024)),
  ${instant('created_at')},
  ${text('created_by', 3072)},
  ${instant('expires_at')},
  ${instant('revoked_at', true)},
  ${text('revoked_by', 3072, true)},
  ${instant('last_used_at', true)},
  ${text('format', 4)} CHECK (format = 'twa1'),
  ${text('digest', 64)} CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  ${text('version', 128)} CHECK (version GLOB '[1-9]*' AND version NOT GLOB '*[^0-9]*'),
  ${text('tenant_id', 128, true)} CHECK (tenant_id IS NULL OR (tenant_id GLOB '[a-z0-9]*' AND tenant_id NOT GLOB '*[^a-z0-9_-]*')),
  ${text('membership_id', 3072, true)},
  ${text('membership_version', 128, true)} CHECK (membership_version IS NULL OR (membership_version GLOB '[1-9]*' AND membership_version NOT GLOB '*[^0-9]*')),
  ${scopeColumns.join(',\n  ')},
  ${uuid('oauth_grant_id', true)} REFERENCES "${tables.grant}" (grant_id),
  ${apiVersion('oauth_api_version', true)},
  ${tokenTenantBound},
  CHECK (expires_at > created_at),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CHECK (last_used_at IS NULL OR last_used_at >= created_at),
  CHECK (subject_kind <> 'service' OR (length(subject_id) BETWEEN 1 AND 63 AND subject_id GLOB '[a-z]*' AND subject_id NOT GLOB '*[^a-z0-9_-]*')),
  ${scopeBound},
  CHECK ((oauth_grant_id IS NULL) = (oauth_api_version IS NULL))
)`;

const CREDENTIAL_DDL = `CREATE TABLE "${tables.credential}" (
  ${digest('digest')} PRIMARY KEY,
  ${text('kind', 7)} CHECK (kind IN ('code', 'refresh')),
  ${uuid('grant_id', true)} REFERENCES "${tables.grant}" (grant_id),
  ${text('client_id', 41, true)} REFERENCES "${tables.client}" (client_id),
  ${text('subject', 3072, true)},
  ${text('redirect_uri', 2048, true)},
  ${text('challenge', 43, true)} CHECK (challenge IS NULL OR (length(challenge) = 43 AND challenge NOT GLOB '*[^A-Za-z0-9_-]*')),
  ${text('app_id', 256, true)},
  ${apiVersion('version', true)},
  ${roles('roles_json', true)},
  ${tenantColumns.join(',\n  ')},
  ${instant('issued_at', true)},
  ${instant('expires_at', true)},
  ${instant('used_at', true)},
  ${tenantBound},
  CHECK (kind <> 'refresh' OR (grant_id IS NOT NULL AND issued_at IS NOT NULL AND (used_at IS NULL OR used_at >= issued_at) AND client_id IS NULL AND subject IS NULL AND redirect_uri IS NULL AND challenge IS NULL AND app_id IS NULL AND version IS NULL AND roles_json IS NULL AND tenant_id IS NULL AND expires_at IS NULL)),
  CHECK (kind <> 'code' OR (client_id IS NOT NULL AND subject IS NOT NULL AND redirect_uri IS NOT NULL AND challenge IS NOT NULL AND app_id IS NOT NULL AND version IS NOT NULL AND roles_json IS NOT NULL AND expires_at IS NOT NULL AND issued_at IS NULL AND (grant_id IS NULL OR used_at IS NOT NULL)))
)`;

const SCOPE_PARENT_INDEX = `CREATE INDEX "${tables.token}_scope_parent" ON "${tables.token}" (scope_parent_id)`;
const OAUTH_GRANT_INDEX = `CREATE INDEX "${tables.token}_oauth_grant" ON "${tables.token}" (oauth_grant_id)`;
const GRANT_SUBJECT_INDEX = `CREATE INDEX "${tables.grant}_subject" ON "${tables.grant}" (subject)`;
const CREDENTIAL_GRANT_INDEX = `CREATE INDEX "${tables.credential}_grant" ON "${tables.credential}" (grant_id)`;

export const SQLITE_API_TOKEN_DDL = Object.freeze([
  CLIENT_DDL,
  GRANT_DDL,
  TOKEN_DDL,
  CREDENTIAL_DDL,
  SCOPE_PARENT_INDEX,
  OAUTH_GRANT_INDEX,
  GRANT_SUBJECT_INDEX,
  CREDENTIAL_GRANT_INDEX,
]);

type Entry = Readonly<{ type: string; name: string; tbl_name: string; sql: string | null }>;
const byCatalog = (a: Entry, b: Entry) => (a.type < b.type ? -1 : a.type > b.type ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const tableEntry = (name: string, sql: string): Entry => Object.freeze({ type: 'table', name, tbl_name: name, sql });
const autoindex = (table: string): Entry =>
  Object.freeze({ type: 'index', name: `sqlite_autoindex_${table}_1`, tbl_name: table, sql: null });
const indexEntry = (sql: string): Entry => {
  const [, name, table] = /^CREATE INDEX "([^"]+)" ON "([^"]+)"/.exec(sql)!;
  return Object.freeze({ type: 'index', name, tbl_name: table, sql });
};

/** Exact native sqlite_schema expectations for the 4 consolidated API token + OAuth tables and their indexes. */
export const SQLITE_API_TOKEN_CATALOG: readonly Entry[] = Object.freeze(
  [
    tableEntry(tables.client, CLIENT_DDL),
    tableEntry(tables.grant, GRANT_DDL),
    tableEntry(tables.token, TOKEN_DDL),
    tableEntry(tables.credential, CREDENTIAL_DDL),
    autoindex(tables.client),
    autoindex(tables.grant),
    autoindex(tables.token),
    autoindex(tables.credential),
    indexEntry(SCOPE_PARENT_INDEX),
    indexEntry(OAUTH_GRANT_INDEX),
    indexEntry(GRANT_SUBJECT_INDEX),
    indexEntry(CREDENTIAL_GRANT_INDEX),
  ].sort(byCatalog),
);
