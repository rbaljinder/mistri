import { createHmac, timingSafeEqual } from 'node:crypto';
import { defineIntegration, int, shape, text } from '@mistriwork/mistri/integration';
import { defineJobs } from '@mistriwork/mistri/jobs';

const payload = shape({ reference: text({ max: 64 }), payment: text({ max: 64 }), cents: int({ min: 1 }) });
const studio = defineIntegration({
  name: 'studio',
  label: 'Studio sandbox',
  secrets: ['signingKey'],
  client: () => ({}),
  webhooks: {
    signing: 'signingKey',
    verify({ headers, body }, { secrets }) {
      const signature = headers['x-studio-signature'];
      if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) return null;
      const expected = createHmac('sha256', secrets.signingKey).update(body).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return null;
      // The signed body includes both the unique event id and the timestamp.
      return JSON.parse(body.toString('utf8'));
    },
    events: {
      paid: { type: 'payment.paid', payload },
      refunded: { type: 'payment.refunded', payload },
      cancelled: { type: 'payment.cancelled', payload },
    },
  },
});
export default defineJobs(
  {},
  {
    principals: { payments: { roles: ['processor'] } },
    integrations: {
      use: [studio],
      editors: ['admin'],
      webhooks: { studio: { runAs: 'payments', events: { paid: 'settle', refunded: 'refund', cancelled: 'cancel' } } },
    },
  },
);
