import {
  defineCommand,
  defineCommands,
  defineSource,
  field,
  publicReference,
  publicReferencePattern,
  refuse,
  shape,
  text,
} from '@mistriwork/mistri/commands';
import type { Rows } from './mistri-schema.d.ts';

const source = defineSource<Rows>('booking');
const reserve = defineCommand({
  source,
  target: 'reservation',
  public: true,
  write: ['slot'],
  input: {
    workshop: field.reference('slot', { by: 'id', labelColumn: 'session', query: 'status = open and starts_at > now' }),
    email: field.email(),
  },
  output: shape({ reference: text({ pattern: publicReferencePattern('CL') }) }),
  async handle({ db, now }, input) {
    const slot = await db.slot.get(input.workshop);
    if (
      !(Date.parse(slot.starts_at.replace(' ', 'T') + 'Z') > now().getTime()) ||
      !(await db.slot.claim(slot, { where: { status: 'open' }, set: { status: 'held' } }))
    )
      refuse('Choose an available workshop.', { field: 'workshop' });
    const reference = publicReference('CL');
    await db.reservation.insert({
      slot_id: slot.id,
      reference,
      email: input.email,
      cents: slot.cents,
      status: 'pending',
      payment: null,
      admitted_at: null,
    });
    return { reference };
  },
});

function transition(next: 'paid' | 'refunded' | 'cancelled') {
  return defineCommand({
    source,
    target: 'reservation',
    targets: 'none',
    write: ['slot'],
    input: { reference: field.text({ max: 64 }), payment: field.text({ max: 64 }), cents: field.number({ min: 1, step: 1 }) },
    async handle({ db }, input) {
      const row = await db.reservation.find({ reference: input.reference });
      if (!row || row.cents !== input.cents || (row.payment !== null && row.payment !== input.payment))
        refuse('Payment details do not match this reservation.');
      if (row.status === next) return;
      const expected = next === 'refunded' ? 'paid' : 'pending';
      if (!(await db.reservation.claim(row, { where: { status: expected }, set: { status: next, payment: input.payment } })))
        refuse('This reservation cannot take that payment event.');
      // A refund after check-in does not put a used place back on sale.
      if (next !== 'paid' && row.admitted_at === null) {
        const slot = await db.slot.get(row.slot_id);
        if (!(await db.slot.claim(slot, { where: { status: 'held' }, set: { status: 'open' } }))) refuse('The workshop is not held.');
      }
    },
  });
}
const admit = defineCommand({
  source,
  target: 'reservation',
  when: 'status = paid and admitted_at is empty',
  async handle({ db, record, now }) {
    const used = await db.reservation.claim(record, {
      where: { status: 'paid', admitted_at: null },
      set: { admitted_at: now().toISOString() },
    });
    if (!used) refuse('A paid, unused pass is required.');
  },
});
export default defineCommands({
  reserve,
  admit,
  settle: transition('paid'),
  refund: transition('refunded'),
  cancel: transition('cancelled'),
});
