import { useState, type ReactNode } from 'react';
import { CollaborativeRichText, CommandButton, definePage, Stack } from '@mistriwork/mistri/page';

export default definePage({
  label: 'Newsroom',
  reads: [],
  roles: ['editor', 'admin'],
  nav: { position: 3 },
  commands: ['publish'],
  description: 'Edit the next studio update together. Publishing copies the current draft into Studio news.',
  component: Newsroom,
});
function Newsroom(): ReactNode {
  const [body, setBody] = useState('');
  const [synced, setSynced] = useState(false);
  return (
    <Stack>
      <CollaborativeRichText
        endpoint="/draft"
        label="Studio update"
        onValueChange={setBody}
        onStatusChange={(status) => setSynced(status === 'synced')}
      />
      {synced && body && <CommandButton command="publish" label="Publish update" values={{ body }} done="Published to Studio news" />}
    </Stack>
  );
}
