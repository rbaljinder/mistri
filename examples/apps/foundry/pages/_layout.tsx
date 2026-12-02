import type { ReactNode } from 'react';
import { defineLayout } from '@mistriwork/mistri/page';

/**
 * Shared storefront frame wrapping Foundry Market's free-form pages
 * (`pages/door.page.tsx`, `pages/browse.page.tsx`, `pages/item.page.tsx`).
 * Persists across client SPA transitions and composes around SSR HTML.
 */
export default defineLayout({
  component: FoundryLayout,
});

function FoundryLayout({ children }: { readonly children: ReactNode }): ReactNode {
  return <div data-foundry-layout="storefront">{children}</div>;
}
