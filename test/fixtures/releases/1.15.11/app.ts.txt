import { defineApp, listView } from '@mistriwork/mistri/app';
import type { App } from './mistri-schema.d.ts';
export default defineApp<App>({
  id: 'publishing',
  name: 'Studio news',
  connection: 'publishing',
  auth: {
    providers: ['email'],
    roles: {
      reader: { label: 'Reader', read: ['article'] },
      editor: { label: 'Editor', read: true, commands: ['publish'] },
      admin: { label: 'Manager', extends: 'editor' },
    },
  },
  resources: { article: { access: 'write', display: { body: { format: 'richText' } } } },
  views: { articles: listView('Studio news', 'article', { show: ['published_at', 'body'], sort: 'published_at desc' }) },
  home: 'articles',
  nav: ['articles'],
});
