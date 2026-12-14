import { tours } from '../guides/tours';
import { selections } from './catalog';

export const demos = [
  {
    id: 'shop',
    label: 'Storefront',
    icon: 'window',
    title: 'A storefront with a 48-hour hold.',
    summary:
      'Open a piece to release or place a hold. Foundry uses a server command to claim a listing, even when two buyers arrive together.',
    href: '/docs/commands/',
    link: 'Try the command',
    file: 'foundry/commands.ts · excerpt',
    code: tours['docs/commands']!.code.join('\n'),
  },
  {
    id: 'desk',
    label: 'Business app',
    icon: 'list-format',
    title: 'One app, both sides of the counter.',
    summary: 'Queue reminders or advance to the next expiry. Switch to Storefront to see which pieces are available again.',
    href: '/docs/command-forms/',
    link: 'Explore bulk actions',
    file: 'app.ts · illustrative snippets',
    code: `// On the command
targets: 'many',

// On its action
bulk: true,

// On the hold resource
notify: [{
  on: { changes: 'reminder' },
  when: 'reminder = queued',
  title: 'Your hold on {piece} is ending soon.',
  send: { channel: 'email', to: 'customer_email', consent: 'mail_ok' }
}]`,
  },
  {
    id: 'editor',
    label: 'Shared editor',
    icon: 'pencil',
    title: 'Two writers, one draft.',
    summary:
      'Watch a simulated edit in a travel journal. Mistri syncs text and selections across sessions, and each writer can undo their own changes.',
    href: '/docs/mistri-ui/#edit-a-shared-draft',
    link: 'Build a shared editor',
    file: 'journal.page.tsx · example',
    code: `import { CollaborativeRichText } from '@mistriwork/mistri/page';

export function Journal() {
  return (
    <CollaborativeRichText
      label="Travel journal"
      endpoint="/draft"
      placeholder="Where did you go?"
    />
  );
}`,
  },
  {
    id: 'assistant',
    label: 'AI assistant',
    icon: 'star',
    title: 'An assistant that knows your library.',
    summary: 'Pick a mood for a sample reply. With a model connected, Mistri limits the assistant to records the listener can access.',
    href: '/docs/assistant/',
    link: 'Add an assistant',
    file: 'app.ts · example',
    code: `// Inside defineApp, with a music library and model configured
assistant: assistant({
  instructions: 'Suggest three albums from the listener’s library.',
  starters: ${JSON.stringify(selections.map(({ mood }) => mood))},
  placement: ['page'],
}),`,
  },
] as const;
