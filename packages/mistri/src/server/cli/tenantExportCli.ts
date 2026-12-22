/**
 * CLI leaf module for verifiable tenant archive export and offline verification:
 *
 * - `mistri tenant export <tenant> --app <dir> --policy <file> --config <file> [--out <file>] [--sign-key-env <VAR>] [--json]`
 * - `mistri tenant verify-archive <file> [--sign-key-env <VAR>] [--previous-sign-key-env <VAR>] [--json]`
 *
 * Signing secrets are read strictly from environment variables (never CLI arguments)
 * so secrets never leak into shell history or process lists.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { verifyTenantArchive, type TenantArchive } from '../tenant/tenantArchive.js';
import {
  collectTenantArchive,
  streamTenantArchiveToDir,
  TenantArchiveCollectionError,
  type TenantArchiveSource,
} from '../tenant/tenantArchiveCollector.js';
import type { ResourceOwnership } from '../tenant/tenantOwnership.js';

const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function readSecretFromEnv(
  varName: string,
  flagName: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string } {
  if (!ENV_VAR_NAME.test(varName)) {
    return { ok: false, reason: `${flagName} must name a valid environment variable (letters, digits, underscores).` };
  }
  const value = process.env[varName];
  if (typeof value !== 'string' || value.length === 0) {
    return { ok: false, reason: `Environment variable ${varName} (named by ${flagName}) is not set or empty.` };
  }
  return { ok: true, value };
}

function isArchiveObject(value: unknown): value is TenantArchive {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (!candidate.manifest || typeof candidate.manifest !== 'object' || Array.isArray(candidate.manifest)) return false;
  if (!candidate.files || typeof candidate.files !== 'object' || Array.isArray(candidate.files)) return false;
  const manifest = candidate.manifest as Record<string, unknown>;
  if (!Array.isArray(manifest.tables)) return false;
  return true;
}

/** Execute `mistri tenant export <tenant> ...` against SQLite or PostgreSQL. */
export async function runTenantExportCli(input: {
  readonly app: string;
  readonly tenantId: string;
  readonly ownership: Readonly<Record<string, ResourceOwnership>>;
  readonly resources?: Readonly<Record<string, string>>;
  readonly source: TenantArchiveSource;
  readonly out?: string;
  readonly format?: 'json' | 'dir';
  readonly includeComments?: boolean;
  readonly includeAttachments?: boolean;
  readonly attachmentsDir?: string;
  readonly tables?: readonly string[];
  readonly signKeyEnv?: string;
  readonly keyId?: string;
  readonly json?: boolean;
  readonly write: (line: string) => void;
  readonly fail: (why: string) => number;
}): Promise<number> {
  const format = input.format ?? 'json';
  if (format === 'dir' && input.out === undefined) {
    const reason = '--format dir requires --out <directory>.';
    if (input.json) {
      input.write(JSON.stringify({ ok: false, tenant: input.tenantId, reason }));
      return 1;
    }
    return input.fail(reason);
  }
  let signingKey: string | undefined;
  if (input.signKeyEnv !== undefined) {
    const read = readSecretFromEnv(input.signKeyEnv, '--sign-key-env');
    if (!read.ok) {
      if (input.json) {
        input.write(JSON.stringify({ ok: false, tenant: input.tenantId, reason: read.reason }));
        return 1;
      }
      return input.fail(read.reason);
    }
    signingKey = read.value;
  }

  if (format === 'dir' && input.out !== undefined) {
    const outPath = resolve(input.out);
    try {
      const streamed = await streamTenantArchiveToDir({
        app: input.app,
        tenantId: input.tenantId,
        ownership: input.ownership,
        ...(input.resources ? { resources: input.resources } : {}),
        source: input.source,
        outDir: outPath,
        ...(input.tables !== undefined ? { tables: input.tables } : {}),
        ...(input.includeComments ? { includeComments: true } : {}),
        ...(input.includeAttachments ? { includeAttachments: true } : {}),
        ...(input.attachmentsDir ? { attachmentsDir: input.attachmentsDir } : {}),
        ...(signingKey ? { signingKey } : {}),
        ...(input.keyId ? { keyId: input.keyId } : {}),
      });
      const manifest = streamed.manifest;
      if (input.json) {
        input.write(
          JSON.stringify({
            ok: true,
            format,
            app: manifest.app,
            tenant: manifest.tenant,
            out: outPath,
            exportedAt: manifest.exportedAt,
            tableCount: manifest.tableCount,
            totalRows: manifest.totalRows,
            commentsExported: streamed.commentsExported,
            attachmentsExported: streamed.attachmentsExported,
            rootSha256: manifest.rootSha256,
            signed: Boolean(manifest.signature),
            ...(manifest.signature?.keyId ? { keyId: manifest.signature.keyId } : {}),
            tables: manifest.tables,
          }),
        );
        return 0;
      }
      input.write(
        `Exported tenant ${manifest.tenant} (${manifest.tableCount} table${manifest.tableCount === 1 ? '' : 's'}, ${manifest.totalRows} row${manifest.totalRows === 1 ? '' : 's'}) to ${outPath} (JSONL directory)`,
      );
      input.write(`rootSha256: ${manifest.rootSha256}`);
      input.write(
        manifest.signature
          ? `signature: ${manifest.signature.algorithm}${manifest.signature.keyId ? ` (keyId: ${manifest.signature.keyId})` : ''}`
          : 'signature: unsigned',
      );
      for (const table of manifest.tables) {
        input.write(`  ${table.name}: ${table.rowCount} row${table.rowCount === 1 ? '' : 's'}  ${table.sha256}`);
      }
      return 0;
    } catch (error) {
      const reason =
        error instanceof TenantArchiveCollectionError || error instanceof Error ? error.message : 'Tenant archive streaming export failed.';
      if (input.json) {
        input.write(JSON.stringify({ ok: false, tenant: input.tenantId, out: outPath, reason }));
        return 1;
      }
      return input.fail(reason);
    }
  }

  let archive: TenantArchive;
  try {
    archive = await collectTenantArchive({
      app: input.app,
      tenantId: input.tenantId,
      ownership: input.ownership,
      ...(input.resources ? { resources: input.resources } : {}),
      source: input.source,
      ...(input.tables !== undefined ? { tables: input.tables } : {}),
      ...(signingKey ? { signingKey } : {}),
      ...(input.keyId ? { keyId: input.keyId } : {}),
    });
  } catch (error) {
    const reason =
      error instanceof TenantArchiveCollectionError || error instanceof Error ? error.message : 'Tenant archive collection failed.';
    if (input.json) {
      input.write(JSON.stringify({ ok: false, tenant: input.tenantId, reason }));
      return 1;
    }
    return input.fail(reason);
  }

  if (input.out !== undefined) {
    const outPath = resolve(input.out);
    try {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(archive, null, 2)}\n`, 'utf8');
    } catch (error) {
      const reason = `Could not write archive to ${outPath}: ${error instanceof Error ? error.message : String(error)}`;
      if (input.json) {
        input.write(JSON.stringify({ ok: false, tenant: input.tenantId, out: outPath, reason }));
        return 1;
      }
      return input.fail(reason);
    }

    if (input.json) {
      input.write(
        JSON.stringify({
          ok: true,
          format,
          app: archive.manifest.app,
          tenant: archive.manifest.tenant,
          out: outPath,
          exportedAt: archive.manifest.exportedAt,
          tableCount: archive.manifest.tableCount,
          totalRows: archive.manifest.totalRows,
          rootSha256: archive.manifest.rootSha256,
          signed: Boolean(archive.manifest.signature),
          ...(archive.manifest.signature?.keyId ? { keyId: archive.manifest.signature.keyId } : {}),
          tables: archive.manifest.tables,
        }),
      );
      return 0;
    }

    input.write(
      `Exported tenant ${archive.manifest.tenant} (${archive.manifest.tableCount} table${archive.manifest.tableCount === 1 ? '' : 's'}, ${archive.manifest.totalRows} row${archive.manifest.totalRows === 1 ? '' : 's'}) to ${outPath}${format === 'dir' ? ' (JSONL directory)' : ''}`,
    );
    input.write(`rootSha256: ${archive.manifest.rootSha256}`);
    input.write(
      archive.manifest.signature
        ? `signature: ${archive.manifest.signature.algorithm}${archive.manifest.signature.keyId ? ` (keyId: ${archive.manifest.signature.keyId})` : ''}`
        : 'signature: unsigned',
    );
    for (const table of archive.manifest.tables) {
      input.write(`  ${table.name}: ${table.rowCount} row${table.rowCount === 1 ? '' : 's'}  ${table.sha256}`);
    }
    return 0;
  }

  // Without --out, emit the verifiable archive JSON directly to stdout so it can be piped/redirected.
  input.write(JSON.stringify(archive));
  return 0;
}

/** Execute `mistri tenant verify-archive <file-or-dir> [--sign-key-env <VAR>] [--previous-sign-key-env <VAR>] [--json]`. */
export function runTenantVerifyArchiveCli(input: {
  readonly against?: string;
  readonly expectedApp?: string;
  readonly expectedTenant?: string;
  readonly file: string;
  readonly signKeyEnv?: string;
  readonly previousSignKeyEnv?: string;
  readonly json?: boolean;
  readonly write: (line: string) => void;
  readonly fail: (why: string) => number;
}): number {
  const filePath = resolve(input.file);
  const reportFailure = (reason: string): number => {
    if (input.json) {
      input.write(JSON.stringify({ ok: false, file: filePath, reason }));
      return 1;
    }
    return input.fail(reason);
  };

  const signingSecrets: string[] = [];
  if (input.signKeyEnv !== undefined) {
    const read = readSecretFromEnv(input.signKeyEnv, '--sign-key-env');
    if (!read.ok) return reportFailure(read.reason);
    signingSecrets.push(read.value);
  }
  if (input.previousSignKeyEnv !== undefined) {
    const read = readSecretFromEnv(input.previousSignKeyEnv, '--previous-sign-key-env');
    if (!read.ok) return reportFailure(read.reason);
    signingSecrets.push(read.value);
  }

  function readArchive(path: string): TenantArchive | string {
    if (!existsSync(path)) return 'Archive file not found.';
    let value: unknown;
    try {
      if (statSync(path).isDirectory()) {
        const manifestRaw = JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8')) as Record<string, unknown>;
        if (!manifestRaw || typeof manifestRaw !== 'object' || !Array.isArray(manifestRaw.tables)) {
          return 'Invalid directory archive manifest.';
        }
        const files: Record<string, string> = {};
        for (const table of manifestRaw.tables as Array<{ name?: unknown }>) {
          if (typeof table.name !== 'string' || !table.name) return 'Invalid table entry in manifest.';
          const safeName = table.name.replace(/[^A-Za-z0-9._-]/g, '_');
          const tablePath = join(path, 'tables', `${safeName}.jsonl`);
          if (!existsSync(tablePath)) return `Missing table JSONL file: tables/${safeName}.jsonl`;
          files[table.name] = readFileSync(tablePath, 'utf8');
        }
        const { format: _ignoredFormat, ...cleanManifest } = manifestRaw;
        value = { manifest: cleanManifest, files };
      } else {
        value = JSON.parse(readFileSync(path, 'utf8'));
      }
    } catch {
      return 'Could not read a valid archive JSON file.';
    }
    if (!isArchiveObject(value)) return 'Invalid archive structure.';
    try {
      const result = verifyTenantArchive(value, signingSecrets.length ? { signingSecrets, requireSignature: true } : {});
      if (!result.ok) return input.against !== undefined ? 'Archive verification failed.' : 'Archive verification failed: ' + result.reason;
      const { app, tenant, tables } = value.manifest;
      if (
        typeof app !== 'string' ||
        !app.trim() ||
        typeof tenant !== 'string' ||
        !tenant.trim() ||
        tables.some((t) => typeof t.name !== 'string' || !t.name.trim())
      )
        return 'Invalid archive identity.';
      if (
        (input.expectedApp !== undefined && input.expectedApp !== app) ||
        (input.expectedTenant !== undefined && input.expectedTenant !== tenant)
      )
        return 'Unexpected App or tenant.';
      return value;
    } catch {
      return 'Archive verification failed.';
    }
  }
  const parsed = readArchive(filePath);
  if (typeof parsed === 'string') return reportFailure(parsed);
  const { manifest } = parsed;
  if (input.against !== undefined) {
    const restored = readArchive(resolve(input.against));
    if (typeof restored === 'string') return reportFailure('Restored archive: ' + restored);
    if (manifest.app !== restored.manifest.app || manifest.tenant !== restored.manifest.tenant)
      return reportFailure('The archives identify different Apps or tenants.');
    const before = new Map(manifest.tables.map((table) => [table.name, table]));
    const after = new Map(restored.manifest.tables.map((table) => [table.name, table]));
    const differences = [];
    for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
      const old = before.get(name),
        current = after.get(name);
      if (old && current && old.sha256 === current.sha256 && old.rowCount === current.rowCount) continue;
      differences.push({
        table: name,
        change: !old ? 'added' : !current ? 'missing' : 'changed',
        before: old?.rowCount ?? null,
        after: current?.rowCount ?? null,
      });
    }
    const ok = !differences.length;
    const signatureVerified = signingSecrets.length > 0;
    if (input.json) input.write(JSON.stringify({ ok, signatureVerified, differences }));
    else {
      input.write(
        (signatureVerified ? 'Both signatures verified' : 'Checksums only') +
          ' · ' +
          (ok ? 'Table contents match' : 'Table contents differ'),
      );
      for (const row of differences)
        input.write(JSON.stringify(row.table) + ' ' + row.change + ' (' + (row.before ?? '-') + ' → ' + (row.after ?? '-') + ' rows)');
    }
    return ok ? 0 : 1;
  }
  const result = manifest;
  if (input.json) {
    input.write(
      JSON.stringify({
        ok: true,
        file: filePath,
        app: manifest.app,
        tenant: manifest.tenant,
        exportedAt: manifest.exportedAt,
        tableCount: result.tableCount,
        totalRows: result.totalRows,
        rootSha256: manifest.rootSha256,
        signed: Boolean(manifest.signature),
        signatureVerified: signingSecrets.length > 0,
        ...(manifest.signature?.keyId ? { keyId: manifest.signature.keyId } : {}),
      }),
    );
    return 0;
  }

  input.write(
    `Verified tenant archive: ${manifest.app} / ${manifest.tenant} (${result.tableCount} table${result.tableCount === 1 ? '' : 's'}, ${result.totalRows} row${result.totalRows === 1 ? '' : 's'})`,
  );
  input.write(`rootSha256: ${manifest.rootSha256}`);
  if (signingSecrets.length > 0) {
    input.write(
      `signature: verified (${manifest.signature!.algorithm}${manifest.signature?.keyId ? `, keyId: ${manifest.signature.keyId}` : ''})`,
    );
  } else if (manifest.signature) {
    input.write('signature: present (pass --sign-key-env <VAR> to verify HMAC signature)');
  } else {
    input.write('signature: unsigned');
  }
  return 0;
}
