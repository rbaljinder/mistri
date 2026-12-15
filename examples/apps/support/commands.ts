import { defineCommands, defineCommand, defineSource, field, refuse } from '@mistriwork/mistri/commands';
import type { Rows } from './mistri-schema.d.ts';

const source = defineSource<Rows>('support');
export default defineCommands({
  ask: defineCommand({
    source,
    target: 'ticket',
    targets: 'none',
    input: { question: field.textarea({ max: 2000 }) },
    async handle({ actor, db }, { question }) {
      await db.ticket.insert({ account_id: actor.id, question, status: 'open', answer: null });
    },
  }),
  answer: defineCommand({
    source,
    target: 'ticket',
    input: { answer: field.textarea({ max: 2000 }) },
    async handle({ record, db }, { answer }) {
      if (!(await db.ticket.claim(record, { where: { status: 'open' }, set: { answer, status: 'answered' } })))
        refuse('This question has already been answered.');
    },
  }),
});
