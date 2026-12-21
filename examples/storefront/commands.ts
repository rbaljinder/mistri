import {
  defineCommand,
  defineCommands,
  field,
  literal,
  publicReference,
  publicReferencePattern,
  shape,
  text,
} from '@mistriwork/mistri/commands';

export const reservePiece = defineCommand({
  source: 'main',
  target: 'reservation',
  public: true,
  input: {
    sku: field.text({ label: 'Piece SKU', max: 24, case: 'upper', help: 'Pre-filled automatically from the product page.' }),
    name: field.text({ label: 'Full name', max: 120 }),
    email: field.email({ label: 'Email address' }),
    size: field.choice(['XS', 'S', 'M', 'L', 'XL', 'One Size'], { label: 'Size', optional: true }),
    notes: field.textarea({ label: 'Notes or fitting request', max: 1000, optional: true }),
  },
  output: shape({
    reference: text({ pattern: publicReferencePattern('RES') }),
    message: literal('Reservation received.'),
  }),
  async handle({ db, now }, input) {
    const reference = publicReference('RES');
    await db.reservation.insert({
      reference,
      sku: input.sku,
      name: input.name,
      email: input.email,
      size: input.size ?? null,
      notes: input.notes ?? null,
      created_at: now().toISOString().slice(0, 19).replace('T', ' '),
    });
    return { reference, message: 'Reservation received.' };
  },
});

export default defineCommands({ reservePiece });
