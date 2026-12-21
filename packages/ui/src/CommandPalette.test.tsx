import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette as RootCommandPalette } from './index.js';
import { CommandPalette as SubpathCommandPalette } from './CommandPalette.js';
import { CommandPalette as MenusCommandPalette } from './primitives/menus.js';

afterEach(() => {
  cleanup();
});

describe('CommandPalette stable entry points and keyboard focus contract', () => {
  it('re-exports the same CommandPalette component from root, CommandPalette, and primitives/menus entry points', () => {
    expect(RootCommandPalette).toBe(SubpathCommandPalette);
    expect(SubpathCommandPalette).toBe(MenusCommandPalette);
  });

  it('opens from a trigger, traps Tab inside the dialog, closes on Escape, and returns focus to the trigger', async () => {
    const onRun = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Open palette
          </button>
          <RootCommandPalette
            open={open}
            onOpenChange={setOpen}
            ariaLabel="Quick actions"
            groups={[
              {
                heading: 'Workspace',
                items: [
                  { id: 'new-doc', label: 'New document', onSelect: () => onRun('new-doc') },
                  { id: 'new-sheet', label: 'New sheet', onSelect: () => onRun('new-sheet') },
                ],
              },
            ]}
          />
        </div>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Open palette' });
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog');
    const input = await screen.findByPlaceholderText('Type a command or search…');
    expect(dialog.contains(input)).toBe(true);

    // Tab stays inside the open dialog instead of escaping to the background trigger.
    input.focus();
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Escape closes the dialog and returns focus to the opener button.
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });
});
