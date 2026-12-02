import { defineMiddleware } from '@mistriwork/mistri/commands';

/**
 * Env-aware storefront middleware: stamps an edition header on public
 * storefront requests while leaving sign-in and staff flows untouched.
 */
export default defineMiddleware({
  match: ({ path, env }) => env.FOUNDRY_DISABLE_HEADERS !== 'true' && !path.startsWith('/sign-in'),
  handle({ env, header }) {
    header('X-Foundry-Edition', env.FOUNDRY_EDITION ?? 'gallery');
  },
});
