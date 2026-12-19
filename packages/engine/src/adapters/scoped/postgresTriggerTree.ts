/**
 * PostgreSQL trigger catalog queries and stored `pg_node_tree` structural
 * reader: builds search_path-immune `pg_catalog` SQL statements for trigger
 * introspection and before-commit attestation, and parses PostgreSQL's stored
 * node trees so `postgresTriggers.ts` can verify trigger expressions without
 * trusting search_path resolution.
 */

/** Oids below this are the database's own (FirstNormalObjectId): made by initdb, never by a user. */
export const FIRST_NORMAL_OID = 16384;

/*
 * The operators the proof's own catalog reads compare by, named in pg_catalog. An operator is found through the
 * search_path like a table is, and one of the same argument types in a schema ahead of pg_catalog wins: with
 * `public, pg_catalog`, `CREATE OPERATOR public.= (leftarg = oid, rightarg = oid, function = oidne)` would turn
 * every `=` here into its opposite. The key operators the proof accepts are judged by what they are, not their
 * name (keyOperators below); these are the proof's own. Functions and types here are named in pg_catalog too.
 */
const EQ = 'OPERATOR(pg_catalog.=)';
const NE = 'OPERATOR(pg_catalog.<>)';
const LT = 'OPERATOR(pg_catalog.<)';
const GT = 'OPERATOR(pg_catalog.>)';
const PLUS = 'OPERATOR(pg_catalog.+)';
export const CATALOG_OPERATORS = { EQ, NE, LT, GT, PLUS } as const;
/** B-tree's access method (pg_am.dat): fixed by the server's source, the same in every database. */
export const BTREE = '403::pg_catalog.oid';

/**
 * A type with its domains unwrapped, and the type modifier of the last one that has one (a domain over varchar(3)
 * compares as varchar(3)), as a subquery of `(type, typmod)` over the type and modifier expressions given.
 */
export const baseType = (type: string, typmod: string) => `(WITH RECURSIVE d(type, typmod, depth) AS (
         SELECT ${type}, ${typmod}, 0
         UNION ALL
         SELECT t.typbasetype, CASE WHEN t.typtypmod ${NE} -1 THEN t.typtypmod ELSE d.typmod END, d.depth ${PLUS} 1
           FROM d JOIN pg_catalog.pg_type t ON t.oid ${EQ} d.type WHERE t.typtype ${EQ} 'd' AND d.depth ${LT} 32)
       SELECT d.type, d.typmod FROM d ORDER BY depth DESC LIMIT 1)`;

/**
 * The default B-tree operator class of a (base) type, as a scalar subquery: its own, or the one class a binary cast
 * from it (varchar to text), an enum or an array reaches; NULL where there is none or more than one. What an index
 * of the type is built with unless it says otherwise, and so what its equality means.
 */
export const defaultBtreeClass = (type: string) => `(SELECT coalesce(
         (SELECT oc.oid FROM pg_catalog.pg_opclass oc
           WHERE oc.opcmethod ${EQ} ${BTREE} AND oc.opcdefault AND oc.opcintype ${EQ} ${type}),
         (SELECT pg_catalog.min(oc.oid) FROM pg_catalog.pg_opclass oc JOIN pg_catalog.pg_type bt ON bt.oid ${EQ} ${type}
           WHERE oc.opcmethod ${EQ} ${BTREE} AND oc.opcdefault
             AND (EXISTS (SELECT 1 FROM pg_catalog.pg_cast c
                           WHERE c.castsource ${EQ} ${type} AND c.casttarget ${EQ} oc.opcintype AND c.castmethod ${EQ} 'b')
                  OR (oc.opcintype ${EQ} 'pg_catalog.anyenum'::pg_catalog.regtype AND bt.typtype ${EQ} 'e')
                  OR (oc.opcintype ${EQ} 'pg_catalog.anyarray'::pg_catalog.regtype AND bt.typcategory ${EQ} 'A'))
          HAVING pg_catalog.count(*) ${EQ} 1)))`;

/** One row of {@link postgresTriggerStatement}. */
export interface PostgresTriggerRow {
  schema: string;
  table: string;
  /** The trigger's own relation, quoted for SQL: where its conditions are parsed. */
  relation: string;
  name: string;
  type: number;
  columns: string[];
  listed: number;
  generated: boolean;
  constraint: boolean;
  transition: boolean;
  qual: string;
  language: string;
  kind: string;
  definer: boolean;
  configured: boolean;
  arguments: number;
  source: string;
  version: string;
  around: string;
}

/*
 * Every function, operator and type the catalog reads below name is named in pg_catalog, as the proof's own reads
 * are (EQ above): one of those the search_path finds first can be anyone's. An exact signature in pg_catalog wins
 * over the search_path only where pg_catalog is searched first, and a polymorphic one (cardinality(anyarray),
 * array_agg(anynonarray), to_jsonb(anyelement), format(text, VARIADIC "any"), anyarray || anyarray) loses to an
 * exact one anywhere on the path: `CREATE FUNCTION public.cardinality(text[])` by a role with nothing but CREATE on
 * public made every table's triggers read as none, and a scoped write fire them unproven.
 */
export const CAT = 'OPERATOR(pg_catalog.||)';
const NOT_LIKE = 'OPERATOR(pg_catalog.!~)';
const GE = 'OPERATOR(pg_catalog.>=)';
const JSON_TEXT = 'OPERATOR(pg_catalog.->>)';

/** The versions of everything a user made that decides what a condition resolves to: functions, operators, casts. */
const AROUND = `(SELECT pg_catalog.md5(coalesce(pg_catalog.string_agg(f.oid::pg_catalog.text ${CAT} ':' ${CAT} f.xmin::pg_catalog.text, ',' ORDER BY f.oid), ''))
          FROM pg_catalog.pg_proc f WHERE f.oid ${GE} ${FIRST_NORMAL_OID}::pg_catalog.oid)
       ${CAT} (SELECT pg_catalog.md5(coalesce(pg_catalog.string_agg(o.oid::pg_catalog.text ${CAT} ':' ${CAT} o.xmin::pg_catalog.text, ',' ORDER BY o.oid), ''))
          FROM pg_catalog.pg_operator o WHERE o.oid ${GE} ${FIRST_NORMAL_OID}::pg_catalog.oid)
       ${CAT} (SELECT pg_catalog.md5(coalesce(pg_catalog.string_agg(k.oid::pg_catalog.text ${CAT} ':' ${CAT} k.xmin::pg_catalog.text, ',' ORDER BY k.oid), ''))
          FROM pg_catalog.pg_cast k WHERE k.oid ${GE} ${FIRST_NORMAL_OID}::pg_catalog.oid)`;

/**
 * The relations a write to `root` (an oid expression) may reach, itself first: its partitions and inheritance
 * children, to any depth. A write through a partitioned table lands in a leaf, and an update or delete through an
 * inheritance parent reaches its children's rows; each fires its own triggers.
 */
const tree = (root: string) => `WITH RECURSIVE tree(relid) AS (
         SELECT ${root} UNION SELECT i.inhrelid FROM tree JOIN pg_catalog.pg_inherits i ON i.inhparent ${EQ} tree.relid)`;

/**
 * Whether trigger `t` is one of a write to `root`'s own, rather than a clone a partition keeps of a trigger on a
 * relation in the same tree (`tgparentid`, PostgreSQL 13 and later; earlier, clones are internal), which is
 * judged once, where it was made. Read through to_jsonb so a server without the column reads none.
 */
const own = (t: string) =>
  `NOT ${t}.tgisinternal AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger parent
     WHERE parent.oid ${EQ} coalesce((pg_catalog.to_jsonb(${t}) ${JSON_TEXT} 'tgparentid')::pg_catalog.oid, 0::pg_catalog.oid)
       AND parent.tgrelid ${EQ} ANY (SELECT relid FROM tree))`;

/** A trigger's name as a refusal says it: its own, or `relation.name` when it is on a partition or child. */
const named = (t: string, root: string, relation: string) =>
  `CASE WHEN ${t}.tgrelid ${EQ} ${root} THEN ${t}.tgname::pg_catalog.text ELSE ${relation}.relname::pg_catalog.text ${CAT} '.' ${CAT} ${t}.tgname::pg_catalog.text END`;

/** The names of the triggers a write to `root` (an oid expression) may fire, sorted: what the scope catalog's facts count. */
export const postgresTreeTriggerNames = (root: string): string => `(${tree(root)}
  SELECT coalesce(pg_catalog.array_agg(fired.name ORDER BY fired.name), '{}'::pg_catalog.text[]) FROM (
    SELECT ${named('t', root, 'k')} AS name FROM tree
      JOIN pg_catalog.pg_trigger t ON t.tgrelid ${EQ} tree.relid JOIN pg_catalog.pg_class k ON k.oid ${EQ} t.tgrelid
     WHERE ${own('t')}) AS fired)`;

/**
 * Every user trigger a write to a table may fire, with what the proof reads: the table's own and each of its
 * partitions' and children's, keyed by the table written. `wanted` reads those of the tables named by `$1`
 * (schemas) and `$2` (names); otherwise every ordinary or partitioned table outside the system's schemas, with no
 * parameters (for `mistri check`).
 */
export function postgresTriggerStatement(wanted: boolean): string {
  const filter = wanted
    ? `EXISTS (SELECT 1 FROM ROWS FROM (pg_catalog.unnest($1::pg_catalog.text[]), pg_catalog.unnest($2::pg_catalog.text[])) AS w(schema, name)
                WHERE n.nspname ${EQ} w.schema AND r.relname ${EQ} w.name)`
    : `r.relkind ${EQ} ANY (ARRAY['r', 'p']::pg_catalog."char"[])
       AND n.nspname::pg_catalog.text ${NE} ALL (ARRAY['pg_catalog', 'information_schema']::pg_catalog.text[])
       AND n.nspname::pg_catalog.text ${NOT_LIKE} '^pg_(toast_)?temp_'`;
  return `WITH around AS MATERIALIZED (SELECT ${AROUND} AS around)
SELECT n.nspname::pg_catalog.text AS schema, r.relname::pg_catalog.text AS "table",
       pg_catalog.format('%I.%I', cn.nspname, c.relname) AS relation,
       fired.name, t.tgtype::pg_catalog.int4 AS type,
       ARRAY(SELECT a.attname::pg_catalog.text FROM pg_catalog.unnest(t.tgattr::pg_catalog.int2[]) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid ${EQ} c.oid AND a.attnum ${EQ} k.attnum ORDER BY k.ord) AS columns,
       pg_catalog.cardinality(t.tgattr::pg_catalog.int2[]) AS listed,
       EXISTS (SELECT 1 FROM pg_catalog.unnest(t.tgattr::pg_catalog.int2[]) AS k(attnum)
                 JOIN pg_catalog.pg_attribute a ON a.attrelid ${EQ} c.oid AND a.attnum ${EQ} k.attnum WHERE a.attgenerated ${NE} '') AS generated,
       t.tgconstraint ${NE} 0::pg_catalog.oid AS "constraint",
       (t.tgoldtable IS NOT NULL OR t.tgnewtable IS NOT NULL) AS transition,
       coalesce(t.tgqual::pg_catalog.text, '') AS qual,
       l.lanname::pg_catalog.text AS language, p.prokind::pg_catalog.text AS kind, p.prosecdef AS definer,
       p.proconfig IS NOT NULL AS configured, p.pronargs::pg_catalog.int4 AS arguments, p.prosrc AS source,
       p.oid::pg_catalog.text ${CAT} ':' ${CAT} p.xmin::pg_catalog.text AS version,
       around.around
  FROM pg_catalog.pg_class r
  JOIN pg_catalog.pg_namespace n ON n.oid ${EQ} r.relnamespace
  CROSS JOIN LATERAL (${tree('r.oid')}
    SELECT t.oid, ${named('t', 'r.oid', 'k')} AS name FROM tree
      JOIN pg_catalog.pg_trigger t ON t.tgrelid ${EQ} tree.relid JOIN pg_catalog.pg_class k ON k.oid ${EQ} t.tgrelid
     WHERE ${own('t')}) AS fired
  JOIN pg_catalog.pg_trigger t ON t.oid ${EQ} fired.oid
  JOIN pg_catalog.pg_class c ON c.oid ${EQ} t.tgrelid
  JOIN pg_catalog.pg_namespace cn ON cn.oid ${EQ} c.relnamespace
  JOIN pg_catalog.pg_proc p ON p.oid ${EQ} t.tgfoid
  JOIN pg_catalog.pg_language l ON l.oid ${EQ} p.prolang
  CROSS JOIN around
 WHERE ${filter}
 ORDER BY 1, 2, 4`;
}

/** Compact attestation statement for beforeCommit: compares each relied table's trigger version string against $3 and raises a tagged 22P02 on any mismatch. */
export function postgresTriggerAttestationStatement(sentinel: string): string {
  return `WITH around AS MATERIALIZED (SELECT ${AROUND} AS around),
     expected AS (
       SELECT w.schema, w.name, w.version
         FROM ROWS FROM (
           pg_catalog.unnest($1::pg_catalog.text[]),
           pg_catalog.unnest($2::pg_catalog.text[]),
           pg_catalog.unnest($3::pg_catalog.text[])
         ) AS w(schema, name, version)
     ),
     actual AS (
       SELECT n.nspname::pg_catalog.text AS schema, r.relname::pg_catalog.text AS name,
              pg_catalog.string_agg(
                fired.name ${CAT} '=' ${CAT} p.oid::pg_catalog.text ${CAT} ':' ${CAT} p.xmin::pg_catalog.text ${CAT} '/' ${CAT} around.around,
                ';' ORDER BY fired.name
              ) AS version
         FROM pg_catalog.pg_class r
         JOIN pg_catalog.pg_namespace n ON n.oid ${EQ} r.relnamespace
         CROSS JOIN LATERAL (${tree('r.oid')}
           SELECT t.oid, ${named('t', 'r.oid', 'k')} AS name FROM tree
             JOIN pg_catalog.pg_trigger t ON t.tgrelid ${EQ} tree.relid JOIN pg_catalog.pg_class k ON k.oid ${EQ} t.tgrelid
            WHERE ${own('t')}) AS fired
         JOIN pg_catalog.pg_trigger t ON t.oid ${EQ} fired.oid
         JOIN pg_catalog.pg_proc p ON p.oid ${EQ} t.tgfoid
         CROSS JOIN around
        WHERE EXISTS (SELECT 1 FROM expected e WHERE n.nspname ${EQ} e.schema AND r.relname ${EQ} e.name)
        GROUP BY n.nspname, r.relname
     )
SELECT ('${sentinel}: ' ${CAT} e.schema ${CAT} '.' ${CAT} e.name)::pg_catalog.int4
  FROM expected e
  LEFT JOIN actual a ON a.schema ${EQ} e.schema AND a.name ${EQ} e.name
 WHERE a.version IS NULL OR a.version ${NE} e.version`;
}

/** Whether a row has the shape the statement answers; anything else is a catalog this code does not know. */
export function isPostgresTriggerRow(row: unknown): row is PostgresTriggerRow {
  if (!row || typeof row !== 'object') return false;
  const r = row as Record<string, unknown>;
  const strings = ['schema', 'table', 'relation', 'name', 'qual', 'language', 'kind', 'source', 'version', 'around'];
  const booleans = ['generated', 'constraint', 'transition', 'definer', 'configured'];
  const numbers = ['type', 'listed', 'arguments'];
  return (
    strings.every((key) => typeof r[key] === 'string') &&
    booleans.every((key) => typeof r[key] === 'boolean') &&
    numbers.every((key) => Number.isInteger(r[key])) &&
    Array.isArray(r.columns) &&
    r.columns.every((column) => typeof column === 'string')
  );
}

/** What a trigger's proof was made from: changes to any of it change this. */
export const triggerVersion = (row: PostgresTriggerRow): string => `${row.name}=${row.version}/${row.around}`;

/** The expression nodes a condition may hold: nothing that reads a table, coerces through a type's own code or runs a domain's checks. */
export const EXPRESSION_NODES = new Set([
  'OPEXPR',
  'VAR',
  'CONST',
  'BOOLEXPR',
  'NULLTEST',
  'BOOLEANTEST',
  'RELABELTYPE',
  'SCALARARRAYOPEXPR',
  'DISTINCTEXPR',
  'NULLIFEXPR',
  'CASEEXPR',
  'CASEWHEN',
  'CASETESTEXPR',
  'COALESCEEXPR',
  'FUNCEXPR',
  'ARRAYEXPR',
]);
/** What the view selecting the conditions adds around them: one query over the trigger's table twice. */
export const VIEW_NODES = new Set([
  ...EXPRESSION_NODES,
  'QUERY',
  'RANGETBLENTRY',
  'ALIAS',
  'RTEPERMISSIONINFO',
  'FROMEXPR',
  'RANGETBLREF',
  'TARGETENTRY',
]);
/**
 * What one key equality, alone in a scalar subquery over its table, may parse to: the view and the subquery around
 * it, the operator, the two columns, the subquery's `true`, and a relabel (a domain to its base type, varchar to
 * text), which changes no value. A cast or a conversion of either side (`char(3)` to text drops trailing spaces,
 * int8 to float8 rounds) would compare a value other than the one the proof reads the row by.
 */
export const KEY_NODES = new Set([
  'QUERY',
  'RANGETBLENTRY',
  'ALIAS',
  'RTEPERMISSIONINFO',
  'FROMEXPR',
  'RANGETBLREF',
  'TARGETENTRY',
  'SUBLINK',
  'OPEXPR',
  'VAR',
  'CONST',
  'RELABELTYPE',
]);
export const KEY_CAST =
  "a key of it compares through a cast or a conversion of one side: a key's two sides must be columns of the same type";
export const KEY_OPERATOR =
  "a key of it compares by an operator that is not its column's own equality (the equality of the type's default B-tree operator class): an `=` found first on the search_path can be any function";
/** The fields of a stored tree that name code it runs: a function, or an operator (whose function runs). */
const FUNCTION_FIELDS = new Set([':funcid', ':opfuncid', ':hashfuncid', ':negfuncid', ':aggfnoid', ':winfnoid']);

/** What a stored tree (`pg_node_tree` as text) holds, read as PostgreSQL's own reader reads it (nodes/read.c). */
export interface PostgresTree {
  nodes: ReadonlyMap<string, number>;
  functions: ReadonlySet<number>;
  operators: ReadonlySet<number>;
  /** Each OPEXPR's operator, in the order the tree holds them: a key's equalities, one each, in the order parsed. */
  opexprs: readonly number[];
  /** The domains it coerces to (CoerceToDomain), whose constraints run when it does. */
  domains: ReadonlySet<number>;
  /** The types of its constants: what a literal in its place is read as. */
  constants: ReadonlySet<number>;
}

/** Internal sentinel thrown when a stored tree or PL/pgSQL snippet falls outside the proven subset. */
export class Unproven extends Error {}

/**
 * The tokens of a stored tree, as pg_strtok cuts them: `(`, `)`, `{` and `}`
 * alone, anything else up to whitespace or one of those, a backslash taking
 * the character after it. A name inside the tree (an alias, a column) is
 * written with every such character escaped, so it can neither open a node
 * nor end one.
 */
function treeTokens(text: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === ' ' || char === '\n' || char === '\t') i += 1;
    else if ('(){}'.includes(char)) {
      tokens.push(char);
      i += 1;
    } else {
      let end = i;
      while (end < text.length && !' \n\t(){}'.includes(text[end])) end += text[end] === '\\' && end + 1 < text.length ? 2 : 1;
      tokens.push(text.slice(i, end));
      i = end;
    }
  }
  return tokens;
}

/** A stored tree, read structurally: every node, and the functions and operators it names. Undefined when it is not one this reader knows. */
export function readPostgresTree(text: string): PostgresTree | undefined {
  const tokens = treeTokens(text);
  let at = 0;
  const nodes = new Map<string, number>();
  const functions = new Set<number>();
  const operators = new Set<number>();
  const opexprs: number[] = [];
  const domains = new Set<number>();
  const constants = new Set<number>();
  const oid = (token: string | undefined): number => {
    if (!token || !/^[0-9]+$/.test(token)) throw new Unproven();
    return Number(token);
  };
  const value = (): void => {
    const token = tokens[at++];
    if (token === undefined || token === ')' || token === '}') throw new Unproven();
    if (token === '{') node();
    else if (token === '(') {
      while (tokens[at] !== ')') {
        if (at >= tokens.length) throw new Unproven();
        value();
      }
      at += 1;
    }
  };
  const node = (): void => {
    const name = tokens[at++];
    if (!name || !/^[A-Z_]+$/.test(name)) throw new Unproven();
    nodes.set(name, (nodes.get(name) ?? 0) + 1);
    for (;;) {
      const label = tokens[at++];
      if (label === '}') return;
      if (!label?.startsWith(':')) throw new Unproven();
      if (label === ':constvalue' && tokens[at] !== '<>') {
        // A datum: its length, then its bytes in brackets (readDatum).
        oid(tokens[at++]);
        if (tokens[at++] !== '[') throw new Unproven();
        while (tokens[at] !== ']') {
          if (at >= tokens.length || !/^-?[0-9]+$/.test(tokens[at])) throw new Unproven();
          at += 1;
        }
        at += 1;
      } else if (FUNCTION_FIELDS.has(label)) {
        const id = oid(tokens[at++]);
        if (id) functions.add(id);
      } else if (label === ':opno') {
        const id = oid(tokens[at++]);
        operators.add(id);
        if (name === 'OPEXPR') opexprs.push(id);
      } else if (label === ':opnos' && tokens[at] === '(') {
        // A row comparison's operators, an oid list: `(o 96 97)`.
        at += 1;
        if (tokens[at++] !== 'o') throw new Unproven();
        while (tokens[at] !== ')') operators.add(oid(tokens[at++]));
        at += 1;
      } else if (label === ':resulttype' && name === 'COERCETODOMAIN') domains.add(oid(tokens[at++]));
      else if (label === ':consttype' && name === 'CONST') constants.add(oid(tokens[at++]));
      else value();
    }
  };
  try {
    if (!text) return { nodes, functions, operators, opexprs, domains, constants };
    value();
    if (at !== tokens.length) return undefined;
    return { nodes, functions, operators, opexprs, domains, constants };
  } catch (error) {
    if (error instanceof Unproven) return undefined;
    throw error;
  }
}
