/** Preview contact email against an existing integrations store. No server,
 * transport, App module or credentials need to be loaded from an App. */
import { parseArgs } from 'node:util';
import { openIntegrationStore } from '../../adapters/integrations/integrationStore.js';
import { storeTargetOf } from '../commands/appCommandEvents.js';
import { previewEmailBatch, MAX_PREVIEW_EMAILS } from '../integrations/integrationChannels.js';

const usage = `mistri mail preview <app-id> --store <path|url> [--tenant <id>] [--limit <1-256>] [--json]
Preview 32 due contact emails by default (up to 256) without sending or leasing them.
Supply a SQLite path, a PostgreSQL URL or set MISTRI_MAIL_STORE instead of --store.
Omitting --tenant selects only notices outside tenant scopes.`;

export async function runMailCommand(argv: string[]) {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        store: { type: 'string' },
        tenant: { type: 'string' },
        limit: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch {
    console.error(usage);
    return 2;
  }
  const { values, positionals } = args;
  if (values.help) {
    console.log(usage);
    return 0;
  }
  const [action, appId] = positionals;
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  const url = values.store ?? process.env.MISTRI_MAIL_STORE;
  if (
    action !== 'preview' ||
    (values.limit !== undefined && (!/^[1-9][0-9]*$/.test(values.limit) || Number(values.limit) > MAX_PREVIEW_EMAILS)) ||
    positionals.length !== 2 ||
    !appId.trim() ||
    !url?.trim() ||
    (values.tenant !== undefined && !values.tenant.trim())
  ) {
    console.error(usage);
    return 2;
  }
  try {
    const store = await openIntegrationStore(storeTargetOf(url)!);
    try {
      const report = await previewEmailBatch(store, appId, values.tenant ?? '', Date.now(), limit);
      if (values.json) console.log(JSON.stringify(report, null, 2));
      else {
        console.log(
          `Preview only · ${report.items.length} due · ${report.recipients} recipients · ${report.eligible} eligible · ${report.suppressed} suppressed`,
        );
        const reason = {
          eligible: 'eligible if delivered now',
          opted_out: 'recipient unsubscribed',
          no_consent: 'no recorded consent',
          unproven: 'unverified address from a public submission',
          address_limit: `address limit of ${report.limits.perAddress} in 24 hours`,
          tenant_limit: `App limit of ${report.limits.perApp} per hour in this scope`,
        };
        for (const item of report.items)
          console.log(
            `#${item.position} · attempt ${item.attempt} · ${reason[item.decision]}${item.repeatOf ? ` · same recipient as #${item.repeatOf}` : ''}`,
          );
        console.log(
          new Date(report.at).toISOString() +
            ' · ' +
            Object.entries(report.totals)
              .map(([decision, count]) => decision + ' ' + count)
              .join(' · '),
        );
        if (report.hasMore) console.log('More notices are due in this scope.');
      }
    } finally {
      await store.close();
    }
    return 0;
  } catch {
    console.error('Cannot preview email. Check access to the existing integrations store and its migrations.');
    return 1;
  }
}
