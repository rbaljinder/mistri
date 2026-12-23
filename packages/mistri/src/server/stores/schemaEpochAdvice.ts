/**
 * What an App on PostgreSQL is told when its database lacks the schema epoch store (postgresSchemaEpoch.ts). The
 * store is optional and nothing is wrong without it: every command then reads a digest of the whole catalog as it
 * begins, which is as exact and costs milliseconds each time. Nothing said so, and a deployment found out only by
 * reading the PostgreSQL notes. `mistri check` says it as information, and a server says it once, after it listens.
 */
import { withPostgresClient } from '@mistriwork/engine/adapters/postgresMaintenance.js';
import { SCHEMA_EPOCH_PRESENCE } from '@mistriwork/engine/adapters/postgresSchemaEpoch.js';
import { resolveConnection } from '@mistriwork/engine/server/auth/credentials.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import type { LoadedApp } from '../app/apps.js';
import { appConnection } from '../build/checkQueries.js';
import { isTenantApp } from '../../shared/appModel.js';

/** What makes the store: `mistri migrate stores up` does not, since it takes a role an App's own seldom is. */
export const SCHEMA_EPOCH_FIX =
  "Run provisionStores({ postgres: <url> }, { only: ['schema-epoch'] }) from @mistriwork/mistri/maintenance once, " +
  'as a role that may create event triggers';

/**
 * The advice for an App whose writes would read the store, or undefined: where it is there, where the App's database
 * is not PostgreSQL or takes no writes, where the App has no command, and where the database could not be asked.
 */
export async function schemaEpochAdvice(
  registry: Registry,
  loaded: Pick<LoadedApp, 'app' | 'commands'>,
  commands: boolean,
): Promise<string | undefined> {
  // A tenant App's every write is a command's transaction; another App's are where it has commands.
  if (!commands && !loaded.commands && !isTenantApp(loaded.app)) return undefined;
  const id = appConnection(registry, loaded.app)?.id;
  const connection = registry.configs().find((each) => each.id === id);
  if (!connection?.writable || !/^postgres(?:ql)?:/i.test(connection.url)) return undefined;
  try {
    const { url } = await resolveConnection(connection.name, connection.url, { secrets: true });
    const present = await withPostgresClient(url, async (client) => (await client.query(SCHEMA_EPOCH_PRESENCE)).rows[0]?.present);
    if (present !== false) return undefined;
  } catch {
    /* A courtesy: neither a check nor a start depends on it. */
    return undefined;
  }
  return (
    `"${connection.name}" has no schema epoch store, so every command reads the whole PostgreSQL catalog as it begins ` +
    'to know the schema has not changed, which costs milliseconds each time and more the larger the schema.'
  );
}
