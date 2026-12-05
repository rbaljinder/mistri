/** Standalone backstop guard so non-tenant startup never pulls tenant runtime modules. */
import type { Registry } from '@mistriwork/engine/server/connections.js';

export function assertNoBackstop(
  registry: Pick<Registry, 'configs'>,
  who: 'a non-tenant App' | 'the Workbench',
  names?: readonly string[],
): void {
  const found = registry
    .configs()
    .find((config) => config.backstop === 'rls' && (names === undefined || names.includes(config.name) || names.includes(config.id)));
  if (!found) return;
  throw new Error(
    `connection "${found.name}" is under the row-security backstop ("backstop": "rls"); only a tenant App reads through it — ${who} would see none of its tenant rows. Point it at the owner's URL instead, or remove "backstop".`,
  );
}
