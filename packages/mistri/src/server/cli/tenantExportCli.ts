/**
 * CLI leaf module for verifiable tenant archive export and offline verification:
 *
 * - `mistri tenant export <tenant> --app <dir> --policy <file> --config <file> [--out <file>] [--sign-key-env <VAR>] [--json]`
 * - `mistri tenant verify-archive <file> [--sign-key-env <VAR>] [--previous-sign-key-env <VAR>] [--json]`
 *
 * Signing secrets are read strictly from environment variables (never CLI arguments)
 * so secrets never leak into shell history or process lists.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { verifyTenantArchive, type TenantArchive } from '../tenant/tenantArchive.js';
import { collectTenantArchive, TenantArchiveCollectionError, type TenantArchiveSource } from '../tenant/tenantArchiveCollector.js';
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
  readonly tables?: readonly string[];
  readonly signKeyEnv?: string;
  readonly keyId?: string;
  readonly json?: boolean;
  readonly write: (line: string) => void;
  readonly fail: (why: string) => number;
}): Promise<number> {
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
      `Exported tenant ${archive.manifest.tenant} (${archive.manifest.tableCount} table${archive.manifest.tableCount === 1 ? '' : 's'}, ${archive.manifest.totalRows} row${archive.manifest.totalRows === 1 ? '' : 's'}) to ${outPath}`,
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

/** Execute `mistri tenant verify-archive <file> [--sign-key-env <VAR>] [--previous-sign-key-env <VAR>] [--json]`. */
export function runTenantVerifyArchiveCli(input: {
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

  if (!existsSync(filePath)) {
    return reportFailure(`Archive file not found: ${filePath}`);
  }

  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (error) {
    return reportFailure(`Could not read archive file ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    return reportFailure(`Archive file ${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!isArchiveObject(parsed)) {
    return reportFailure(`Archive file ${filePath} is missing a valid "manifest" and "files" structure.`);
  }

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

  const result = verifyTenantArchive(parsed, signingSecrets.length > 0 ? { signingSecrets, requireSignature: true } : {});

  if (!result.ok) {
    return reportFailure(`Archive verification failed (${filePath}): ${result.reason}`);
  }

  const { manifest } = parsed;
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
