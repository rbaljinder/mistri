/**
 * Where an App's conversations are kept: the reserved store in the database
 * beside its records, opened once per load of the App and attested as it is
 * opened. Serving never creates it; a deployment that declares an assistant
 * and holds no store is refused, naming the call that provisions it — at
 * startup (serve.ts), and on a request if it went missing since.
 */
import { existsSync } from 'node:fs';
import { AssistantStoreUnavailable, type AssistantStore } from '../../adapters/assistant/assistantStore.js';
import { openPostgresAssistant } from '../../adapters/assistant/postgresAssistant.js';
import { openSqliteAssistant } from '../../adapters/assistant/sqliteAssistant.js';
import {
  POSTGRES_KNOWLEDGE_DOCS_TABLE,
  createPostgresKnowledgeStore,
  createSqliteKnowledgeStore,
  provisionPostgresKnowledgeStore,
  type KnowledgeDocStore,
} from './knowledgeStore.js';
import { sharedPgConnections, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { RUNTIME_SCHEMA } from '@mistriwork/engine/shared/runtimeTables.js';
import type { AppDef } from '../../shared/appModel.js';
import { appEntrypoint } from '../app/appEntrypoint.js';
import type { AppHost } from '../app/apps.js';
import { MYSQL_REFUSAL } from '@mistriwork/engine/adapters/connect.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import { HttpError } from '@mistriwork/engine/server/http/reply.js';

const opened = new WeakMap<AppDef, Promise<AssistantStore>>();
const openedKnowledge = new WeakMap<AppDef, Promise<KnowledgeDocStore | undefined>>();

const GENERIC = new AssistantStoreUnavailable().message;
/** Why the store did not open, as the operator acts on it: a store of another layout version says which way to go
 * (`mistri migrate stores up`, or a newer mistri), and only a store that is not there is told to provision. */
function unavailable(app: AppDef, dialect: string, error?: unknown): AssistantStoreUnavailable {
  if (error instanceof AssistantStoreUnavailable && error.message !== GENERIC)
    return new AssistantStoreUnavailable(`${app.name} declares an assistant. ${error.message}`);
  const call = `provisionStores({ ${dialect === 'postgres' ? 'postgres: url' : 'sqlite: path'} }, { only: ['assistant'] })`;
  return new AssistantStoreUnavailable(
    `${app.name} declares an assistant, and its database holds no assistant store of this version. ` +
      `Provision it once with \`mistri migrate stores up --app <the App's directory>\` (with the server stopped), ` +
      `or ${call} from @mistriwork/mistri/maintenance, then start the server again.`,
  );
}

/** What a request that needed the store is told when it did not open: the operator-facing sentence of an
 * AssistantStoreUnavailable (written to be read), and for anything else a fixed one — a driver's own text can name
 * a host, a user or a path — with the whole of it on the server's log. */
export function storeUnavailableReply(error: unknown): HttpError {
  if (error instanceof AssistantStoreUnavailable) return new HttpError(503, error.message);
  console.error(`mistri: the assistant store did not open: ${error instanceof Error ? error.message : String(error)}`);
  return new HttpError(503, 'The assistant store is unavailable.');
}

/** The App's store, opened and attested once per load. */
export function assistantStoreFor(registry: Registry, host: AppHost): Promise<AssistantStore> {
  const { app } = host.app;
  let store = opened.get(app);
  if (!store) {
    store = (async () => {
      const connection = appEntrypoint(host, registry);
      const url = connection ? registry.openableUrlOf(connection) : undefined;
      if (!url)
        throw new AssistantStoreUnavailable(
          `${app.name} declares an assistant; it keeps its conversations on one connection, and none is configured.`,
        );
      if (/^(mysql|mariadb):\/\//i.test(url)) throw new AssistantStoreUnavailable(MYSQL_REFUSAL);
      const dialect = /^postgres(ql)?:\/\//i.test(url) ? 'postgres' : 'sqlite';
      try {
        return dialect === 'postgres' ? await openPostgresAssistant(url) : openSqliteAssistant(url.replace(/^sqlite:(\/\/)?/i, ''));
      } catch (error) {
        throw unavailable(app, dialect, error);
      }
    })();
    opened.set(app, store);
    // A failed open is tried again on the next request: the operator may provision in between.
    store.catch(() => opened.delete(app));
  }
  return store;
}

/** Optional uploaded knowledge document store beside a plain App's database (lazy-provisioned once per load). */
export async function knowledgeStoreFor(
  registry: Registry,
  host: AppHost,
  options: { readonly createIfMissing?: boolean } = {},
): Promise<KnowledgeDocStore | undefined> {
  const { app } = host.app;
  const existing = openedKnowledge.get(app);
  if (existing) return existing;
  const createIfMissing = options.createIfMissing !== false;
  const connection = appEntrypoint(host, registry);
  const url = connection ? registry.openableUrlOf(connection) : undefined;
  if (!url || /^(mysql|mariadb):\/\//i.test(url)) return undefined;

  if (!createIfMissing) {
    if (/^postgres(ql)?:\/\//i.test(url)) {
      const pgManager = sharedPgConnections(url);
      let present = false;
      try {
        const res = await pgManager.withWriteClient((client) =>
          client.query(`SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2 LIMIT 1`, [
            RUNTIME_SCHEMA,
            POSTGRES_KNOWLEDGE_DOCS_TABLE,
          ]),
        );
        present = res.rows.length > 0;
      } catch {
        present = false;
      } finally {
        await pgManager.close().catch(() => {});
      }
      if (!present) return undefined;
    } else {
      const sqlitePath = url.replace(/^sqlite:(\/\/)?/i, '');
      if (sqlitePath === ':memory:' || !existsSync(`${sqlitePath}.knowledge.db`)) return undefined;
    }
  }

  let store = openedKnowledge.get(app);
  if (!store) {
    store = (async (): Promise<KnowledgeDocStore | undefined> => {
      if (/^postgres(ql)?:\/\//i.test(url)) {
        if (createIfMissing) await provisionPostgresKnowledgeStore(url);
        const pgManager = sharedPgConnections(url);
        const pgQuery: PgQuery = {
          query: ((sqlOrConfig: unknown, params?: unknown[]) =>
            pgManager.withWriteClient((client) =>
              typeof sqlOrConfig === 'string' ? client.query(sqlOrConfig, params) : client.query(sqlOrConfig as never),
            )) as unknown as PgQuery['query'],
        };
        return createPostgresKnowledgeStore(pgQuery, { autoProvision: false });
      }
      const sqlitePath = url.replace(/^sqlite:(\/\/)?/i, '');
      if (sqlitePath === ':memory:') return createSqliteKnowledgeStore({ path: ':memory:' });
      return createSqliteKnowledgeStore({ path: `${sqlitePath}.knowledge.db` });
    })();
    openedKnowledge.set(app, store);
    store.catch(() => openedKnowledge.delete(app));
  }
  return store;
}

/** A tenant App's store: beside its tenant source, where the host's enrollment says that is (tenantAssistant.ts).
 * The host keeps the one it opened; a registry plays no part, as no request names a connection there. */
export async function assistantStoreAt(app: AppDef, where: { readonly path: string } | { readonly url: string }): Promise<AssistantStore> {
  const dialect = 'url' in where ? 'postgres' : 'sqlite';
  try {
    return 'url' in where ? await openPostgresAssistant(where.url) : openSqliteAssistant(where.path);
  } catch (error) {
    throw unavailable(app, dialect, error);
  }
}
