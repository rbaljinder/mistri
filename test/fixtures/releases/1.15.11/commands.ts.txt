import { defineCommands, defineCommand, defineSource, field } from '@mistriwork/mistri/commands';
import type { Rows } from './mistri-schema.d.ts';

const source = defineSource<Rows>('publishing');
export default defineCommands({
  publish: defineCommand({
    source,
    target: 'article',
    targets: 'none',
    input: { body: field.richText({ max: 10000 }) },
    async handle({ db, now }, { body }) {
      await db.article.insert({ body, published_at: now().toISOString() });
    },
  }),
});
