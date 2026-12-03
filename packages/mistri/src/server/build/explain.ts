/**
 * `mistri explain <check-code>`: one screen on one code — where it comes
 * from, what it means and the fix — read from the check-codes page the
 * package ships, so the command and the documentation cannot disagree.
 * An unknown code lists the nearest ones.
 */
import { distance } from '@mistriwork/engine/shared/suggest.js';
import { codeRows, type CodeRow } from './checkCodes.js';

const EXPLAIN_USAGE = 'mistri explain <check-code|runtime-code>   e.g. mistri explain unknown-column';

/** Core HTTP/command runtime refusal codes so `mistri explain <runtime_code>` answers without guessing. */
const RUNTIME_REFUSAL_CODES: Readonly<Record<string, Omit<CodeRow, 'code'>>> = {
  invalid_result: {
    where: 'runtime refusal (HTTP 500)',
    means:
      "A command handler produced a result that violates the command's declared contract — for example returning a shape that does not match `output`, returning a value when no `output` is declared, or setting a foreign-key reference to a table outside the command's `read`/`write` footprint.",
    fix: "Inspect the server's dev cause or logs, align the handler's return value with `output: shape(...)`, and add any referenced parent table to the command's `read` footprint.",
    topic: 'commands',
  },
  tenant_context_unavailable: {
    where: 'runtime refusal (HTTP 403 / 409)',
    means:
      'The request requires an active tenant context lease, and none is selected, the lease expired, or the membership/tenant is no longer active.',
    fix: 'Open or resume a tenant context lease (`/api/tenant/context/open`) for an active membership before issuing tenant-scoped reads or commands.',
    topic: 'tenancy',
  },
  server_busy: {
    where: 'runtime refusal (HTTP 503)',
    means: 'The server rejected the request because its admission queue, writer lane, or connection pool saturated under load.',
    fix: 'Retry with exponential backoff after `Retry-After`; for sustained load, tune `--workers`, connection pool limits, or replicas (`mistri check --deploy`).',
    topic: 'build-and-deploy',
  },
  temporarily_unavailable: {
    where: 'runtime refusal (HTTP 503)',
    means:
      'An underlying dependency required to authorize or serve the request (such as the sign-in store, tenant store, database, or upstream service) did not answer in time.',
    fix: 'Check database and `auth.store` reachability and retry once the backing service recovers.',
    topic: 'build-and-deploy',
  },
  ineligible_state: {
    where: 'runtime refusal (HTTP 409 / 422)',
    means:
      "The target record is not in a state that admits this command — its state machine has no edge for the verb from the record's current state, a new row was inserted outside the machine's start/entry states, or the command's `when` guard evaluated false.",
    fix: "Check the record's current state against the resource's `machine` transitions and the command's `when` condition (or call `prepare`/availability before invoking).",
    topic: 'commands',
  },
  no_such_form: {
    where: 'runtime refusal (HTTP 404)',
    means:
      'The requested public form view key does not exist on this App, is not declared as a public form, or is not served at this address.',
    fix: 'Verify the form view key in `app.ts` (`formView(...)`) and check available routes with `mistri check --routes`.',
    topic: 'forms',
  },
  forbidden: {
    where: 'runtime refusal (HTTP 403)',
    means:
      'The signed-in actor (or scoped API token) does not hold a grant for this resource, column, row policy, or command, or the command is not offered to the caller.',
    fix: "Verify the actor's role grants in `auth.roles`, row policy predicates, and (for commands) that the command is offered on a view, action, form, or `api.commands`.",
    topic: 'access',
  },
  unauthorized: {
    where: 'runtime refusal (HTTP 401)',
    means: 'The request carried no valid session cookie or bearer API token, or the credential expired or was revoked.',
    fix: 'Sign in again or issue a fresh scoped API token (`mistri api-token issue`).',
    topic: 'sign-in',
  },
  not_found: {
    where: 'runtime refusal (HTTP 404)',
    means: 'The requested record, file, or endpoint does not exist or is outside the caller’s visible row scope.',
    fix: 'Verify the record key and that the caller’s role/row policy can read that record.',
    topic: 'access',
  },
  stale_record: {
    where: 'runtime refusal (HTTP 409)',
    means: 'The record changed between `prepare` (or load) and `execute`, so the optimistic version check rejected the write.',
    fix: 'Re-read or re-prepare the record and retry the update or command with the current version.',
    topic: 'commands',
  },
  invalid_input: {
    where: 'runtime refusal (HTTP 400 / 422)',
    means: 'One or more command inputs failed field schema validation or were rejected by the handler via `refuse(...)`.',
    fix: 'Inspect the `field` and `message` in the refusal payload and supply values matching the command’s `input` declaration.',
    topic: 'commands',
  },
  rate_limited: {
    where: 'runtime refusal (HTTP 429)',
    means: 'The client, token, or endpoint exceeded its configured request or submission rate limit.',
    fix: 'Wait for the duration in `Retry-After` before retrying; in automated tests on a test host, call `host.resetLimits()` between cases.',
    topic: 'build-and-deploy',
  },
  command_version_mismatch: {
    where: 'runtime refusal (HTTP 409)',
    means: 'The caller sent a `commandVersion` that does not match the command contract version currently served by the App.',
    fix: 'Send the current version advertised by the App payload/OpenAPI spec, or bump and update clients together.',
    topic: 'commands',
  },
  not_a_service_role: {
    where: 'runtime refusal (HTTP 403)',
    means: 'A job, service token, or service actor tried to act under a role that is not declared with `service: true`.',
    fix: 'Mark the role `service: true` in `auth.roles` or switch the principal to a declared service role.',
    topic: 'jobs',
  },
  conflict: {
    where: 'runtime refusal (HTTP 409)',
    means: 'The write conflicted with a database uniqueness, exclusion, or idempotency constraint.',
    fix: 'Check for duplicate keys or conflicting active records, or reuse the same idempotency key only for identical retries.',
    topic: 'commands',
  },
  payload_too_large: {
    where: 'runtime refusal (HTTP 413)',
    means: 'The request body or uploaded file exceeded the configured byte limit.',
    fix: 'Reduce the payload size or raise the file resource/field `maxBytes` within the allowed ceiling.',
    topic: 'files',
  },
};

export function nearestCodes(wanted: string, codes: readonly string[], limit = 5): string[] {
  return [...codes]
    .map((code) => ({ code, score: code.includes(wanted) || wanted.includes(code) ? 0 : distance(wanted, code) }))
    .sort((a, b) => a.score - b.score || a.code.localeCompare(b.code))
    .slice(0, limit)
    .map((entry) => entry.code);
}

export function explainCode(given: string): { text: string; found: boolean } {
  const wanted = given
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  const all = codeRows();
  /* tsc's own codes are the typecheck step's: its row says what to do with them. */
  const rows: CodeRow[] = /^ts\d+$/.test(wanted) ? all.filter((row) => row.code === 'typecheck') : all.filter((row) => row.code === wanted);
  if (!rows.length) {
    const runtimeKey = wanted.replace(/-/g, '_');
    const runtime = Object.hasOwn(RUNTIME_REFUSAL_CODES, runtimeKey) ? RUNTIME_REFUSAL_CODES[runtimeKey] : undefined;
    if (runtime) {
      const lines = [
        `${runtimeKey} (runtime refusal code)`,
        '',
        runtime.where,
        runtime.means,
        `fix: ${runtime.fix}`,
        '',
        `mistri docs ${runtime.topic}   https://mistriwork.dev/docs/${runtime.topic}/`,
      ];
      return { found: true, text: `${lines.join('\n')}\n` };
    }
    const known = [...new Set([...all.map((row) => row.code), ...Object.keys(RUNTIME_REFUSAL_CODES)])];
    return {
      found: false,
      text:
        `mistri explain: "${given}" is not a check code or runtime refusal code.${known.length ? ` Nearest: ${nearestCodes(wanted, known).join(', ')}.` : ''}\n` +
        'mistri docs check-codes lists every check code.\n',
    };
  }
  const lines = [`${given}${/^ts\d+$/.test(wanted) ? ' (a TypeScript error, the typecheck step)' : ''}`];
  for (const row of rows) {
    lines.push('', `${row.where}${rows.length > 1 ? `: ${row.means}` : ''}`, ...(rows.length > 1 ? [] : [row.means]), `fix: ${row.fix}`);
  }
  lines.push(
    '',
    `mistri docs ${rows[0].topic}   https://mistriwork.dev/docs/${rows[0].topic === 'design' ? 'design-lint' : rows[0].topic}/#${wanted}`,
  );
  return { found: true, text: `${lines.join('\n')}\n` };
}

/** `mistri explain …`, as the command line runs it. Returns the exit code. */
export function runExplain(
  argv: string[],
  write: (text: string) => void = (text) => process.stdout.write(text),
  warn: (text: string) => void = (text) => process.stderr.write(text),
): number {
  if (argv.includes('--help') || argv.includes('-h')) {
    write(
      `${EXPLAIN_USAGE}\n\nWhat a check code or runtime refusal code means and how to fix it. Check codes are the ones mistri check --json and --brief print; runtime refusal codes are returned by HTTP/command refusals (e.g. invalid_result, ineligible_state).\n`,
    );
    return 0;
  }
  if (argv.length !== 1 || argv[0].startsWith('-')) {
    warn(`mistri explain: name one check code or runtime refusal code. ${EXPLAIN_USAGE}\n`);
    return 1;
  }
  const { text, found } = explainCode(argv[0]);
  (found ? write : warn)(text);
  return found ? 0 : 1;
}
