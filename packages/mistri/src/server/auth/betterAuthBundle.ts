/**
 * Build-time pre-bundled Better Auth loader (`cli/bundle/betterAuthCore.mjs`).
 *
 * When `better-auth` is installed at the exact version baked into `betterAuthCore.mjs`
 * and no external `@better-auth/sso` / `@better-auth/scim` plugin is active (which must
 * share Node's module copy of `@better-auth/core/context`), loading the single minified
 * bundle skips ~400 ESM file stats and package.json reads during authenticated cold start.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface BundledBetterAuth {
  readonly VERSION: string;
  readonly modules: Record<string, Record<string, unknown>>;
  readonly transactions: unknown;
  readonly jose: unknown;
  readonly APIError: new (status: string, body: { code: string; message: string }) => Error;
}

let cachedBundle: Promise<BundledBetterAuth | undefined> | undefined;

export function installedBetterAuthVersion(): string | undefined {
  try {
    let dir = dirname(fileURLToPath(import.meta.resolve('better-auth')));
    for (let i = 0; i < 4; i++) {
      const pkgPath = join(dir, 'package.json');
      if (existsSync(pkgPath)) {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string; version?: string };
        if (pkg.name === 'better-auth' && typeof pkg.version === 'string') return pkg.version;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* Not installed: caller falls through to standard loader which reports the install command. */
  }
  return undefined;
}

export function loadBundledBetterAuth(): Promise<BundledBetterAuth | undefined> {
  return (cachedBundle ??= (async () => {
    try {
      const installedVersion = installedBetterAuthVersion();
      if (!installedVersion) return undefined;
      const bundleUrl = new URL('../cli/bundle/betterAuthCore.mjs', import.meta.url);
      if (!existsSync(fileURLToPath(bundleUrl))) return undefined;
      const candidate = (await import(bundleUrl.href)) as BundledBetterAuth | undefined;
      return candidate && candidate.VERSION === installedVersion ? candidate : undefined;
    } catch {
      return undefined;
    }
  })());
}
