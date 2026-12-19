/**
 * Declarative top-level `"search"` configuration in `mistri.json`:
 *
 *   "search": {
 *     "fts": { "provider": "sqlite", "file": "./search.db", "collectionPrefix": "acme" },
 *     "pg":  { "provider": "postgres", "url": "${SEARCH_DB_URL}", "schema": "mistri_search" },
 *     "ts":  { "provider": "typesense", "url": "https://search.internal:8108", "auth": { "apiKey": "${TYPESENSE_API_KEY}" } }
 *   }
 *
 * Also accepts an array form `[{ "name": "fts", "provider": "sqlite", ... }]`.
 * Checked when `mistri.json` is loaded; the matching optional search pack
 * (`@mistriwork/search-sqlite`, `@mistriwork/search-postgres`, `@mistriwork/search-typesense`)
 * is dynamically imported and plugged into the registry only when declared.
 */
import { dirname, isAbsolute, resolve } from 'node:path';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import { plugSearch, searchProviderOf, type SearchIndex, type SearchProvider } from './searchProvider.js';

type SearchProviderKind = 'sqlite' | 'postgres' | 'typesense';

interface SqliteSearchConfigEntry {
  readonly provider: 'sqlite';
  readonly name: string;
  readonly file: string;
  readonly collectionPrefix?: string;
}

interface PostgresSearchConfigEntry {
  readonly provider: 'postgres';
  readonly name: string;
  readonly url: string;
  readonly collectionPrefix?: string;
  readonly schema?: string;
}

interface TypesenseSearchConfigEntry {
  readonly provider: 'typesense';
  readonly name: string;
  readonly url: string;
  readonly auth?: { readonly apiKey: string };
  readonly collectionPrefix?: string;
  readonly insecure?: boolean;
  readonly allowLinkLocal?: boolean;
}

type SearchConfigEntry = SqliteSearchConfigEntry | PostgresSearchConfigEntry | TypesenseSearchConfigEntry;
export type SearchConfiguration = readonly SearchConfigEntry[];

const PROVIDERS = new Set<SearchProviderKind>(['sqlite', 'postgres', 'typesense']);
const PREFIX_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const SCHEMA_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function parseEntry(raw: unknown, nameHint: string | undefined, where: string, baseDir: string): SearchConfigEntry {
  if (!isRecord(raw)) throw new Error(`${where} must be an object with "provider" ("sqlite", "postgres", or "typesense").`);
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : nameHint?.trim();
  if (!name) throw new Error(`${where} has no "name".`);
  if (nameHint && typeof raw.name === 'string' && raw.name.trim() !== nameHint.trim()) {
    throw new Error(`${where} has "name" "${raw.name}" which disagrees with key "${nameHint}".`);
  }
  const provider = raw.provider;
  if (typeof provider !== 'string' || !PROVIDERS.has(provider as SearchProviderKind)) {
    throw new Error(`${where} has an unknown "provider" ${JSON.stringify(provider)}. Use "sqlite", "postgres", or "typesense".`);
  }
  if (raw.collectionPrefix !== undefined && (typeof raw.collectionPrefix !== 'string' || !PREFIX_RE.test(raw.collectionPrefix))) {
    throw new Error(`${where} has a "collectionPrefix" that is not a name of letters, digits and underscores, starting with a letter.`);
  }
  const collectionPrefix = typeof raw.collectionPrefix === 'string' ? raw.collectionPrefix : undefined;

  if (provider === 'sqlite') {
    const allowed = new Set(['name', 'provider', 'file', 'collectionPrefix']);
    const extra = Object.keys(raw).filter((k) => !allowed.has(k));
    if (extra.length) throw new Error(`${where} (sqlite) has unknown key(s): ${extra.join(', ')}.`);
    if (typeof raw.file !== 'string' || !raw.file.trim()) {
      throw new Error(`${where} (sqlite) needs "file": a SQLite path or ":memory:".`);
    }
    const rawFile = raw.file.trim();
    const file = rawFile === ':memory:' || rawFile.includes('${') || isAbsolute(rawFile) ? rawFile : resolve(baseDir, rawFile);
    return { provider: 'sqlite', name, file, ...(collectionPrefix ? { collectionPrefix } : {}) };
  }

  if (provider === 'postgres') {
    const allowed = new Set(['name', 'provider', 'url', 'collectionPrefix', 'schema']);
    const extra = Object.keys(raw).filter((k) => !allowed.has(k));
    if (extra.length) throw new Error(`${where} (postgres) has unknown key(s): ${extra.join(', ')}.`);
    if (typeof raw.url !== 'string' || !raw.url.trim()) {
      throw new Error(`${where} (postgres) needs "url": a PostgreSQL connection URL or "\${VAR}".`);
    }
    if (raw.schema !== undefined && (typeof raw.schema !== 'string' || !SCHEMA_RE.test(raw.schema))) {
      throw new Error(`${where} (postgres) has a "schema" that is not a valid Postgres schema identifier.`);
    }
    return {
      provider: 'postgres',
      name,
      url: raw.url.trim(),
      ...(collectionPrefix ? { collectionPrefix } : {}),
      ...(typeof raw.schema === 'string' ? { schema: raw.schema } : {}),
    };
  }

  const allowed = new Set(['name', 'provider', 'url', 'auth', 'collectionPrefix', 'insecure', 'allowLinkLocal']);
  const extra = Object.keys(raw).filter((k) => !allowed.has(k));
  if (extra.length) throw new Error(`${where} (typesense) has unknown key(s): ${extra.join(', ')}.`);
  if (typeof raw.url !== 'string' || !raw.url.trim()) {
    throw new Error(`${where} (typesense) needs "url": a Typesense base URL or "\${VAR}".`);
  }
  let auth: { apiKey: string } | undefined;
  if (raw.auth !== undefined) {
    if (!isRecord(raw.auth) || typeof raw.auth.apiKey !== 'string' || !raw.auth.apiKey.trim()) {
      throw new Error(`${where} (typesense) has an "auth" that is not { "apiKey": "..." }.`);
    }
    auth = { apiKey: raw.auth.apiKey };
  }
  if (raw.insecure !== undefined && typeof raw.insecure !== 'boolean') {
    throw new Error(`${where} (typesense) "insecure" must be true or false.`);
  }
  if (raw.allowLinkLocal !== undefined && typeof raw.allowLinkLocal !== 'boolean') {
    throw new Error(`${where} (typesense) "allowLinkLocal" must be true or false.`);
  }
  return {
    provider: 'typesense',
    name,
    url: raw.url.trim(),
    ...(auth ? { auth } : {}),
    ...(collectionPrefix ? { collectionPrefix } : {}),
    ...(raw.insecure === true ? { insecure: true } : {}),
    ...(raw.allowLinkLocal === true ? { allowLinkLocal: true } : {}),
  };
}

/** Parse and validate the top-level `"search"` section of `mistri.json`. */
export function parseSearchConfiguration(raw: unknown, where: string, configPath: string): SearchConfiguration {
  const baseDir = dirname(resolve(configPath));
  const entries: SearchConfigEntry[] = [];
  if (Array.isArray(raw)) {
    raw.forEach((item, index) => entries.push(parseEntry(item, undefined, `${where}[${index}]`, baseDir)));
  } else if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      entries.push(parseEntry(value, key, `${where}.${key}`, baseDir));
    }
  } else {
    throw new Error(`${where} must be an object mapping connection names to provider configs, or an array of provider configs.`);
  }
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.name)) throw new Error(`${where}: search connection "${entry.name}" is declared twice.`);
    seen.add(entry.name);
  }
  return Object.freeze(entries);
}

async function loadSearchPack<T>(pkg: string, names: readonly string[]): Promise<T> {
  try {
    return (await import(pkg)) as T;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      throw new Error(
        `Search connection ${names.map((n) => `"${n}"`).join(', ')} requires "${pkg}", which is not installed. ` +
          `Install it with: npm install ${pkg}`,
      );
    }
    throw error;
  }
}

/**
 * Dynamically load and plug the search provider packs declared in `mistri.json`
 * into `registry`. No-op if `config` is empty or a provider is already plugged.
 */
export async function plugConfiguredSearch(registry: Registry, config: unknown): Promise<void> {
  if (!Array.isArray(config) || !config.length) return;
  if (searchProviderOf(registry)) return;
  const entries = config as SearchConfiguration;
  const sqliteEntries = entries.filter((e): e is SqliteSearchConfigEntry => e.provider === 'sqlite');
  const postgresEntries = entries.filter((e): e is PostgresSearchConfigEntry => e.provider === 'postgres');
  const typesenseEntries = entries.filter((e): e is TypesenseSearchConfigEntry => e.provider === 'typesense');

  const providers: SearchProvider[] = [];

  if (sqliteEntries.length) {
    const mod = await loadSearchPack<{
      sqliteSearch: (connections: readonly Omit<SqliteSearchConfigEntry, 'provider'>[]) => SearchProvider;
    }>(
      '@mistriwork/search-sqlite',
      sqliteEntries.map((e) => e.name),
    );
    providers.push(
      mod.sqliteSearch(
        sqliteEntries.map(({ name, file, collectionPrefix }) => ({
          name,
          file,
          ...(collectionPrefix ? { collectionPrefix } : {}),
        })),
      ),
    );
  }

  if (postgresEntries.length) {
    const mod = await loadSearchPack<{
      postgresSearch: (connections: readonly Omit<PostgresSearchConfigEntry, 'provider'>[]) => SearchProvider;
    }>(
      '@mistriwork/search-postgres',
      postgresEntries.map((e) => e.name),
    );
    providers.push(
      mod.postgresSearch(
        postgresEntries.map(({ name, url, collectionPrefix, schema }) => ({
          name,
          url,
          ...(collectionPrefix ? { collectionPrefix } : {}),
          ...(schema ? { schema } : {}),
        })),
      ),
    );
  }

  if (typesenseEntries.length) {
    const mod = await loadSearchPack<{
      typesenseSearch: (connections: readonly Omit<TypesenseSearchConfigEntry, 'provider'>[]) => SearchProvider;
    }>(
      '@mistriwork/search-typesense',
      typesenseEntries.map((e) => e.name),
    );
    providers.push(
      mod.typesenseSearch(
        typesenseEntries.map(({ name, url, auth, collectionPrefix, insecure, allowLinkLocal }) => ({
          name,
          url,
          ...(auth ? { auth: { apiKey: auth.apiKey } } : {}),
          ...(collectionPrefix ? { collectionPrefix } : {}),
          ...(insecure ? { insecure } : {}),
          ...(allowLinkLocal ? { allowLinkLocal } : {}),
        })),
      ),
    );
  }

  if (!providers.length) return;
  if (providers.length === 1) {
    plugSearch(registry, providers[0]!);
    return;
  }
  const composed: SearchProvider = {
    index(connection: string): SearchIndex | undefined {
      for (const p of providers) {
        const idx = p.index(connection);
        if (idx) return idx;
      }
      return undefined;
    },
    async close() {
      for (const p of providers) await p.close?.();
    },
  };
  plugSearch(registry, composed);
}
