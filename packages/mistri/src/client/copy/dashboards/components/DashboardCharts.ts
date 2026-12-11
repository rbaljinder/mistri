/** What DashboardCharts says, in the dashboards room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  nothingToCountYet: 'Nothing to count yet.',
  nothingToDrawYet: 'Nothing to draw yet.',
  ofTarget: '{reached} of {goal} target',
  noToCount: 'No {table} to count.',
  openTableWhereBy: 'Open {table} where {by} = {key}',
  noToDraw: 'No {table} to draw.',
  byDay: 'by day',
  byWeek: 'by week',
  byMonth: 'by month',
  byQuarter: 'by quarter',
  nothingToCrossYet: 'Nothing to cross yet.',
  noToCross: 'No {table} to cross.',
  closedSteps: 'Other outcomes',
  nothingInThisTimeWindow: 'Nothing in this time window.',
  showAllTime: 'Show all time',
});
