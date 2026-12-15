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
    });
    return { reference };
  },
});

export default defineCommands({ reserve });
