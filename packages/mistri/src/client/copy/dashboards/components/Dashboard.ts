/** What Dashboard says, in the dashboards room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  thisSectionHasNoRecord: 'This section has no record query.',
  theFullListWithItsTabs: 'The full list, with its tabs and filters',
  figureInAll: '{figure} in all',
  noneIn: 'No {title}',
  nothingToLayOut: 'Nothing to lay out yet.',
  noToLayOut: 'No {table} to lay out.',
  moreCount: '+ {figure} more',
  any: 'Any {label}',
  filter: 'Filter by {label}',
  latestChanges: 'Latest changes',
  branding: 'Branding',
  integrations: 'Integrations',
  webhooks: 'Webhooks',
  domains: 'Custom domains',
  usage: 'Usage & billing',
  auditLog: 'Audit log',
  sso: 'Single sign-on',
  dataExport: 'Data export',
  knowledge: 'Knowledge base',
  dashboardContext: 'Dashboard context',
});
