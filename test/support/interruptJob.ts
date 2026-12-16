/** Loaded only in the disposable CLI child. Exit on the first attempt to
 * acknowledge the job, leaving the committed command and the lease on disk.
 * The parent checks the committed rows before starting another process. */
import { DatabaseSync } from 'node:sqlite';
import { PgConnectionManager, type PgQuery } from '../../packages/engine/src/adapters/postgresPool.js';

function interrupt(sql: string) {
  if (/(?:__mistri_|mistri\.")job_attempt" SET outcome/.test(sql)) process.exit(86);
}

export function interruptJob() {
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    interrupt(sql);
    return Reflect.apply(prepare, this, [sql]);
  };

  const write = PgConnectionManager.prototype.withWriteClient;
  PgConnectionManager.prototype.withWriteClient = function <T>(run: (client: PgQuery) => Promise<T>, destroyAfter?: boolean): Promise<T> {
    return Reflect.apply(write, this, [
      (client: PgQuery) => {
        const wrapped = Object.create(client) as PgQuery;
        Object.defineProperty(wrapped, 'query', {
          value: (text: string, params?: unknown[]) => {
            interrupt(String(text));
            return client.query(text, params);
          },
        });
        return run(wrapped);
      },
      destroyAfter,
    ]) as Promise<T>;
  };
}
