/**
 * A SQLite FTS5 index, on Node's built-in `node:sqlite` — the same driver
 * the engine's SQLite adapter uses, so the pack adds no dependency and no
 * service: the index is a file beside the deployment, one FTS5 table per
 * collection, and it survives a restart, which the in-memory provider does
 * not. That is the pack for an App whose tables are the moderate ones
 * Mistri's home turf holds and whose deployment wants no external engine;
 * a large catalog still wants the Typesense pack.
 *
 * Search is an index, never a source of truth: it holds a copy of the
 * fields a resource declares searchable, keyed by the record's primary key,
 * and answers a phrase with keys — the rows themselves are re-read from
 * the database under the reader's own grants. It is core's `SearchIndex`
 * (packages/mistri/src/server/app/searchProvider.ts), and nothing of
 * SQLite's own shape leaves this file: a tenant's scope becomes an exact
 * match on a column here, not in core.
 *
 * Ranking is FTS5's bm25, with an earlier declared field weighing more
 * than a later one, and ties falling to the key, so two runs over the same
 * index answer in the same order. It is full-text ranking, not the memory
 * provider's strict field order: a rare word in a later field can outrank a
 * common word in an earlier one, because bm25 weighs a word by how few
 * documents hold it. A whole-phrase hit is asked beside each word hit
 * (`"stone countertop" OR stone OR countertop`, per field), so a record
 * holding the phrase ranks with the word hits rather than apart from them.
 *
 * FTS5 tables cannot be altered, so a field added to a declaration after
 * the collection exists rebuilds the table: the rows are copied into a new
 * table with the wider shape, the old table is dropped, and the new one is
 * renamed, inside one transaction. A field is never dropped — a declaration
 * that stops naming one leaves its column, unread, rather than rewriting
 * the index.
 *
 * Core already passes the tenant field in with the declared fields, and
 * the definition appends it once, so `ensureCollection` drops it from the
 * incoming list first — naming it twice refuses the create, on every
 * tenant App.
 *
 * FTS5's `id` is an ordinary unindexed column, so a delete by key scans
 * the whole table and a full reindex grows quadratically. A second table
 * maps each (tenant, key) to its FTS rowid, so an update deletes and
 * re-inserts by rowid — a lookup, not a scan — and a rebuild copies rowids
 * with the rows, so the map survives it. The map is backfilled from every
 * row when it is created and holds every row written after, so a key the
 * map lacks is a key the index lacks: nothing falls back to a scan. A
 * record is keyed by its tenant and its id, so two tenants whose records
 * share a primary key hold two documents.
 *
 * Identifiers are never interpolated unchecked: a collection name and every
 * field name must be word characters (the runtime already sanitises a
 * collection to `<prefix>_<app>_<resource>`), and anything else is refused.
 * The names that pass are still quoted in a column list, so a field called
 * `order` or `group` is a column, not a keyword; `rank` and `rowid` are
 * refused by name, because FTS5 reserves them for its own columns.
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  SearchUnavailable,
  cosineSimilarity,
  decodeFloat32Vector,
  documentEmbeddingText,
  encodeFloat32Vector,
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

/** A name this file interpolates into SQL: word characters only, so no quoting is ever needed. */
const isIdentifier = (name: string): boolean => /^[A-Za-z0-9_]+$/.test(name);

const identifier = (name: string, what: string): string => {
  if (!isIdentifier(name)) throw new Error(`${what} "${name}" is not a name of letters, digits and underscores.`);
  return name;
};

/** A searched field: a name, and not one FTS5 keeps for its own columns (`rank`, `rowid`), which a column of that name would shadow. */
const searchedField = (name: string): string => {
  identifier(name, 'A searched field');
  if (/^(rank|rowid)$/i.test(name)) {
    throw new Error(`A searched field "${name}" is a name FTS5 reserves for its own column; rename the field.`);
  }
  return name;
};

const quote = (column: string): string => `"${column}"`;

/** The FTS5 definition of a collection: the key unindexed, each declared field searchable, the tenant unindexed. */
const definition = (fields: readonly string[]): string =>
  ['id UNINDEXED', ...fields.map((field) => quote(searchedField(field))), `${TENANT_FIELD} UNINDEXED`].join(', ');

/** The tokens FTS5's unicode61 tokenizer would read from a phrase: letters, digits and underscores, in order. */
const tokensOf = (phrase: string): string[] => phrase.match(/[\p{L}\p{N}_]+/gu) ?? [];

/** One token as an FTS5 phrase atom: quoted, so a hyphen or other syntax in it is a word, not an operator. */
const atom = (token: string): string => `"${token.replace(/"/g, '""')}"`;

/**
 * The MATCH expression for `phrase` across `fields`: for each field, the
 * whole phrase beside each word, so a phrase hit and a word hit are both
 * asked and bm25 orders them. Empty when the phrase holds no token.
 */
const matchOf = (phrase: string, fields: readonly string[], prefix = false): string | undefined => {
  const tokens = tokensOf(phrase);
  if (!tokens.length) return undefined;
  const atoms = [
    ...(tokens.length > 1 ? [tokens.map(atom).join(' ')] : []),
    ...tokens.map(atom),
    ...(prefix ? tokens.filter((t) => t.length >= 2).map((t) => `${atom(t)}*`) : []),
  ];
  const parts: string[] = [];
  for (const field of fields) for (const phraseAtom of atoms) parts.push(`{${field}} : ${phraseAtom}`);
  return parts.join(' OR ');
};

/** One collection's table, in one file. */
export class SqliteFtsIndex implements SearchIndex {
  readonly collectionPrefix: string;
  /** The fields each collection holds, as `ensureCollection` last left them. */
  private readonly fields = new Map<string, string[]>();
  private readonly ensuredKeys = new Set<string>();
  private readonly ensuredVectors = new Set<string>();
  private readonly searchStmts = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  private readonly stmts = new Map<
    string,
    {
      readonly keyLookup: ReturnType<DatabaseSync['prepare']>;
      readonly keyLookupAll: ReturnType<DatabaseSync['prepare']>;
      readonly deleteRowid: ReturnType<DatabaseSync['prepare']>;
      readonly deleteKey: ReturnType<DatabaseSync['prepare']>;
      readonly deleteKeyAll: ReturnType<DatabaseSync['prepare']>;
      readonly insertKey: ReturnType<DatabaseSync['prepare']>;
      readonly insertRow: ReturnType<DatabaseSync['prepare']>;
      readonly insertRowWithId: ReturnType<DatabaseSync['prepare']>;
    }
  >();

  constructor(
    private readonly db: DatabaseSync,
    collectionPrefix: string,
    private readonly hybrid?: HybridSearchOptions,
  ) {
    this.collectionPrefix = collectionPrefix;
  }

  private clearTableStmts(table: string): void {
    this.stmts.delete(table);
    const prefix = `${table}\0`;
    for (const key of this.searchStmts.keys()) {
      if (key.startsWith(prefix)) this.searchStmts.delete(key);
    }
  }

  /** The collection exists and holds every field named; a field added later rebuilds the table to hold it. */
  async ensureCollection(name: string, fields: readonly string[]): Promise<void> {
    const table = identifier(name, 'A search collection');
    /* Core already passes the tenant field in; the definition appends it
       once, so it is dropped here first — naming it twice refuses the
       create, on every tenant App. */
    const wanted = fields.filter((field) => field !== TENANT_FIELD).map(searchedField);
    const have = this.fields.get(table) ?? this.readFields(table);
    if (!have) {
      this.db.exec(`CREATE VIRTUAL TABLE "${table}" USING fts5(${definition(wanted)}, tokenize='unicode61')`);
      this.fields.set(table, [...wanted]);
      this.clearTableStmts(table);
      this.ensureKeys(table);
      return;
    }
    this.ensureKeys(table);
    const missing = wanted.filter((field) => !have.includes(field));
    if (!missing.length) return;
    const next = [...have, ...missing];
    this.db.exec('BEGIN');
    try {
      this.db.exec(`CREATE VIRTUAL TABLE "${table}__next" USING fts5(${definition(next)}, tokenize='unicode61')`);
      /* Rowids travel with the rows, so the key map still names the same
         rows after the rename — it is not rebuilt, only the table is. */
      const columns = ['rowid', 'id', ...have, TENANT_FIELD].map(quote).join(', ');
      this.db.exec(`INSERT INTO "${table}__next"(${columns}) SELECT ${columns} FROM "${table}"`);
      this.db.exec(`DROP TABLE "${table}"`);
      this.db.exec(`ALTER TABLE "${table}__next" RENAME TO "${table}"`);
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* The rollback itself failed; the error below is the one that matters. */
      }
      throw error;
    }
    this.fields.set(table, next);
    this.clearTableStmts(table);
  }

  /** The (tenant, key)-to-rowid map for `table`, created when absent and backfilled once from the rows already there. An untenanted record keys on the empty tenant. */
  private ensureKeys(table: string): void {
    if (this.ensuredKeys.has(table)) return;
    const keys = `${table}__keys`;
    const found = this.db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?`).get(keys) as
      | { count: number }
      | undefined;
    if (found && found.count > 0) {
      this.ensuredKeys.add(table);
      return;
    }
    this.db.exec(`CREATE TABLE "${keys}"(tenant TEXT NOT NULL, id TEXT NOT NULL, rowid INTEGER NOT NULL, PRIMARY KEY (tenant, id))`);
    this.db.exec(`INSERT INTO "${keys}"(tenant, id, rowid) SELECT coalesce("${TENANT_FIELD}", ''), id, rowid FROM "${table}"`);
    this.ensuredKeys.add(table);
  }

  private statementsFor(table: string, held: readonly string[]) {
    let cached = this.stmts.get(table);
    if (!cached) {
      const keys = `${table}__keys`;
      const columns = ['id', ...held, TENANT_FIELD];
      const quotedCols = columns.map(quote).join(', ');
      const placeholders = columns.map(() => '?').join(', ');
      cached = {
        keyLookup: this.db.prepare(`SELECT rowid FROM "${keys}" WHERE tenant = ? AND id = ?`),
        keyLookupAll: this.db.prepare(`SELECT rowid FROM "${keys}" WHERE id = ?`),
        deleteRowid: this.db.prepare(`DELETE FROM "${table}" WHERE rowid = ?`),
        deleteKey: this.db.prepare(`DELETE FROM "${keys}" WHERE tenant = ? AND id = ?`),
        deleteKeyAll: this.db.prepare(`DELETE FROM "${keys}" WHERE id = ?`),
        insertKey: this.db.prepare(`INSERT INTO "${keys}"(tenant, id, rowid) VALUES (?, ?, ?)`),
        insertRow: this.db.prepare(`INSERT INTO "${table}"(${quotedCols}) VALUES (${placeholders})`),
        insertRowWithId: this.db.prepare(`INSERT INTO "${table}"("rowid", ${quotedCols}) VALUES (?, ${placeholders})`),
      };
      this.stmts.set(table, cached);
    }
    return cached;
  }

  /** One unit of work or none: a delete without its insert would lose a document. */
  private transact(work: () => void): void {
    this.db.exec('BEGIN');
    try {
      work();
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* The rollback itself failed; the error below is the one that matters. */
      }
      throw error;
    }
  }

  private writeOne(stmts: ReturnType<SqliteFtsIndex['statementsFor']>, columns: readonly string[], document: SearchDocument): void {
    const tenant = document[TENANT_FIELD] ?? '';
    const values: SQLInputValue[] = columns.map((column) =>
      column === 'id' ? document.id : ((document[column] ?? null) as SQLInputValue),
    );
    const known = (stmts.keyLookup.get(tenant, document.id) as { rowid: number } | undefined)?.rowid;
    if (known !== undefined) {
      stmts.deleteRowid.run(known);
      stmts.insertRowWithId.run(known, ...values);
      return;
    }
    const result = stmts.insertRow.run(...values);
    stmts.insertKey.run(tenant, document.id, result.lastInsertRowid);
  }

  private ensureVectors(table: string): void {
    if (this.ensuredVectors.has(table)) return;
    const vecTable = `${table}__vec`;
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS "${vecTable}"(tenant TEXT NOT NULL, id TEXT NOT NULL, dims INTEGER NOT NULL, vec BLOB NOT NULL, PRIMARY KEY (tenant, id))`,
    );
    this.ensuredVectors.add(table);
  }

  private hasVectorTable(table: string): boolean {
    if (this.ensuredVectors.has(table)) return true;
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?`).get(`${table}__vec`) as
      | { count: number }
      | undefined;
    if (row && row.count > 0) {
      this.ensuredVectors.add(table);
      return true;
    }
    return false;
  }

  private writeEmbedding(table: string, tenant: string, id: string, vector: readonly number[]): void {
    if (!vector.length) return;
    this.ensureVectors(table);
    const bytes = encodeFloat32Vector(vector);
    this.db
      .prepare(`INSERT OR REPLACE INTO "${table}__vec"(tenant, id, dims, vec) VALUES (?, ?, ?, ?)`)
      .run(tenant, id, vector.length, bytes);
  }

  /** Store or replace a dense float embedding vector for an indexed document. */
  async upsertEmbedding(collection: string, id: string, vector: readonly number[], scope?: SearchScope): Promise<void> {
    const table = identifier(collection, 'A search collection');
    const tenant = scope?.field === TENANT_FIELD ? scope.value : '';
    this.writeEmbedding(table, tenant, id, vector);
  }

  /** The record's document, replacing the document its tenant and key already had; a document whose collection was never ensured is ensured from its own fields. */
  async upsert(collection: string, document: SearchDocument): Promise<void> {
    const table = identifier(collection, 'A search collection');
    const fields = Object.keys(document).filter((key) => key !== 'id' && key !== TENANT_FIELD);
    await this.ensureCollection(table, fields);
    const held = this.fields.get(table)!;
    const columns = ['id', ...held, TENANT_FIELD];
    const stmts = this.statementsFor(table, held);
    let embedding: readonly number[] | undefined;
    if (this.hybrid?.embedder) {
      const text = documentEmbeddingText(document, held);
      if (text) {
        const vectors = await this.hybrid.embedder([text]);
        embedding = vectors[0];
      }
    }
    this.transact(() => {
      this.writeOne(stmts, columns, document);
      if (embedding?.length) this.writeEmbedding(table, document[TENANT_FIELD] ?? '', document.id, embedding);
    });
  }

  /** Bulk upsert an entire batch of documents inside a single SQLite transaction. */
  async upsertBatch(collection: string, documents: readonly SearchDocument[]): Promise<void> {
    if (!documents.length) return;
    const table = identifier(collection, 'A search collection');
    const fieldSet = new Set<string>();
    for (const document of documents) {
      for (const key of Object.keys(document)) {
        if (key !== 'id' && key !== TENANT_FIELD) fieldSet.add(key);
      }
    }
    await this.ensureCollection(table, [...fieldSet]);
    const held = this.fields.get(table)!;
    const columns = ['id', ...held, TENANT_FIELD];
    const stmts = this.statementsFor(table, held);
    let embeddings: readonly (readonly number[])[] | undefined;
    if (this.hybrid?.embedder) {
      const texts = documents.map((document) => documentEmbeddingText(document, held));
      embeddings = await this.hybrid.embedder(texts);
    }
    this.transact(() => {
      for (let i = 0; i < documents.length; i++) {
        const document = documents[i]!;
        this.writeOne(stmts, columns, document);
        const vec = embeddings?.[i];
        if (vec?.length) this.writeEmbedding(table, document[TENANT_FIELD] ?? '', document.id, vec);
      }
    });
  }

  /**
   * Gone from the index; a document that was never there is gone already, and a collection never ensured holds
   * nothing — as does a name the index cannot hold. With a tenant scope only that tenant's document goes; without
   * one, every tenant's document under that key does; core names the tenant of a tenant-owned row's removal (appSearchRuntime.ts).
   */
  async remove(collection: string, id: string, scope?: SearchScope): Promise<void> {
    if (!isIdentifier(collection)) return;
    const table = collection;
    const held = this.fields.get(table) ?? this.readFields(table);
    if (!held) return;
    this.ensureKeys(table);
    const stmts = this.statementsFor(table, held);
    const tenant = scope?.field === TENANT_FIELD ? scope.value : undefined;
    const hasVec = this.hasVectorTable(table);
    this.transact(() => {
      const rows = (tenant === undefined ? stmts.keyLookupAll.all(id) : stmts.keyLookup.all(tenant, id)) as Array<{ rowid: number }>;
      for (const row of rows) stmts.deleteRowid.run(row.rowid);
      if (tenant === undefined) stmts.deleteKeyAll.run(id);
      else stmts.deleteKey.run(tenant, id);
      if (hasVec) {
        if (tenant === undefined) this.db.prepare(`DELETE FROM "${table}__vec" WHERE id = ?`).run(id);
        else this.db.prepare(`DELETE FROM "${table}__vec" WHERE tenant = ? AND id = ?`).run(tenant, id);
      }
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
    if (this.hybrid && (this.hybrid.mode === 'hybrid' || this.hybrid.mode === 'vector') && this.hybrid.embedder) {
      const page = await this.searchHybrid(collection, phrase, fields, limit, scope, { ...this.hybrid, ...options });
      return page.hits.map((hit) => hit.id);
    }
    return this.searchLexical(collection, phrase, fields, limit, scope, options);
  }

  private async searchLexical(
    collection: string,
    phrase: string,
    fields: readonly string[],
    limit: number,
    scope?: SearchScope,
    options?: { readonly offset?: number; readonly prefix?: boolean },
  ): Promise<string[]> {
    if (limit <= 0 || !isIdentifier(collection)) return [];
    const table = collection;
    const held = this.fields.get(table) ?? this.readFields(table);
    if (!held) return [];
    const asked = fields.filter((field) => isIdentifier(field) && held.includes(field));
    if (!asked.length) return [];
    const match = matchOf(phrase, asked, options?.prefix === true);
    if (!match) return [];
    const params: SQLInputValue[] = [match];
    let scopeField = '';
    if (scope) {
      if (!isIdentifier(scope.field)) return [];
      if (scope.field !== TENANT_FIELD && !held.includes(scope.field)) return [];
      scopeField = scope.field;
      params.push(scope.value);
    }
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    params.push(Math.floor(limit), offset);
    const cacheKey = `${table}\0${asked.join(',')}\0${scopeField}`;
    let stmt = this.searchStmts.get(cacheKey);
    if (!stmt) {
      /* bm25 weights follow the table's columns in order, the key and the
         tenant included at zero: a searched field weighs by its place in the
         asked order (an earlier field more), and an unsearched column weighs
         nothing, so it cannot lift a match. */
      const weights = [
        '0.0',
        ...held.map((field) => {
          const at = asked.indexOf(field);
          return at < 0 ? '0.0' : String(asked.length - at);
        }),
        '0.0',
      ];
      const where = scopeField ? `"${table}" MATCH ? AND "${scopeField}" = ?` : `"${table}" MATCH ?`;
      stmt = this.db.prepare(
        `SELECT id FROM "${table}" WHERE ${where} ORDER BY bm25("${table}", ${weights.join(', ')}), id LIMIT ? OFFSET ?`,
      );
      if (this.searchStmts.size >= 128) this.searchStmts.delete(this.searchStmts.keys().next().value!);
      this.searchStmts.set(cacheKey, stmt);
    }
    try {
      return (stmt.all(...params) as Array<{ id: string }>).map((row) => row.id);
    } catch (error) {
      throw new SearchUnavailable(`search "${table}" could not be asked: ${(error as Error).message}`);
    }
  }

  /** Ranked search returning positive BM25 scores, highlighted snippets, and exact total hit count. */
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
    const table = collection;
    const held = this.fields.get(table) ?? this.readFields(table);
    if (!held) return { hits: [], total: 0 };
    const asked = fields.filter((field) => isIdentifier(field) && held.includes(field));
    if (!asked.length) return { hits: [], total: 0 };
    const match = matchOf(phrase, asked, options?.prefix === true);
    if (!match) return { hits: [], total: 0 };
    const baseParams: SQLInputValue[] = [match];
    let scopeField = '';
    if (scope) {
      if (!isIdentifier(scope.field)) return { hits: [], total: 0 };
      if (scope.field !== TENANT_FIELD && !held.includes(scope.field)) return { hits: [], total: 0 };
      scopeField = scope.field;
      baseParams.push(scope.value);
    }
    const weights = [
      '0.0',
      ...held.map((field) => {
        const at = asked.indexOf(field);
        return at < 0 ? '0.0' : String(asked.length - at);
      }),
      '0.0',
    ];
    const where = scopeField ? `"${table}" MATCH ? AND "${scopeField}" = ?` : `"${table}" MATCH ?`;
    const snippetSelects = asked
      .map((field, idx) => `snippet("${table}", ${held.indexOf(field) + 1}, '<mark>', '</mark>', '…', 12) AS "snippet_${idx}"`)
      .join(', ');
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    try {
      const countRow = this.db.prepare(`SELECT COUNT(*) AS total FROM "${table}" WHERE ${where}`).get(...baseParams) as
        | { total: number }
        | undefined;
      const rows = this.db
        .prepare(
          `SELECT id, -bm25("${table}", ${weights.join(', ')}) AS score, ${snippetSelects} ` +
            `FROM "${table}" WHERE ${where} ORDER BY bm25("${table}", ${weights.join(', ')}), id LIMIT ? OFFSET ?`,
        )
        .all(...baseParams, Math.floor(limit), offset) as Array<Record<string, unknown>>;
      return {
        total: Number(countRow?.total ?? 0),
        hits: rows.map((row) => {
          let snippet: string | undefined;
          let fallback: string | undefined;
          for (let i = 0; i < asked.length; i++) {
            const candidate = row[`snippet_${i}`];
            if (typeof candidate !== 'string' || !candidate) continue;
            if (candidate.includes('<mark>')) {
              snippet = candidate;
              break;
            }
            if (fallback === undefined) fallback = candidate;
          }
          const chosen = snippet ?? fallback;
          return {
            id: String(row.id),
            score: Number(row.score ?? 0),
            ...(chosen ? { snippet: chosen } : {}),
          };
        }),
      };
    } catch (error) {
      throw new SearchUnavailable(`search "${table}" could not be asked: ${(error as Error).message}`);
    }
  }

  /** Hybrid lexical + Float32 cosine vector search fused with Reciprocal Rank Fusion (RRF). */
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
      ? this.searchVectors(collection, queryVector, candidateLimit, scope, effective.minSimilarity)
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

  private searchVectors(table: string, queryVector: readonly number[], limit: number, scope?: SearchScope, minSimilarity = 0): SearchHit[] {
    const k = Math.max(0, Math.floor(limit));
    if (k === 0 || !this.hasVectorTable(table)) return [];
    const tenant = scope?.field === TENANT_FIELD ? scope.value : undefined;
    const stmt =
      tenant !== undefined
        ? this.db.prepare(`SELECT id, vec FROM "${table}__vec" WHERE tenant = ? AND dims = ?`)
        : this.db.prepare(`SELECT id, vec FROM "${table}__vec" WHERE dims = ?`);
    const iter = (tenant !== undefined ? stmt.iterate(tenant, queryVector.length) : stmt.iterate(queryVector.length)) as Iterable<{
      id: string;
      vec: Uint8Array;
    }>;

    // Stream rows one at a time and keep only a bounded top-K list in O(k) memory.
    const top: SearchHit[] = [];
    const compare = (a: SearchHit, b: SearchHit) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    for (const row of iter) {
      if (!(row.vec instanceof Uint8Array)) continue;
      const vec = decodeFloat32Vector(row.vec);
      const sim = cosineSimilarity(queryVector, vec);
      if (sim <= minSimilarity) continue;
      const hit: SearchHit = { id: String(row.id), score: Number(sim.toFixed(8)) };
      if (top.length < k) {
        top.push(hit);
        if (top.length === k) top.sort(compare);
      } else if (compare(hit, top[k - 1]!) < 0) {
        top[k - 1] = hit;
        for (let i = k - 1; i > 0 && compare(top[i]!, top[i - 1]!) < 0; i -= 1) {
          const tmp = top[i - 1]!;
          top[i - 1] = top[i]!;
          top[i] = tmp;
        }
      }
    }
    if (top.length < k) top.sort(compare);
    return top;
  }

  /** Prune indexed documents whose key (`id` or `${tenant}\0${id}`) is absent from `keepKeys`. */
  async pruneOrphans(collection: string, keepKeys: ReadonlySet<string>, scope?: SearchScope): Promise<number> {
    if (!isIdentifier(collection)) return 0;
    const table = collection;
    const held = this.fields.get(table) ?? this.readFields(table);
    if (!held) return 0;
    this.ensureKeys(table);
    const keys = `${table}__keys`;
    const stmts = this.statementsFor(table, held);
    const tenantFilter = scope?.field === TENANT_FIELD ? scope.value : undefined;
    const existing = (
      tenantFilter !== undefined
        ? this.db.prepare(`SELECT tenant, id, rowid FROM "${keys}" WHERE tenant = ?`).all(tenantFilter)
        : this.db.prepare(`SELECT tenant, id, rowid FROM "${keys}"`).all()
    ) as Array<{ tenant: string; id: string; rowid: number }>;
    const stale = existing.filter((row) => {
      const composite = row.tenant ? `${row.tenant}\0${row.id}` : row.id;
      return !keepKeys.has(composite) && !keepKeys.has(row.id);
    });
    if (!stale.length) return 0;
    const hasVec = this.hasVectorTable(table);
    const deleteVec = hasVec ? this.db.prepare(`DELETE FROM "${table}__vec" WHERE tenant = ? AND id = ?`) : undefined;
    this.transact(() => {
      for (const row of stale) {
        stmts.deleteRowid.run(row.rowid);
        stmts.deleteKey.run(row.tenant, row.id);
        deleteVec?.run(row.tenant, row.id);
      }
    });
    return stale.length;
  }

  /** The fields a table on disk holds, remembered for the next call; undefined when the table is not there. */
  private readFields(table: string): string[] | undefined {
    try {
      const rows = this.db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as Array<{ name: string }>;
      if (!rows.length) return undefined;
      const held = rows.map((row) => row.name).filter((name) => name !== 'id' && name !== TENANT_FIELD);
      this.fields.set(table, held);
      return held;
    } catch {
      return undefined;
    }
  }
}
