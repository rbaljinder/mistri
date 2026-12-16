/** Exercise the CI service runner with a disposable Docker command recorder. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test(
  'public service pulls recover from rejected runner credentials and keep other errors fatal',
  { skip: process.platform === 'win32' },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-ci-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'calls');
    writeFileSync(
      join(dir, 'docker'),
      `#!/bin/sh
echo "$*" >> "$LOG"
case "$*" in
  *"config --images") printf 'mysql:8.0\\nclickhouse/clickhouse-server:24-alpine\\n' ;;
  "pull mysql:8.0") echo "$ERROR" >&2; exit 1 ;;
  --config*) exit "$FALLBACK" ;;
esac
`,
      { mode: 0o755 },
    );
    const run = (error: string, fallback = 0) => {
      writeFileSync(file, '');
      const result = spawnSync('bash', ['scripts/ci-services.sh', 'multi-db', 'up'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: dir + ':' + process.env.PATH,
          LOG: file,
          GITHUB_RUN_ID: '1',
          GITHUB_RUN_ATTEMPT: '2',
          ERROR: error,
          FALLBACK: String(fallback),
        },
      });
      return { code: result.status, calls: readFileSync(file, 'utf8') };
    };
    const retry = run('unauthorized: incorrect username or password');
    assert.equal(retry.code, 0);
    assert.match(retry.calls, /--config .*anonymous pull mysql:8.0/);
    assert.match(retry.calls, /pull clickhouse\/clickhouse-server:24-alpine/);
    assert.match(retry.calls, /up --pull never --wait/);
    const missing = run('manifest unknown');
    assert.notEqual(missing.code, 0);
    assert.doesNotMatch(missing.calls, /--config| up /);
    const failed = run('too many failed login attempts', 1);
    assert.notEqual(failed.code, 0);
    assert.doesNotMatch(failed.calls, / up /);
  },
);
