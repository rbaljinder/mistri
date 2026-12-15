import { commandForm, defineApp, listView, machine } from '@mistriwork/mistri/app';
import type { App } from './mistri-schema.d.ts';

export default defineApp<App>({
  id: 'support',
  name: 'Studio help',
  connection: 'support',
  auth: {
    providers: ['email'],
    rows: 'policy',
    roles: {
      customer: { label: 'Customer', read: ['ticket'], commands: ['ask'] },
      editor: { label: 'Support editor', read: true, commands: ['answer'] },
      admin: { label: 'Manager', extends: 'editor' },
    },
  },
  resources: {
    ticket: {
      access: 'write',
      recordLabel: '{question}',
      machine: machine('status', { open: { on: { answer: 'answered' } }, answered: { final: true } }),
    },
  },
  views: {
    tickets: listView('Questions', 'ticket', { show: ['question', 'answer', 'status'], filters: ['status'] }),
    ask: commandForm('Ask the studio', 'ask', { roles: ['customer'], submitLabel: 'Send question' }),
  },
  home: 'tickets',
  nav: ['tickets', 'ask'],
});
