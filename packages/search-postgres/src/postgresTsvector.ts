/**
 * A Postgres tsvector index, on the `pg` package — already an optional
 * dependency of the engine, loaded the way the engine loads it (a dynamic
 * import, so a deployment without `pg` is told to install it rather than
 * crashing on a missing import), so the pack adds no dependency and no
 * service: the index is tables in the database the connection names, one
 * table per collection, and it survives a restart, which the in-memory
 * provider does not. That is the pack for an App whose deployment already
 * runs Postgres and wants its search beside its tables; a large catalog
 * still wants the Typesense pack.
 *
 * Search is an index, never a source of truth: it holds a copy of the
 * fields a resource declares searchable, keyed by the record's primary key,
 * and answers a phrase with keys — the rows themselves are re-read from
 * the database under the reader's own grants. It is core's `SearchIndex`
 * (packages/mistri/src/server/app/searchProvider.ts), and nothing of
 * Postgres's own shape leaves this file: a tenant's scope becomes an exact
 * match on a column here, not in core.
 *
 * One table per collection, in the connection's search path (no schema
 * option: a dedicated database, or a role whose search path names one, is
 * the isolation, as it is for the connection's own database):
 *
 *   id text, each declared field text, mistri_tenant text, one
 *   generated tsvector column per field, one GIN index per vector column,
 *   and one unique index on (id, mistri_tenant) — a record is keyed by its
 *   tenant and its id, so two tenants whose records share a primary key
 *   hold two documents rather than overwriting one. The vector is `to_tsvector('simple', coalesce(field, ''))`:
 *   the `simple` configuration on both the vector and the query, so no
 *   stemming and no stop words — the closest Postgres analogue to the
 *   SQLite pack's unicode61 tokens — and the server's
 *   `default_text_search_config` never changes what an index holds.
 *
 * A phrase is asked the way the SQLite pack asks it: the whole phrase
 * beside each word, so a record holding the phrase ranks with the word
 * hits rather than apart from them. The query is a tsquery built from the
 * phrase's tokens (letters, digits and underscores, lowercased, each
 * quoted, so a word like `or` is a word, not an operator) and passed as a
 * parameter to `to_tsquery('simple', $1)`; every other value is a
 * parameter too. The filter is an OR over the asked fields' vector
 * columns, so each column's GIN index can serve its own column and the
 * planner bitmap-ORs them; the rank is the asked fields' `ts_rank` values
 * weighted by asked order (an earlier asked field more), ties falling to
 * the key, so two runs over the same index answer in the same order. The
 * weights live in the query, not in the vectors: a search that asks a
 * subset of the declared fields ranks by that subset, and a hit in a field
 * the search did not ask cannot lift a record — a combined vector over all
 * declared fields would let it, which is why there is one vector column
 * per field rather than one per table.
 *
 * Generated columns cannot change their expression by ALTER, so a field
 * added to a declaration after the collection exists rebuilds the table
 * the way the SQLite pack rebuilds an FTS5 table: the rows are copied
 * into a new table with the wider shape, the old table is dropped, and
 * the new one is renamed, inside one transaction. A field is never
 * dropped — a declaration that stops naming one leaves its column, unread,
 * rather than rewriting the index.
 *
 * The runtime passes a tenant App's tenant field inside
 * `ensureCollection`'s field list (appSearchRuntime.ts), so both packs drop
 * it from the incoming list, or it would be held twice, once as a searched
 * field and once as the tenant column. Here `mistri_tenant` — and `id`, the
 * document key — are stripped from the searchable set and always present as
 * plain columns, never as vector columns. One divergence from the SQLite
 * pack: a Postgres deployment is multi-process, so another process may have
 * rebuilt the table since this one last looked. The field list is cached per
 * process and per table, and re-read from the catalog once when a statement
 * meets an undefined column or a search asks a field the cache lacks; a
 * rebuild re-reads it under an advisory lock, so two processes growing the
 * same table cannot both rebuild it.
 *
 * There is no migration history and no store layout for search indexes:
 * provisioning is lazy, on `ensureCollection`, exactly as the SQLite
 * pack's is. The runtime stores' layouts (storeLayouts.ts) are for
 * runtime stores, not for a pack's index tables.
 *
 * Identifiers are never interpolated unchecked: a collection name and
 * every field name must be word characters, and anything else is refused
 * rather than quoted. Postgres's 63-byte identifier limit applies to the
 * table and index names this file derives; a collection whose name, with
 * the rebuild table's `__next`, would pass it is refused with that reason —
 * on the first statement for it, in `collectionTable` — not truncated into a
 * name that collides with another table or that nothing finds again.
 */
import { createHash } from 'node:crypto';
import {
  SearchUnavailable,
  cosineSimilarity,
  documentEmbeddingText,
  fuseReciprocalRank,
  type HybridSearchOptions,
  type SearchDocument,
  type SearchHit,
  type SearchIndex,
  type SearchResultPage,
  type SearchScope,
} from '@mistriwork/mistri/search';

/** The document field that holds a tenant-owned record's tenant (appSearchRuntime.ts); kept in every table, unindexed. */
const TENANT_FIELD = 'mistri_tenant';

/** Default text-search configuration on vectors and queries: no stemming, no stop words. */
const DEFAULT_TEXT_CONFIG = 'simple';

/** Safe PostgreSQL text-search configuration name: letters, digits and underscores, starting with a letter or underscore. */
const TEXT_CONFIG_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

const textSearchConfigOf = (value: string): string => {
  if (!TEXT_CONFIG_IDENTIFIER.test(value)) {
    throw new Error(`A Postgres text-search configuration "${value}" is not a valid identifier of letters, digits and underscores.`);
  }
  return value;
};

/** A name this file interpolates into SQL: word characters only, so no quoting is ever needed beyond the quotes themselves. */
const isIdentifier = (name: string): boolean => /^[A-Za-z0-9_]+$/.test(name);

const identifier = (name: string, what: string): string => {
  if (!isIdentifier(name)) throw new Error(`${what} "${name}" is not a name of letters, digits and underscores.`);
  return name;
};

/** Postgres truncates an identifier past 63 bytes, with only a NOTICE: the table would exist under a name no later statement uses. The rebuild table adds `__next`, so a collection that may ever grow is held to what leaves room for it. */
const MAX_COLLECTION_BYTES = 63 - '__next'.length;

/** A collection's table name, or a refusal that names the collection and says what to shorten: truncating it would index into a table nothing can find. */
const collectionTable = (name: string, prefix: string): string => {
  identifier(name, 'A search collection');
  if (Buffer.byteLength(name) > MAX_COLLECTION_BYTES) {
    throw new Error(
      `A search collection "${name}" is ${Buffer.byteLength(name)} bytes; Postgres allows 63 and the rebuild table needs 6 of them, so at most ${MAX_COLLECTION_BYTES}. ` +
        `Shorten the App id or the resource name, or the collection prefix ("${prefix}").`,
    );
  }
  return name;
};

/** A name inside Postgres's 63-byte identifier limit, with a hash of the full name when it would not fit. */
const bounded = (base: string): string =>
  base.length <= 63 ? base : `${base.slice(0, 54)}_${createHash('sha1').update(base).digest('hex').slice(0, 8)}`;

/** The vector column for a field: the field's name, so a search can ask one field without reading the others. */
const vectorColumn = (field: string): string => `${field}__tsv`;

/** A GIN index's name, kept inside Postgres's 63-byte identifier limit with a hash of the full name when it would not fit. */
const indexName = (table: string, field: string): string => bounded(`${table}_${field}__tsv_idx`);

/** The unique index that keys a document by its tenant and its id; an untenanted record keys on the empty tenant. */
const keyIndexSql = (table: string, concurrent = false): string =>
  `CREATE UNIQUE INDEX ${concurrent ? 'CONCURRENTLY ' : ''}IF NOT EXISTS "${bounded(`${table}__key_idx`)}" ON "${table}" ("id", (coalesce("${TENANT_FIELD}", '')))`;

/** Tenant equality index so tenant-scoped searches filter by tenant before scanning GIN matches. */
const tenantIndexSql = (table: string, concurrent = false): string =>
  `CREATE INDEX ${concurrent ? 'CONCURRENTLY ' : ''}IF NOT EXISTS "${bounded(`${table}__tenant_idx`)}" ON "${table}" ("${TENANT_FIELD}")`;

/** The searchable fields of a declaration: word characters, without the reserved names, without repeats. */
const searchableFields = (fields: readonly string[]): string[] => {
  const wanted: string[] = [];
  for (const field of fields) {
    const name = identifier(field, 'A searched field');
    if (name === 'id' || name === TENANT_FIELD) continue;
    if (!wanted.includes(name)) wanted.push(name);
  }
  for (const field of wanted) {
    if (wanted.includes(vectorColumn(field))) {
      throw new Error(`A searched field "${field}" collides with the index's vector column for another field; rename the field.`);
    }
  }
  return wanted;
};

/** The tokens `to_tsquery` would read from a phrase: letters, digits and underscores, in order, lowercased. */
const tokensOf = (phrase: string): string[] => (phrase.match(/[\p{L}\p{N}_]+/gu) ?? []).map((token) => token.toLowerCase());

/** One token as a tsquery lexeme: quoted, so a word like `or` is a word, not an operator. Tokens hold no quotes by construction. */
const lexeme = (token: string): string => `'${token}'`;

/**
 * The tsquery for `phrase` across the asked fields: for a multi-word
 * phrase, the whole phrase beside each word, so a phrase hit and a word
 * hit are both asked. Empty when the phrase holds no token.
 */
const tsqueryOf = (phrase: string, prefix = false): string | undefined => {
  const tokens = tokensOf(phrase);
  if (!tokens.length) return undefined;
  const parts = tokens.map(lexeme);
  if (tokens.length > 1) parts.unshift(tokens.map(lexeme).join(' <-> '));
  if (prefix) {
    for (const token of tokens) {
      if (token.length >= 2) parts.push(`'${token}':*`);
    }
  }
  return parts.join(' | ');
};

/** The `CREATE TABLE` for a collection: the key, each field as text, the tenant as text, one generated vector per field. */
const createTableSql = (table: string, fields: readonly string[], ifNotExists: boolean, textConfig: string): string => {
  const parts = [
    '"id" text NOT NULL',
    ...fields.map((field) => `"${field}" text`),
    `"${TENANT_FIELD}" text`,
    ...fields.map(
      (field) => `"${vectorColumn(field)}" tsvector GENERATED ALWAYS AS (to_tsvector('${textConfig}', coalesce("${field}", ''))) STORED`,
    ),
  ];
  return `CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}"${table}" (${parts.join(', ')})`;
};

const quoted = (columns: readonly string[]): string => columns.map((column) => `"${column}"`).join(', ');

/** Something that answers a query: the pool, or one client of it. */
interface PgQueryable {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** One connection checked out of the pool; a transaction must run on one, or its statements land on different connections. */
interface PgClient extends PgQueryable {
  release(destroy?: boolean): void;
}

/** The least `pg` this file needs: a pool that answers queries, lends a client, reports a dropped idle one, and ends. */
interface PgPool extends PgQueryable {
  connect(): Promise<PgClient>;
  on(event: 'error', listener: (error: Error) => void): unknown;
  end(): Promise<void>;
}

type PgPoolConstructor = new (options: {
  connectionString: string;
  options?: string;
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  allowExitOnIdle?: boolean;
}) => PgPool;

/** The `pg` pool, loaded the way the engine loads it: a missing package is a sentence, not a crash on import. */
async function openPool(connectionString: string, schema?: string): Promise<PgPool> {
  const specifier = 'pg';
  const pg = (await import(specifier).catch(() => {
    throw new Error('Postgres search needs the "pg" package. Install it with: npm install pg');
  })) as unknown as { Pool?: PgPoolConstructor; default?: { Pool?: PgPoolConstructor } };
  const Pool = pg.Pool ?? pg.default?.Pool;
  if (!Pool) throw new Error('Could not find a Pool export in the "pg" package.');
  const pool = new Pool({
    connectionString,
    ...(schema ? { options: `-c search_path=${schema},pg_catalog` } : {}),
    max: 8,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
  });
  /* pg removes a failed idle client itself; an unhandled pool error would crash Node, as the engine's pool
     (adapters/postgresPool.ts) is told. This pool sits outside the engine's admission — its own connections,
     not the connection's capped writer pool — so a search is neither queued nor counted there. */
  pool.on('error', () => {});
  if (schema) {
    try {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    } catch (error) {
      await pool.end().catch(() => {});
      throw error;
    }
  }
  return pool;
}

/** One collection's table, in one database. */
export class PostgresTsvectorIndex implements SearchIndex {
  readonly collectionPrefix: string;
  readonly textConfig: string;
  readonly schema: string | undefined;
  private pool: PgPool | undefined;
  private poolOpening: Promise<PgPool> | undefined;
  /** The searchable fields each table held when last read; see `readFields` for when it is read again. */
  private readonly fields = new Map<string, string[]>();
  private readonly ensuredVectors = new Map<string, { dims: number; pgvector: boolean }>();
  private pgvectorAvailable: boolean | undefined;
  private hnswIterativeScanSupported: boolean | undefined;

  constructor(
    private readonly connectionString: string,
    collectionPrefix: string,
    textConfig: string = DEFAULT_TEXT_CONFIG,
    schema?: string,
    private readonly hybrid?: HybridSearchOptions,
  ) {
    this.collectionPrefix = collectionPrefix;
    this.textConfig = textSearchConfigOf(textConfig);
    if (schema !== undefined && !TEXT_CONFIG_IDENTIFIER.test(schema)) {
      throw new Error(`A Postgres search schema "${schema}" is not a valid identifier of letters, digits and underscores.`);
    }
    this.schema = schema;
  }

  /** Probe once per pool whether the `pgvector` (`vector`) extension is installed in this Postgres database. */
  private async hasPgvector(pool: PgPool): Promise<boolean> {
    if (this.pgvectorAvailable !== undefined) return this.pgvectorAvailable;
    try {
      const { rows } = await pool.query(`SELECT 1 FROM pg_extension WHERE extname = 'vector' LIMIT 1`);
      this.pgvectorAvailable = rows.length > 0;
    } catch {
      this.pgvectorAvailable = false;
    }
    return this.pgvectorAvailable;
  }

  private vectorTableName(table: string): string {
    return bounded(`${table}__vec`);
  }

  private async ensureVectorTable(pool: PgPool, table: string, dims: number): Promise<{ table: string; pgvector: boolean }> {
    const vecTable = this.vectorTableName(table);
    const cached = this.ensuredVectors.get(table);
    if (cached && cached.dims === dims) return { table: vecTable, pgvector: cached.pgvector };
    const usePgvector = await this.hasPgvector(pool);
    const safeDims = Math.max(1, Math.floor(dims));
    if (usePgvector) {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS "${vecTable}" ("tenant" text NOT NULL, "id" text NOT NULL, "dims" integer NOT NULL, "vec" vector(${safeDims}) NOT NULL, PRIMARY KEY ("tenant", "id"))`,
      );
      await pool
        .query(`CREATE INDEX IF NOT EXISTS "${bounded(`${vecTable}_hnsw_idx`)}" ON "${vecTable}" USING hnsw ("vec" vector_cosine_ops)`)
        .catch(() => {
          /* HNSW may be unavailable on older pgvector builds; exact scan still works cleanly. */
        });
    } else {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS "${vecTable}" ("tenant" text NOT NULL, "id" text NOT NULL, "dims" integer NOT NULL, "vec" double precision[] NOT NULL, PRIMARY KEY ("tenant", "id"))`,
      );
    }
    await pool.query(`CREATE INDEX IF NOT EXISTS "${bounded(`${vecTable}_tenant_idx`)}" ON "${vecTable}" ("tenant")`);
    this.ensuredVectors.set(table, { dims: safeDims, pgvector: usePgvector });
    return { table: vecTable, pgvector: usePgvector };
  }

  /** Store or replace a dense float embedding vector for an indexed document (`pgvector` or `double precision[]` fallback). */
  async upsertEmbedding(collection: string, id: string, vector: readonly number[], scope?: SearchScope): Promise<void> {
    if (!vector.length) return;
    const table = collectionTable(collection, this.collectionPrefix);
    const tenant = scope?.field === TENANT_FIELD ? scope.value : '';
    const pool = await this.db();
    const { table: vecTable, pgvector } = await this.ensureVectorTable(pool, table, vector.length);
    const clean = vector.map((v) => (Number.isFinite(v) ? v : 0));
    if (pgvector) {
      const literal = `[${clean.join(',')}]`;
      await pool.query(
        `INSERT INTO "${vecTable}" ("tenant", "id", "dims", "vec") VALUES ($1, $2, $3, $4::vector) ON CONFLICT ("tenant", "id") DO UPDATE SET "dims" = EXCLUDED."dims", "vec" = EXCLUDED."vec"`,
        [tenant, id, clean.length, literal],
      );
    } else {
      await pool.query(
        `INSERT INTO "${vecTable}" ("tenant", "id", "dims", "vec") VALUES ($1, $2, $3, $4::double precision[]) ON CONFLICT ("tenant", "id") DO UPDATE SET "dims" = EXCLUDED."dims", "vec" = EXCLUDED."vec"`,
        [tenant, id, clean.length, clean],
      );
    }
  }

  /** The pool, opened on first use with single-flight coalescing, never at plug-in, so a deployment that declares the connection but serves no searched App never connects. */
  private async db(): Promise<PgPool> {
    if (this.pool) return this.pool;
    if (!this.poolOpening) {
      this.poolOpening = openPool(this.connectionString, this.schema)
        .then((opened) => {
          this.pool = opened;
          return opened;
        })
        .finally(() => {
          this.poolOpening = undefined;
        });
    }
    return this.poolOpening;
  }

  /** Ends the pool; the next call reopens it. For tests and shutdown — the index itself is tables in Postgres and survives. */
  async close(): Promise<void> {
    const opening = this.poolOpening;
    this.poolOpening = undefined;
    const pool = this.pool ?? (opening ? await opening.catch(() => undefined) : undefined);
    this.pool = undefined;
    this.fields.clear();
    this.ensuredVectors.clear();
    this.pgvectorAvailable = undefined;
    this.hnswIterativeScanSupported = undefined;
    if (pool) await pool.end();
  }

  /**
   * The collection exists and holds every field named; a field added later evolves
   * online via `ALTER TABLE ADD COLUMN` + `CREATE INDEX CONCURRENTLY` under a
   * session advisory lock (zero table copy and zero ACCESS EXCLUSIVE rewrite).
   */
  async ensureCollection(name: string, fields: readonly string[]): Promise<void> {
    const table = collectionTable(name, this.collectionPrefix);
    const wanted = searchableFields(fields);
    const pool = await this.db();
    let held = await this.readFields(table);
    if (!held) {
      await pool.query(createTableSql(table, wanted, true, this.textConfig));
      await pool.query(keyIndexSql(table, true));
      await pool.query(tenantIndexSql(table, true));
      for (const field of wanted) {
        await pool.query(
          `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${indexName(table, field)}" ON "${table}" USING gin ("${vectorColumn(field)}")`,
        );
      }
      held = await this.readFields(table, true);
      if (!held) throw new Error(`A search collection "${table}" could not be created.`);
    }
    if (wanted.every((field) => held!.includes(field))) return;
    /* Serialize only the fast column DDL under a session advisory lock, then release
       the lock BEFORE running CREATE INDEX CONCURRENTLY (holding an advisory lock while
       another connection waits on it deadlocks with CREATE INDEX CONCURRENTLY's wait on
       concurrent virtual transactions). */
    const client = await pool.connect();
    let failed = false;
    let locked = false;
    let addedFields: string[] = [];
    try {
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [table]);
      locked = true;
      const current = (await this.catalogFields(client, table)) ?? held;
      const missing = wanted.filter((field) => !current.includes(field));
      const next = [...current, ...missing];
      for (const field of missing) {
        await client.query(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${field}" text`);
        await client.query(
          `ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${vectorColumn(field)}" tsvector GENERATED ALWAYS AS (to_tsvector('${this.textConfig}', coalesce("${field}", ''))) STORED`,
        );
      }
      addedFields = missing;
      this.fields.set(table, next);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (locked && !failed) {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [table]).catch(() => {
          failed = true;
        });
      }
      client.release(failed);
    }
    for (const field of addedFields) {
      try {
        await pool.query(
          `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${indexName(table, field)}" ON "${table}" USING gin ("${vectorColumn(field)}")`,
        );
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== '42P07' && code !== '23505') throw error;
      }
    }
  }

  /** The record's document, replacing the document its tenant and key already had; a document whose collection was never ensured is ensured from its own fields. */
  async upsert(collection: string, document: SearchDocument): Promise<void> {
    const table = collectionTable(collection, this.collectionPrefix);
    const fields = Object.keys(document).filter((key) => key !== 'id' && key !== TENANT_FIELD);
    await this.ensureCollection(table, fields);
    const pool = await this.db();
    let heldFields: readonly string[] = fields;
    await this.afresh(async (fresh) => {
      const held = (await this.readFields(table, fresh)) ?? [];
      heldFields = held;
      const columns = ['id', ...held, TENANT_FIELD];
      const values = columns.map((column) => (column === 'id' ? document.id : (document[column] ?? null)));
      const placeholders = values.map((_, at) => `$${at + 1}`);
      const sets = columns
        .filter((column) => column !== 'id')
        .map((column) => `"${column}" = EXCLUDED."${column}"`)
        .join(', ');
      await pool.query(
        `INSERT INTO "${table}"(${quoted(columns)}) VALUES (${placeholders.join(', ')}) ON CONFLICT ("id", (coalesce("${TENANT_FIELD}", ''))) DO UPDATE SET ${sets}`,
        values,
      );
    });
    if (this.hybrid?.embedder) {
      const text = documentEmbeddingText(document, heldFields);
      if (text) {
        const vectors = await this.hybrid.embedder([text]);
        const vec = vectors[0];
        if (vec?.length) {
          await this.upsertEmbedding(
            collection,
            document.id,
            vec,
            document[TENANT_FIELD] ? { field: TENANT_FIELD, value: document[TENANT_FIELD] } : undefined,
          );
        }
      }
    }
  }

  /** Bulk upsert documents in chunks using multi-row INSERT ... ON CONFLICT DO UPDATE. */
  async upsertBatch(collection: string, documents: readonly SearchDocument[]): Promise<void> {
    if (!documents.length) return;
    if (documents.length === 1) return this.upsert(collection, documents[0]!);
    const table = collectionTable(collection, this.collectionPrefix);
    const fieldSet = new Set<string>();
    for (const doc of documents) {
      for (const key of Object.keys(doc)) if (key !== 'id' && key !== TENANT_FIELD) fieldSet.add(key);
    }
    await this.ensureCollection(table, [...fieldSet]);
    const pool = await this.db();
    /* Deduplicate by (id, tenant) within the batch so ON CONFLICT DO UPDATE never affects the same row twice in one statement. */
    const deduped = new Map<string, SearchDocument>();
    for (const doc of documents) deduped.set(`${doc[TENANT_FIELD] ?? ''}\0${doc.id}`, doc);
    const uniqueDocs = [...deduped.values()];
    let heldFields: readonly string[] = [...fieldSet];
    await this.afresh(async (fresh) => {
      const held = (await this.readFields(table, fresh)) ?? [];
      heldFields = held;
      const columns = ['id', ...held, TENANT_FIELD];
      const sets = columns
        .filter((column) => column !== 'id')
        .map((column) => `"${column}" = EXCLUDED."${column}"`)
        .join(', ');
      const chunkSize = Math.max(1, Math.min(100, Math.floor(10_000 / Math.max(1, columns.length))));
      for (let start = 0; start < uniqueDocs.length; start += chunkSize) {
        const batch = uniqueDocs.slice(start, start + chunkSize);
        const values: unknown[] = [];
        const tuples: string[] = [];
        let param = 1;
        for (const doc of batch) {
          const placeholders: string[] = [];
          for (const column of columns) {
            values.push(column === 'id' ? doc.id : (doc[column] ?? null));
            placeholders.push(`$${param++}`);
          }
          tuples.push(`(${placeholders.join(', ')})`);
        }
        await pool.query(
          `INSERT INTO "${table}"(${quoted(columns)}) VALUES ${tuples.join(', ')} ON CONFLICT ("id", (coalesce("${TENANT_FIELD}", ''))) DO UPDATE SET ${sets}`,
          values,
        );
      }
    });
    if (this.hybrid?.embedder) {
      const texts = uniqueDocs.map((doc) => documentEmbeddingText(doc, heldFields));
      const vectors = await this.hybrid.embedder(texts);
      for (let i = 0; i < uniqueDocs.length; i++) {
        const vec = vectors[i];
        const doc = uniqueDocs[i]!;
        if (vec?.length) {
          await this.upsertEmbedding(
            collection,
            doc.id,
            vec,
            doc[TENANT_FIELD] ? { field: TENANT_FIELD, value: doc[TENANT_FIELD] } : undefined,
          );
        }
      }
    }
  }

  /**
   * Gone from the index; a document that was never there is gone already, and a collection never ensured holds
   * nothing — as does a name the index cannot hold. With a tenant scope only that tenant's document goes; without
   * one, every tenant's document under that key does; core names the tenant of a tenant-owned row's removal (appSearchRuntime.ts).
   */
  async remove(collection: string, id: string, scope?: SearchScope): Promise<void> {
    if (!isIdentifier(collection) || Buffer.byteLength(collection) > MAX_COLLECTION_BYTES) return;
    if (!(await this.readFields(collection))) return;
    const pool = await this.db();
    if (scope?.field === TENANT_FIELD)
      await pool.query(`DELETE FROM "${collection}" WHERE "id" = $1 AND "${TENANT_FIELD}" = $2`, [id, scope.value]);
    else await pool.query(`DELETE FROM "${collection}" WHERE "id" = $1`, [id]);
    const vecTable = this.vectorTableName(collection);
    await pool
      .query(
        scope?.field === TENANT_FIELD
          ? `DELETE FROM "${vecTable}" WHERE "id" = $1 AND "tenant" = $2`
          : `DELETE FROM "${vecTable}" WHERE "id" = $1`,
        scope?.field === TENANT_FIELD ? [id, scope.value] : [id],
      )
      .catch(() => {
        /* Companion vector table may not exist on lexical-only collections. */
      });
  }

  /** The keys of the best matches for `phrase` across `fields`, best first, at most `limit`; a collection never indexed matches nothing, and neither does a name the index cannot hold. */
  async search(
    collection: string,
    phrase: string,
    fields: readonly string[],
    limit: number,
    scope?: SearchScope,
    options?: { readonly offset?: number; readonly prefix?: boolean },
  ): Promise<string[]> {
    if (limit <= 0 || !isIdentifier(collection)) return [];
    if (this.hybrid && (this.hybrid.mode === 'hybrid' || this.hybrid.mode === 'vector') && this.hybrid.embedder) {
      const page = await this.searchHybrid(collection, phrase, fields, limit, scope, { ...this.hybrid, ...options });
      return page.hits.map((hit) => hit.id);
    }
    try {
      const table = collectionTable(collection, this.collectionPrefix);
      return await this.afresh((fresh) => this.ask(table, phrase, fields, limit, scope, fresh, options));
    } catch (error) {
      throw new SearchUnavailable(`search "${collection}" could not be asked: ${(error as Error).message}`);
    }
  }

  private async ask(
    table: string,
    phrase: string,
    fields: readonly string[],
    limit: number,
    scope: SearchScope | undefined,
    fresh: boolean,
    options?: { readonly offset?: number; readonly prefix?: boolean },
  ): Promise<string[]> {
    let held = await this.readFields(table, fresh);
    if (!held) return [];
    /* Another process may have widened the table since this one read it: a field asked and not held is
       looked for in the catalog once before it is left out. */
    if (!fresh && fields.some((field) => isIdentifier(field) && !held!.includes(field)))
      held = (await this.readFields(table, true)) ?? held;
    const asked = fields.filter((field) => isIdentifier(field) && held.includes(field));
    if (!asked.length) return [];
    const query = tsqueryOf(phrase, options?.prefix === true);
    if (!query) return [];
    const params: unknown[] = [query];
    let where = `(${asked.map((field) => `"${table}"."${vectorColumn(field)}" @@ q`).join(' OR ')})`;
    if (scope) {
      if (!isIdentifier(scope.field)) return [];
      if (scope.field !== TENANT_FIELD && !held.includes(scope.field)) return [];
      params.push(scope.value);
      where += ` AND "${table}"."${scope.field}" = $${params.length}`;
    }
    /* Asked-order weights, as the SQLite pack's are: an earlier asked
       field weighs more, and a field the search did not ask weighs
       nothing, so it cannot lift a match. */
    const rank = asked.map((field, at) => `${asked.length - at} * ts_rank("${table}"."${vectorColumn(field)}", q)`).join(' + ');
    params.push(Math.floor(limit));
    const limitParam = params.length;
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    let offsetSql = '';
    if (offset > 0) {
      params.push(offset);
      offsetSql = ` OFFSET $${params.length}`;
    }
    const pool = await this.db();
    const { rows } = await pool.query(
      `SELECT "${table}"."id" FROM "${table}" CROSS JOIN LATERAL to_tsquery('${this.textConfig}', $1) AS q WHERE ${where} ORDER BY (${rank}) DESC, "${table}"."id" ASC LIMIT $${limitParam}${offsetSql}`,
      params,
    );
    return rows.map((row) => String(row.id));
  }

  /** Ranked search returning ts_rank scores, ts_headline snippets, and exact total hit count. */
  async searchRanked(
    collection: string,
    phrase: string,
    fields: readonly string[],
    limit: number,
    scope?: SearchScope,
    options?: { readonly offset?: number; readonly prefix?: boolean },
  ): Promise<{
    readonly hits: readonly { readonly id: string; readonly score: number; readonly snippet?: string }[];
    readonly total: number;
  }> {
    if (limit <= 0 || !isIdentifier(collection)) return { hits: [], total: 0 };
    try {
      const table = collectionTable(collection, this.collectionPrefix);
      return await this.afresh(async (fresh) => {
        let held = await this.readFields(table, fresh);
        if (!held) return { hits: [], total: 0 };
        if (!fresh && fields.some((field) => isIdentifier(field) && !held!.includes(field)))
          held = (await this.readFields(table, true)) ?? held;
        const asked = fields.filter((field) => isIdentifier(field) && held.includes(field));
        if (!asked.length) return { hits: [], total: 0 };
        const query = tsqueryOf(phrase, options?.prefix === true);
        if (!query) return { hits: [], total: 0 };
        const params: unknown[] = [query];
        let where = `(${asked.map((field) => `"${table}"."${vectorColumn(field)}" @@ q`).join(' OR ')})`;
        if (scope) {
          if (!isIdentifier(scope.field)) return { hits: [], total: 0 };
          if (scope.field !== TENANT_FIELD && !held.includes(scope.field)) return { hits: [], total: 0 };
          params.push(scope.value);
          where += ` AND "${table}"."${scope.field}" = $${params.length}`;
        }
        const rank = asked.map((field, at) => `${asked.length - at} * ts_rank("${table}"."${vectorColumn(field)}", q)`).join(' + ');
        const headlineExpr =
          asked.length === 1
            ? `ts_headline('${this.textConfig}', coalesce("${table}"."${asked[0]!}", ''), q, 'StartSel=<mark>, StopSel=</mark>, MaxFragments=1')`
            : `CASE ${asked
                .map(
                  (field) =>
                    `WHEN "${table}"."${vectorColumn(field)}" @@ q THEN ts_headline('${this.textConfig}', coalesce("${table}"."${field}", ''), q, 'StartSel=<mark>, StopSel=</mark>, MaxFragments=1')`,
                )
                .join(
                  ' ',
                )} ELSE ts_headline('${this.textConfig}', coalesce("${table}"."${asked[0]!}", ''), q, 'StartSel=<mark>, StopSel=</mark>, MaxFragments=1') END`;
        params.push(Math.floor(limit));
        const limitParam = params.length;
        const offset = Math.max(0, Math.floor(options?.offset ?? 0));
        let offsetSql = '';
        if (offset > 0) {
          params.push(offset);
          offsetSql = ` OFFSET $${params.length}`;
        }
        const pool = await this.db();
        const { rows } = await pool.query(
          `SELECT "${table}"."id", (${rank}) AS score, ` +
            `${headlineExpr} AS snippet, ` +
            `COUNT(*) OVER() AS total ` +
            `FROM "${table}" CROSS JOIN LATERAL to_tsquery('${this.textConfig}', $1) AS q ` +
            `WHERE ${where} ORDER BY (${rank}) DESC, "${table}"."id" ASC LIMIT $${limitParam}${offsetSql}`,
          params,
        );
        const total = rows.length ? Number(rows[0]!.total ?? rows.length) : 0;
        return {
          total,
          hits: rows.map((row) => ({
            id: String(row.id),
            score: Number(row.score ?? 0),
            ...(row.snippet ? { snippet: String(row.snippet) } : {}),
          })),
        };
      });
    } catch (error) {
      throw new SearchUnavailable(`search "${collection}" could not be asked: ${(error as Error).message}`);
    }
  }

  /** Hybrid lexical (`tsvector`) + semantic (`pgvector` HNSW or `double precision[]` fallback) search fused with RRF. */
  async searchHybrid(
    collection: string,
    phrase: string,
    fields: readonly string[],
    limit: number,
    scope?: SearchScope,
    options?: HybridSearchOptions & { readonly offset?: number; readonly prefix?: boolean },
  ): Promise<SearchResultPage> {
    if (limit <= 0 || !isIdentifier(collection)) return { hits: [], total: 0 };
    const effective = { ...this.hybrid, ...options };
    const mode = effective.mode ?? 'hybrid';
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    const windowSize = Math.floor(limit) + offset;
    const candidateLimit = Math.max(windowSize * 3, 20);
    const lexicalPage =
      mode === 'vector'
        ? { hits: [] as readonly SearchHit[], total: 0 }
        : await this.searchRanked(collection, phrase, fields, candidateLimit, scope, { prefix: options?.prefix });

    if (mode === 'lexical') {
      return { hits: lexicalPage.hits.slice(offset, windowSize), total: lexicalPage.total };
    }

    let queryVector = effective.queryVector;
    if (!queryVector && effective.embedder && phrase.trim()) {
      const embedded = await effective.embedder([phrase.trim()]);
      queryVector = embedded[0];
    }
    const vectorHits = queryVector?.length
      ? await this.searchVectors(collection, queryVector, candidateLimit, scope, effective.minSimilarity)
      : [];

    if (mode === 'vector') {
      return { hits: vectorHits.slice(offset, windowSize), total: vectorHits.length };
    }

    const fused = fuseReciprocalRank(lexicalPage.hits, vectorHits, {
      lexicalWeight: effective.lexicalWeight,
      vectorWeight: effective.vectorWeight,
      rrfK: effective.rrfK,
      limit: windowSize,
    });
    const uniqueTotal = new Set([...lexicalPage.hits.map((h) => h.id), ...vectorHits.map((h) => h.id)]).size;
    return { hits: fused.slice(offset, windowSize), total: Math.max(uniqueTotal, lexicalPage.total) };
  }

  private async searchVectors(
    collection: string,
    queryVector: readonly number[],
    limit: number,
    scope?: SearchScope,
    minSimilarity = 0,
  ): Promise<SearchHit[]> {
    const table = collectionTable(collection, this.collectionPrefix);
    const vecTable = this.vectorTableName(table);
    const pool = await this.db();
    const tenant = scope?.field === TENANT_FIELD ? scope.value : undefined;
    const usePgvector = await this.hasPgvector(pool);
    const clean = queryVector.map((v) => (Number.isFinite(v) ? v : 0));

    try {
      if (usePgvector) {
        const literal = `[${clean.join(',')}]`;
        const params: unknown[] = [literal, clean.length];
        let where = `"dims" = $2`;
        if (tenant !== undefined) {
          params.push(tenant);
          where += ` AND "tenant" = $${params.length}`;
        }
        params.push(Math.max(1, Math.floor(limit)));
        const sql = `SELECT "id", (1 - ("vec" <=> $1::vector)) AS score FROM "${vecTable}" WHERE ${where} ORDER BY "vec" <=> $1::vector ASC, "id" ASC LIMIT $${params.length}`;

        // Filtered pgvector HNSW scans can suffer post-filter recall starvation; enable
        // `hnsw.iterative_scan = 'relaxed_order'` (pgvector >= 0.8.0) inside a transaction
        // with graceful savepoint fallback on older pgvector versions.
        let rows: Array<Record<string, unknown>>;
        if (tenant !== undefined && this.hnswIterativeScanSupported !== false) {
          const client = await pool.connect();
          let failed = false;
          try {
            await client.query('BEGIN');
            try {
              await client.query('SAVEPOINT mistri_hnsw_scan');
              await client.query("SET LOCAL hnsw.iterative_scan = 'relaxed_order'");
              await client.query('RELEASE SAVEPOINT mistri_hnsw_scan');
              this.hnswIterativeScanSupported = true;
            } catch (err) {
              await client.query('ROLLBACK TO SAVEPOINT mistri_hnsw_scan').catch(() => {});
              if ((err as { code?: string }).code === '42704') {
                this.hnswIterativeScanSupported = false;
              }
            }
            const res = await client.query(sql, params);
            rows = res.rows;
            await client.query('COMMIT');
          } catch (error) {
            failed = true;
            await client.query('ROLLBACK').catch(() => {});
            throw error;
          } finally {
            client.release(failed);
          }
        } else {
          const res = await pool.query(sql, params);
          rows = res.rows;
        }
        return rows
          .map((row) => ({ id: String(row.id), score: Number(Number(row.score ?? 0).toFixed(8)) }))
          .filter((hit) => hit.score > minSimilarity);
      }

      const params: unknown[] = [clean.length];
      let where = `"dims" = $1`;
      if (tenant !== undefined) {
        params.push(tenant);
        where += ` AND "tenant" = $2`;
      }
      const { rows } = await pool.query(`SELECT "id", "vec" FROM "${vecTable}" WHERE ${where}`, params);
      const scored: SearchHit[] = [];
      for (const row of rows) {
        const vec = Array.isArray(row.vec) ? (row.vec as number[]) : undefined;
        if (!vec || vec.length !== clean.length) continue;
        const sim = cosineSimilarity(clean, vec);
        if (sim > minSimilarity) scored.push({ id: String(row.id), score: Number(sim.toFixed(8)) });
      }
      scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return scored.slice(0, Math.max(0, Math.floor(limit)));
    } catch (error) {
      if ((error as { code?: string }).code === '42P01') return [];
      throw error;
    }
  }

  /** Prune indexed documents whose key (`id` or `${tenant}\0${id}`) is absent from `keepKeys`. */
  async pruneOrphans(collection: string, keepKeys: ReadonlySet<string>, scope?: SearchScope): Promise<number> {
    if (!isIdentifier(collection) || Buffer.byteLength(collection) > MAX_COLLECTION_BYTES) return 0;
    if (!(await this.readFields(collection))) return 0;
    const pool = await this.db();
    const tenantFilter = scope?.field === TENANT_FIELD ? scope.value : undefined;
    const { rows } =
      tenantFilter !== undefined
        ? await pool.query(`SELECT "id", coalesce("${TENANT_FIELD}", '') AS tenant FROM "${collection}" WHERE "${TENANT_FIELD}" = $1`, [
            tenantFilter,
          ])
        : await pool.query(`SELECT "id", coalesce("${TENANT_FIELD}", '') AS tenant FROM "${collection}"`);
    const staleByTenant = new Map<string, string[]>();
    let staleCount = 0;
    for (const row of rows) {
      const id = String(row.id);
      const tenant = String(row.tenant ?? '');
      const composite = tenant ? `${tenant}\0${id}` : id;
      if (!keepKeys.has(composite) && !keepKeys.has(id)) {
        const list = staleByTenant.get(tenant) ?? [];
        list.push(id);
        staleByTenant.set(tenant, list);
        staleCount += 1;
      }
    }
    if (!staleCount) return 0;
    const BATCH = 500;
    const vecTable = this.vectorTableName(collection);
    for (const [tenant, ids] of staleByTenant) {
      for (let i = 0; i < ids.length; i += BATCH) {
        const chunk = ids.slice(i, i + BATCH);
        await pool.query(`DELETE FROM "${collection}" WHERE coalesce("${TENANT_FIELD}", '') = $1 AND "id" = ANY($2::text[])`, [
          tenant,
          chunk,
        ]);
        await pool.query(`DELETE FROM "${vecTable}" WHERE "tenant" = $1 AND "id" = ANY($2::text[])`, [tenant, chunk]).catch(() => {
          /* Companion vector table may not exist on lexical-only collections. */
        });
      }
    }
    return staleCount;
  }

  /** Runs `run`; a statement that meets an undefined column ran against a stale field list, so it runs once more on a fresh one. */
  private async afresh<T>(run: (fresh: boolean) => Promise<T>): Promise<T> {
    try {
      return await run(false);
    } catch (error) {
      if ((error as { code?: string }).code !== '42703') throw error;
      return run(true);
    }
  }

  /** The searchable fields a table holds: the process's cache, or the catalog when `fresh` or not yet read; undefined when the table is not there (never cached, so a table another process creates is seen). */
  private async readFields(table: string, fresh = false): Promise<string[] | undefined> {
    const cached = this.fields.get(table);
    if (cached && !fresh) return cached;
    const found = await this.catalogFields(await this.db(), table);
    if (found) this.fields.set(table, found);
    else this.fields.delete(table);
    return found;
  }

  /** The searchable fields a table holds, from the catalog. Text columns only, so a vector column never reads as a field. */
  private async catalogFields(db: PgQueryable, table: string): Promise<string[] | undefined> {
    const { rows } = await db.query(
      `SELECT a.attname AS name, format_type(a.atttypid, NULL) AS type FROM pg_attribute a ` +
        `JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace ` +
        `WHERE c.relname = $1 AND n.nspname = current_schema() AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
      [table],
    );
    if (!rows.length) return undefined;
    return rows.filter((row) => row.type === 'text' && row.name !== 'id' && row.name !== TENANT_FIELD).map((row) => String(row.name));
  }
}
