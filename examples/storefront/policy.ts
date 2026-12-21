import { defineAppRowPolicy } from '@mistriwork/mistri/policy';

export default defineAppRowPolicy({
  appId: 'atelier-store',
  resolveRows(principal) {
    const staff = principal.roles.includes('staff');
    return {
      product: true,
      product_photo: true,
      reservation: staff,
    };
  },
  resultReferences: {},
  publicForms: {
    reserve: {
      rows: { reservation: true },
      resultReferences: () => [],
    },
  },
});
