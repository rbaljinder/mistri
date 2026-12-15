import { defineAppRowPolicy } from '@mistriwork/mistri/policy';

export default defineAppRowPolicy({
  appId: 'support',
  resolveRows(principal) {
    const staff = principal.roles.some((role) => role === 'admin' || role === 'editor');
    return {
      ticket: staff ? true : { groups: [[{ column: 'account_id', op: '=', value: principal.id }]] },
    };
  },
  resultReferences: { ask: () => [], answer: () => [] },
});
