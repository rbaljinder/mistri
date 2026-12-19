/** Relay's local, shared demo team. Accounts can run only the three named commands. */
import { defineApp, listView } from '@mistriwork/mistri/app';
export default defineApp({
  id: 'relay',
  name: 'Relay',
  connection: 'relay',
  ui: { headless: true },
  auth: {
    providers: ['email'],
    signUp: 'open',
    defaultRole: 'editor',
    roles: {
      admin: { extends: 'editor' },
      viewer: { read: true, write: false },
      editor: { read: true, write: false, commands: ['revise', 'comment', 'visit'] },
    },
  },
  resources: { task: { access: 'write' }, note: { access: 'write' }, presence: { access: 'write' } },
  views: { tasks: listView('Tasks', 'task', { show: ['title', 'owner', 'stage', 'priority', 'points', 'due'] }) },
  home: 'tasks',
  nav: ['tasks'],
});
