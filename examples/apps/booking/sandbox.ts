// Local sandbox provider. No card data or outbound network is involved.
import { createHmac, randomUUID } from 'node:crypto';

export function delivery(
  key: string,
  outcome: 'paid' | 'refunded' | 'cancelled',
  data: { reference: string; payment: string; cents: number },
  id = randomUUID(),
  at = Date.now(),
) {
  const body = JSON.stringify({ id, type: 'payment.' + outcome, at, data });
  const signature = createHmac('sha256', key).update(body).digest('hex');
  return { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-studio-signature': signature } };
}

// Run separately from the App. A callback can only be sent to a local test host.
if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const [, , port, outcome, reference, payment] = process.argv;
  const key = process.env.STUDIO_SIGNING_KEY;
  if (
    !key ||
    key.length < 24 ||
    !/^\d{1,5}$/.test(port) ||
    !reference ||
    !payment ||
    (outcome !== 'paid' && outcome !== 'refunded' && outcome !== 'cancelled')
  )
    throw new Error('Set STUDIO_SIGNING_KEY and pass PORT paid|refunded|cancelled REFERENCE PAYMENT_ID.');
  const result = await fetch('http://127.0.0.1:' + port + '/api/inbound/studio', {
    ...delivery(key, outcome, { reference, payment, cents: 4500 }),
    redirect: 'error',
  });
  if (result.status !== 204) throw new Error('Callback refused (HTTP ' + result.status + ').');
  console.log('Callback accepted.');
}
