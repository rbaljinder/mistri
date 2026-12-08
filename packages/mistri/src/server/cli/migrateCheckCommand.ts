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

interface SchemaParityDiff {
  readonly ok: boolean;
  readonly missingTablesInAgainst: readonly string[];
  readonly missingTablesInPrimary: readonly string[];
  readonly columnMismatches: readonly {
    readonly table: string;
    readonly missingInAgainst: readonly string[];
    readonly missingInPrimary: readonly string[];
  }[];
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

/** Compare two introspected `DatabaseSchema`s for structural table and column parity. */
export function compareSchemaParity(primary: DatabaseSchema, against: DatabaseSchema): SchemaParityDiff {
  const mapTables = (schema: DatabaseSchema) => {
    const out = new Map<string, Set<string>>();
    for (const table of schema.tables) {
      const name = table.name.toLowerCase();
      if (INTERNAL_TABLE_RE.test(name)) continue;
      out.set(name, new Set(table.columns.map((c) => c.name.toLowerCase())));
    }
    return out;
  };

  const a = mapTables(primary);
  const b = mapTables(against);

  const missingTablesInAgainst: string[] = [];
  const missingTablesInPrimary: string[] = [];
  const columnMismatches: { table: string; missingInAgainst: string[]; missingInPrimary: string[] }[] = [];

  for (const [table, aCols] of a) {
    const bCols = b.get(table);
    if (!bCols) {
      missingTablesInAgainst.push(table);
      continue;
    }
    const missingInAgainst = [...aCols].filter((c) => !bCols.has(c)).sort();
    const missingInPrimary = [...bCols].filter((c) => !aCols.has(c)).sort();
    if (missingInAgainst.length || missingInPrimary.length) {
      columnMismatches.push({ table, missingInAgainst, missingInPrimary });
    }
  }
  for (const table of b.keys()) {
    if (!a.has(table)) missingTablesInPrimary.push(table);
  }

  return {
    ok: missingTablesInAgainst.length === 0 && missingTablesInPrimary.length === 0 && columnMismatches.length === 0,
    missingTablesInAgainst: missingTablesInAgainst.sort(),
    missingTablesInPrimary: missingTablesInPrimary.sort(),
    columnMismatches: columnMismatches.sort((x, y) => x.table.localeCompare(y.table)),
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
        'Exit codes: 0 parity holds, 1 drift/mismatch or error.',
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
        return 1;
      }
      if (arg === '--config') configPath = val;
      else if (arg === '--against') againstPath = val;
      else if (arg === '--dir') dirA = val;
      else dirB = val;
      continue;
    }
    console.error(`mistri migrate check: unknown option "${arg}".\n${USAGE}`);
    return 1;
  }

  if (!againstPath && !(dirA && dirB)) {
    console.error(`mistri migrate check: pass --against <config> (or --dir and --against-dir).\n${USAGE}`);
    return 1;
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
      }
    }
  }
  return ok ? 0 : 1;
}
