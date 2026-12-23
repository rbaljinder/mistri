/** What DashboardMetric says, in the dashboards room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  target: 'Target {goal}',
  thisSectionHasNoBreakdown: 'This section has no breakdown query.',
  inTheCompareWindow: '{b} in the compare window ({compare})',
  sameAsBefore: 'Same as before',
  nothingEarlier: 'Nothing earlier to compare',
  ofTarget: '{reached} of {goal} target',
  ofWhole: '{figure} of {whole} ({reached})',
  ofWholeSaid: '{figure} of {whole}, {percent} percent',
  theTimeWindowAbove: 'The time window above does not change this figure.',
  fixedWindow: 'Right now',
  allTime: 'All time',
});
