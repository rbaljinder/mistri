/**
 * `mistri migrate check --against <config>`: SQLite <-> PostgreSQL structural parity
 * and migration version-twin drift checker.
 */
import { existsSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { Options } from '@mistriwork/engine/server/cli/args.js';

const USAGE = `mistri migrate check [--config <path>] --against <config> [--dir <migrations>] [--against-dir <migrations>] [--json]`;

const VERSION_FILE = /^V(\d+(?:\.\d+)*)__(.+)\.sql$/i;

interface MigrationTwinDiff {
  readonly ok: boolean;
  readonly onlyInPrimary: readonly string[];
  readonly onlyInAgainst: readonly string[];
  readonly matchedVersions: readonly string[];
}

interface SchemaColumnDrift {
  readonly table: string;
  readonly column: string;
  readonly primary: string;
  readonly against: string;
}

interface SchemaListDrift {
  readonly table: string;
  readonly onlyInPrimary: readonly string[];
  readonly onlyInAgainst: readonly string[];
}

interface SchemaParityDiff {
  readonly ok: boolean;
  readonly missingTablesInAgainst: readonly string[];
  readonly missingTablesInPrimary: readonly string[];
  readonly columnMismatches: readonly {
    readonly table: string;
    readonly missingInAgainst: readonly string[];
    readonly missingInPrimary: readonly string[];
  }[];
  readonly typeMismatches: readonly SchemaColumnDrift[];
  readonly nullabilityMismatches: readonly SchemaColumnDrift[];
  readonly primaryKeyMismatches: readonly SchemaListDrift[];
  readonly foreignKeyMismatches: readonly SchemaListDrift[];
  readonly indexMismatches: readonly SchemaListDrift[];
}

interface MigrateCheckReport {
  readonly ok: boolean;
  readonly migrationTwins?: MigrationTwinDiff;
  readonly schemaParity?: SchemaParityDiff;
}

function listMigrationVersions(dir: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!existsSync(dir)) return map;
  for (const name of readdirSync(dir).sort()) {
    const match = VERSION_FILE.exec(name);
    if (match) map.set(match[1]!, name);
  }
  return map;
}

/** Compare versioned SQL migration directories (`V<N>__*.sql`) to verify version-twin parity. */
export function compareMigrationDirectories(primaryDir: string, againstDir: string): MigrationTwinDiff {
  const a = listMigrationVersions(primaryDir);
  const b = listMigrationVersions(againstDir);
  const onlyInPrimary: string[] = [];
  const onlyInAgainst: string[] = [];
  const matchedVersions: string[] = [];

  for (const [ver, file] of a) {
    if (b.has(ver)) matchedVersions.push(ver);
    else onlyInPrimary.push(file);
  }
  for (const [ver, file] of b) {
    if (!a.has(ver)) onlyInAgainst.push(file);
  }
  return {
    ok: onlyInPrimary.length === 0 && onlyInAgainst.length === 0,
    onlyInPrimary,
    onlyInAgainst,
    matchedVersions,
  };
}

const INTERNAL_TABLE_RE = /^(?:sqlite_|_mistri_|mistri_migrations|schema_migrations)/i;

/**
 * Normalize SQLite, PostgreSQL, MySQL/MariaDB, SQL Server (MSSQL), DuckDB, and ClickHouse
 * column type strings into cross-dialect structural families so equivalent twins
 * (`INTEGER` ↔ `bigint`/`serial`/`UInt64`/`hugeint`, `TEXT` ↔ `varchar`/`nvarchar`/`enum`/`FixedString`,
 * `BOOLEAN` ↔ `tinyint(1)`/`bit`, `UUID` ↔ `uniqueidentifier`, `TIMESTAMP` ↔ `datetime2`/`DateTime64`)
 * compare cleanly while genuine mismatches (`INTEGER` vs `TEXT`) are caught.
 */
function normalizeTypeFamily(raw: string): string {
  let t = raw.trim().toLowerCase();
  if (!t) return 'unknown';

  // Unwrap ClickHouse wrapper types such as Nullable(Int64) or LowCardinality(Nullable(String)).
  for (let i = 0; i < 4; i++) {
    const wrapped = /^(?:nullable|lowcardinality)\((.+)\)$/.exec(t);
    if (!wrapped) break;
    t = wrapped[1]!.trim();
  }

  // MySQL boolean idioms before stripping parameter widths: tinyint(1) / bit(1)
  if (/^(?:tinyint|bit)\(\s*1\s*\)(?:\s+unsigned)?$/.test(t)) return 'boolean';

  // Strip unsigned / zerofill / timezone qualifiers and trailing precision/length parentheses
  t = t
    .replace(/\s+(?:unsigned|signed|zerofill)\b/g, '')
    .replace(/\(.*\)$/, '')
    .trim();
  if (!t) return 'unknown';

  if (/^(?:bool|boolean|bit)$/.test(t)) return 'boolean';
  if (/^(?:u?tinyint|u?smallint|mediumint|u?int|u?integer|u?bigint|u?hugeint|int\d+|uint\d+|serial\d*|bigserial|smallserial|year)$/.test(t))
    return 'integer';
  if (/(?:int|serial|int2|int4|int8)/.test(t)) return 'integer';
  if (/(?:numeric|decimal\d*|smallmoney|money)/.test(t)) return 'numeric';
  if (/(?:real|float\d*|double|flt)/.test(t)) return 'real';
  if (/(?:blob|bytea|varbinary|binary|image)/.test(t)) return 'blob';
  if (/(?:json|jsonb)/.test(t)) return 'json';
  if (/(?:timestamptz|timestamp|datetime\d*|datetimeoffset|smalldatetime)/.test(t)) return 'timestamp';
  if (/^date(?:32)?$/.test(t)) return 'date';
  if (/^(?:uuid|uniqueidentifier)$/.test(t)) return 'uuid';
  if (/(?:char|text|clob|citext|string|varchar|nvarchar|nchar|ntext|enum\d*|set|sysname|fixedstring)/.test(t)) return 'text';
  return t;
}

/** Cross-dialect compatible structural type pairs (SQLite, PG, MySQL, MSSQL, DuckDB, ClickHouse). */
function typesCompatible(primaryRaw: string, againstRaw: string): boolean {
  const a = normalizeTypeFamily(primaryRaw);
  const b = normalizeTypeFamily(againstRaw);
  if (a === b) return true;
  const pair = [a, b].sort().join(':');
  // Cross-dialect standard mappings (SQLite / ClickHouse / MySQL / MSSQL / Postgres)
  if (pair === 'boolean:integer') return true;
  if (pair === 'date:text' || pair === 'json:text' || pair === 'text:timestamp' || pair === 'text:uuid') return true;
  if (pair === 'numeric:real') return true;
  return false;
}

function normalizeTableRef(raw: string): string {
  const parts = raw.trim().toLowerCase().split('.');
  return parts[parts.length - 1] ?? raw.trim().toLowerCase();
}

/** Compare two introspected `DatabaseSchema`s for deep structural parity (tables, columns, types, nullability, PKs, FKs, indexes). */
export function compareSchemaParity(primary: DatabaseSchema, against: DatabaseSchema): SchemaParityDiff {
  type TableEntry = DatabaseSchema['tables'][number];
  const mapTables = (schema: DatabaseSchema) => {
    const out = new Map<string, TableEntry>();
    for (const table of schema.tables) {
      const name = table.name.toLowerCase();
      if (INTERNAL_TABLE_RE.test(name)) continue;
      out.set(name, table);
    }
    return out;
  };
  const mapFks = (schema: DatabaseSchema) => {
    const out = new Map<string, Set<string>>();
    for (const fk of schema.foreignKeys ?? []) {
      const fromTable = normalizeTableRef(fk.from.table);
      if (INTERNAL_TABLE_RE.test(fromTable)) continue;
      const toTable = normalizeTableRef(fk.to.table);
      const sig = `(${fk.from.columns.map((c) => c.toLowerCase()).join(',')})->${toTable}(${fk.to.columns.map((c) => c.toLowerCase()).join(',')})`;
      const set = out.get(fromTable) ?? new Set<string>();
      set.add(sig);
      out.set(fromTable, set);
    }
    return out;
  };

  const a = mapTables(primary);
  const b = mapTables(against);
  const fksA = mapFks(primary);
  const fksB = mapFks(against);

  const missingTablesInAgainst: string[] = [];
  const missingTablesInPrimary: string[] = [];
  const columnMismatches: { table: string; missingInAgainst: string[]; missingInPrimary: string[] }[] = [];
  const typeMismatches: SchemaColumnDrift[] = [];
  const nullabilityMismatches: SchemaColumnDrift[] = [];
  const primaryKeyMismatches: SchemaListDrift[] = [];
  const foreignKeyMismatches: SchemaListDrift[] = [];
  const indexMismatches: SchemaListDrift[] = [];

  for (const [table, aTable] of a) {
    const bTable = b.get(table);
    if (!bTable) {
      missingTablesInAgainst.push(table);
      continue;
    }
    const aCols = new Map(aTable.columns.map((c) => [c.name.toLowerCase(), c]));
    const bCols = new Map(bTable.columns.map((c) => [c.name.toLowerCase(), c]));

    const missingInAgainst = [...aCols.keys()].filter((c) => !bCols.has(c)).sort();
    const missingInPrimary = [...bCols.keys()].filter((c) => !aCols.has(c)).sort();
    if (missingInAgainst.length || missingInPrimary.length) {
      columnMismatches.push({ table, missingInAgainst, missingInPrimary });
    }

    // Column type & nullability parity for shared columns
    for (const [colName, aCol] of aCols) {
      const bCol = bCols.get(colName);
      if (!bCol) continue;
      if (!typesCompatible(aCol.type, bCol.type)) {
        typeMismatches.push({ table, column: colName, primary: aCol.type, against: bCol.type });
      }
      if (Boolean(aCol.nullable) !== Boolean(bCol.nullable)) {
        nullabilityMismatches.push({
          table,
          column: colName,
          primary: aCol.nullable ? 'nullable' : 'not null',
          against: bCol.nullable ? 'nullable' : 'not null',
        });
      }
    }

    // Primary key parity
    const aPk = new Set(aTable.columns.filter((c) => c.primaryKey).map((c) => c.name.toLowerCase()));
    const bPk = new Set(bTable.columns.filter((c) => c.primaryKey).map((c) => c.name.toLowerCase()));
    const pkOnlyA = [...aPk].filter((c) => !bPk.has(c)).sort();
    const pkOnlyB = [...bPk].filter((c) => !aPk.has(c)).sort();
    if (pkOnlyA.length || pkOnlyB.length) {
      primaryKeyMismatches.push({ table, onlyInPrimary: pkOnlyA, onlyInAgainst: pkOnlyB });
    }

    // Foreign key parity
    const aFkSet = fksA.get(table) ?? new Set<string>();
    const bFkSet = fksB.get(table) ?? new Set<string>();
    const fkOnlyA = [...aFkSet].filter((s) => !bFkSet.has(s)).sort();
    const fkOnlyB = [...bFkSet].filter((s) => !aFkSet.has(s)).sort();
    if (fkOnlyA.length || fkOnlyB.length) {
      foreignKeyMismatches.push({ table, onlyInPrimary: fkOnlyA, onlyInAgainst: fkOnlyB });
    }

    // Indexed / unique leading columns parity (only when both catalogs report index metadata)
    if (aTable.indexed !== undefined && bTable.indexed !== undefined) {
      const aIdx = new Set(aTable.indexed.map((c) => c.toLowerCase()));
      const bIdx = new Set(bTable.indexed.map((c) => c.toLowerCase()));
      const idxOnlyA = [...aIdx].filter((c) => !bIdx.has(c)).sort();
      const idxOnlyB = [...bIdx].filter((c) => !aIdx.has(c)).sort();
      if (idxOnlyA.length || idxOnlyB.length) {
        indexMismatches.push({ table, onlyInPrimary: idxOnlyA, onlyInAgainst: idxOnlyB });
      }
    }
  }
  for (const table of b.keys()) {
    if (!a.has(table)) missingTablesInPrimary.push(table);
  }

  const ok =
    missingTablesInAgainst.length === 0 &&
    missingTablesInPrimary.length === 0 &&
    columnMismatches.length === 0 &&
    typeMismatches.length === 0 &&
    nullabilityMismatches.length === 0 &&
    primaryKeyMismatches.length === 0 &&
    foreignKeyMismatches.length === 0 &&
    indexMismatches.length === 0;

  return {
    ok,
    missingTablesInAgainst: missingTablesInAgainst.sort(),
    missingTablesInPrimary: missingTablesInPrimary.sort(),
    columnMismatches: columnMismatches.sort((x, y) => x.table.localeCompare(y.table)),
    typeMismatches: typeMismatches.sort((x, y) => x.table.localeCompare(y.table) || x.column.localeCompare(y.column)),
    nullabilityMismatches: nullabilityMismatches.sort((x, y) => x.table.localeCompare(y.table) || x.column.localeCompare(y.column)),
    primaryKeyMismatches: primaryKeyMismatches.sort((x, y) => x.table.localeCompare(y.table)),
    foreignKeyMismatches: foreignKeyMismatches.sort((x, y) => x.table.localeCompare(y.table)),
    indexMismatches: indexMismatches.sort((x, y) => x.table.localeCompare(y.table)),
  };
}

export async function runMigrateCheckCommand(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    write(
      `${USAGE}\n\nCompare SQLite and PostgreSQL structural parity and migration version twins.\n` +
        '  --config <path>       primary mistri.json config (default: mistri.json)\n' +
        '  --against <path>      target mistri.json config to compare against\n' +
        '  --dir <path>          primary SQL migrations directory\n' +
        '  --against-dir <path>  target SQL migrations directory\n' +
        '  --json                emit machine-readable JSON report\n' +
        'Exit codes: 0 parity holds, 1 drift/mismatch or error, 2 invalid arguments.',
    );
    return 0;
  }

  let configPath: string | undefined;
  let againstPath: string | undefined;
  let dirA: string | undefined;
  let dirB: string | undefined;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--config' || arg === '--against' || arg === '--dir' || arg === '--against-dir') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        console.error(`mistri migrate check: ${arg} requires a path.\n${USAGE}`);
        return 2;
      }
      if (arg === '--config') configPath = val;
      else if (arg === '--against') againstPath = val;
      else if (arg === '--dir') dirA = val;
      else dirB = val;
      continue;
    }
    console.error(`mistri migrate check: unknown option "${arg}".\n${USAGE}`);
    return 2;
  }

  if (!againstPath && !(dirA && dirB)) {
    console.error(`mistri migrate check: pass --against <config> (or --dir and --against-dir).\n${USAGE}`);
    return 2;
  }

  let migrationTwins: MigrationTwinDiff | undefined;
  let schemaParity: SchemaParityDiff | undefined;

  if (againstPath) {
    const primaryCfg = resolve(configPath ?? 'mistri.json');
    const targetCfg = resolve(againstPath);
    if (!existsSync(primaryCfg)) {
      console.error(`mistri migrate check: primary config not found: ${primaryCfg}`);
      return 1;
    }
    if (!existsSync(targetCfg)) {
      console.error(`mistri migrate check: --against config not found: ${targetCfg}`);
      return 1;
    }

    const [{ Registry }, { readStartupConfig }, { CONFIG_SECTIONS }] = await Promise.all([
      import('@mistriwork/engine/server/connections.js'),
      import('@mistriwork/engine/server/cli/config.js'),
      import('../serviceConnections.js'),
    ]);

    const regA = new Registry();
    const regB = new Registry();
    const log = console.log;
    console.log = () => {};
    try {
      await readStartupConfig({ config: primaryCfg } as Options, regA, CONFIG_SECTIONS);
      await readStartupConfig({ config: targetCfg } as Options, regB, CONFIG_SECTIONS);
      const listA = regA.list();
      const listB = regB.list();
      if (!listA.length || !listB.length) {
        console.error('mistri migrate check: both configs must define at least one database connection.');
        return 1;
      }

      const cfgA = regA.configs()[0] as { migrations?: { dir?: string } } | undefined;
      const cfgB = regB.configs()[0] as { migrations?: { dir?: string } } | undefined;
      const migA = dirA ?? (cfgA?.migrations?.dir ? resolve(dirname(primaryCfg), cfgA.migrations.dir) : undefined);
      const migB = dirB ?? (cfgB?.migrations?.dir ? resolve(dirname(targetCfg), cfgB.migrations.dir) : undefined);
      if (migA && migB) {
        migrationTwins = compareMigrationDirectories(migA, migB);
      }

      const [openA, openB] = await Promise.all([regA.open(listA[0]!.id), regB.open(listB[0]!.id)]);
      schemaParity = compareSchemaParity(openA.schema, openB.schema);
    } finally {
      console.log = log;
      await Promise.all([regA.closeAll().catch(() => {}), regB.closeAll().catch(() => {})]);
    }
  } else if (dirA && dirB) {
    migrationTwins = compareMigrationDirectories(resolve(dirA), resolve(dirB));
  }

  const ok = (migrationTwins?.ok ?? true) && (schemaParity?.ok ?? true);
  const report: MigrateCheckReport = {
    ok,
    ...(migrationTwins ? { migrationTwins } : {}),
    ...(schemaParity ? { schemaParity } : {}),
  };

  if (json) {
    write(JSON.stringify(report, null, 2));
  } else {
    if (migrationTwins) {
      write(
        migrationTwins.ok
          ? `migrations: parity ok (${migrationTwins.matchedVersions.length} version twins matched)`
          : `migrations: drift detected (only in primary: ${migrationTwins.onlyInPrimary.join(', ') || 'none'}; only in against: ${migrationTwins.onlyInAgainst.join(', ') || 'none'})`,
      );
    }
    if (schemaParity) {
      if (schemaParity.ok) {
        write('schema: structural parity ok');
      } else {
        if (schemaParity.missingTablesInAgainst.length)
          write(`schema: missing in --against: ${schemaParity.missingTablesInAgainst.join(', ')}`);
        if (schemaParity.missingTablesInPrimary.length)
          write(`schema: missing in primary: ${schemaParity.missingTablesInPrimary.join(', ')}`);
        for (const m of schemaParity.columnMismatches) {
          write(
            `schema: table "${m.table}" column drift (only in primary: ${m.missingInAgainst.join(', ') || 'none'}; only in against: ${m.missingInPrimary.join(', ') || 'none'})`,
          );
        }
        for (const t of schemaParity.typeMismatches) {
          write(`schema: ${t.table}.${t.column} type drift (primary: ${t.primary}, against: ${t.against})`);
        }
        for (const n of schemaParity.nullabilityMismatches) {
          write(`schema: ${n.table}.${n.column} nullability drift (primary: ${n.primary}, against: ${n.against})`);
        }
        for (const pk of schemaParity.primaryKeyMismatches) {
          write(
            `schema: table "${pk.table}" primary key drift (only in primary: ${pk.onlyInPrimary.join(', ') || 'none'}; only in against: ${pk.onlyInAgainst.join(', ') || 'none'})`,
          );
        }
        for (const fk of schemaParity.foreignKeyMismatches) {
          write(
            `schema: table "${fk.table}" foreign key drift (only in primary: ${fk.onlyInPrimary.join(', ') || 'none'}; only in against: ${fk.onlyInAgainst.join(', ') || 'none'})`,
          );
        }
        for (const ix of schemaParity.indexMismatches) {
          write(
            `schema: table "${ix.table}" index drift (only in primary: ${ix.onlyInPrimary.join(', ') || 'none'}; only in against: ${ix.onlyInAgainst.join(', ') || 'none'})`,
          );
        }
      }
    }
  }
  return ok ? 0 : 1;
}
