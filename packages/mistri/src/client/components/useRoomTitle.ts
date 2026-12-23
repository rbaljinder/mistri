/**
 * The pane bar's trail reads the menu's current row, and a room the menu has no row for (the reader's settings, their
 * notifications, what waits for their review) has none: it says its own name there while it stands (sidebarShell.js
 * hears it).
 */
import { useEffect } from 'react';

export function useRoomTitle(title: string): void {
  useEffect(() => {
    const tell = (detail: string): void => {
      document.dispatchEvent(new CustomEvent('mistri:room-title', { detail }));
    };
    tell(title);
    return () => tell('');
  }, [title]);
}
