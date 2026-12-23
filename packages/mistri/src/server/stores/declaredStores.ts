/**
 * The stores an App's own declaration asks for, so that provisioning follows
 * the App instead of a list someone keeps beside it: a resource that notifies
 * wants the inbox, one with a history page wants the record history, one
 * whose reads are audited wants the read audit, a
 * `branding` or `assistant` declaration wants theirs, a `choose` wants the preferences its picks are kept in, and a tenant App's
 * lists want the store of their members' saved views. `provisionStores` reads
 * it twice: to derive what to make when it is given the App and no `only`, and
 * to refuse an `only` that names a store the App never declared (a store made
 * for nothing is a store nobody attests, migrates or remembers to drop).
 */
import type { PageDef } from '@mistriwork/engine/shared/page.js';
import type { AppDef } from '../../shared/app.js';
import { queuesOffline } from '../../shared/pwaOffline.js';
import { appSavesViews, appUsesRecordComments, isTenantApp } from '../../shared/appModel.js';
import { capturedJobModule, type JobModule } from '../jobs/jobModule.js';

/** The stores whose need an App's declaration decides. A store not listed (the command journal, the tenant stores) is bound by other means. */
export const DECLARABLE_STORES: readonly string[] = [
  'record-history',
  'read-audit',
  'inbox',
  'integrations',
  'branding',
  'assistant',
  'decisions',
  'tenant-sandboxes',
  'live-change',
  'record-comments',
  'preferences',
  'saved-views',
  'insert-receipts',
];

/**
 * Which of DECLARABLE_STORES the App declares, in that order. `jobs` is the
 * module the App runs, whose `integrations` and `decisions` declarations are
 * the other reason for those two. The record history reads the pages: a
 * history section is a page's.
 */
export async function declaredStores(app: AppDef, pages: readonly PageDef[] = [], jobs?: JobModule): Promise<string[]> {
  const resources = Object.entries(app.resources ?? {});
  const notifying = resources.filter(([, resource]) => resource.notify?.length);
  const module = jobs === undefined ? undefined : capturedJobModule(jobs);
  const { historyRules } = await import('../recordHistory.js');
  const declared = new Set<string>();
  if (historyRules(app, pages).size) declared.add('record-history');
  if (resources.some(([, resource]) => resource.audit?.reads)) declared.add('read-audit');
  if (notifying.length) declared.add('inbox');
  /* A rule that emails an address the record holds queues its mail in the integrations store, in the write's transaction. */
  if (notifying.some(([, resource]) => resource.notify!.some((rule) => rule.send?.channel === 'email')) || module?.integrations)
    declared.add('integrations');
  if (app.branding) declared.add('branding');
  if (app.assistant) declared.add('assistant');
  if (module?.decisions?.size) declared.add('decisions');
  if (resources.some(([, resource]) => resource.clone !== undefined)) declared.add('tenant-sandboxes');
  /* Live sync's change store: a page showing any resource is told of its writes. */
  if (resources.length) declared.add('live-change');
  /* Record comments store: provisioned explicitly when the App enables comments. */
  if (appUsesRecordComments(app)) declared.add('record-comments');
  /* A person's App-wide picks follow them across devices where the store is; without it they stay in the browser. */
  if (app.choose) declared.add('preferences');
  /* A tenant App's members keep their saved views in its database, never on the server's disk. */
  if (isTenantApp(app) && appSavesViews(app)) declared.add('saved-views');
  /* A new record a disconnected browser sends again is saved once where its receipt is kept. */
  if (queuesOffline(app) && resources.length) declared.add('insert-receipts');
  return DECLARABLE_STORES.filter((id) => declared.has(id));
}
