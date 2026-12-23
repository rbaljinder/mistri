/**
 * The client as the App framework's: the kit's page with this product's main (appShell.js), the entry, the public
 * pages, an App's shell and a tenant's flows, into packages/mistri/dist/client. Everything but what is named here is
 * the kit's preset (`@mistriwork/kit/vite`).
 *
 *   index     the entry's own graph, the App framework's main (appShell.js, which every page runs before anything
 *             else), and whatever the public pages and the shell both need — so a first page is the entry and its
 *             own chunk, never a third one they share;
 *   public    the rest of what a public form, the landing and the sign-in screen need;
 *   shell     the rest of what an App needs to paint: the kit's shell (app.js) and the App's chrome (appnav.js);
 *   tenant    a tenant's flows, which load after the shell, so what they share with it is its.
 */
import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { kitClientConfig, kitModule } from '../packages/kit/src/vite.ts';
import { SURFACE_PAGES } from '../packages/engine/src/server/clientSurface.ts';

/* The repository root, whatever directory this file sits in. */
const HERE = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLIENT = resolve(HERE, 'packages/mistri/src/client');

export default defineConfig(
  kitClientConfig({
    workspace: HERE,
    main: resolve(CLIENT, 'appShell.js'),
    clients: [CLIENT],
    build: {
      outDir: resolve(HERE, 'packages/mistri/dist/client'),
      /* The landing's sheet with the entry's, though only the public pages draw it: apart, the two compress to more than
         a public page's ceiling, and the landing's script is the half worth keeping off an App's first page. */
      index: [resolve(CLIENT, 'appShell.js'), kitModule('components/LandingSurface.css')],
      surfaces: {
        public: [resolve(CLIENT, 'publicSurface.js')],
        site: [resolve(CLIENT, 'siteSurface.js')],
        shell: [kitModule('app.js'), resolve(CLIENT, 'appnav.js')],
        tenant: [resolve(CLIENT, 'tenantShell.js')],
      },
      sharedWithEntry: [['shell', 'public']],
      /* What a signed-out visit draws first and an App's shell draws only on demand: the form surface (a home that
         is a form, the form room), the landing (a landing home) and the visitor's language on it, and the sign-in
         request (the account menu, a form dialog). They are neither surface's, or the shell's on-demand part would
         fetch the whole public chunk to use one of them.
         Likewise, `sdk` holds the small shared primitives both `shell` and custom pages (`host.tsx`) import so a
         cold public `site` custom page never downloads the 726 KB staff `shell` chunk just to render a value or image. */
      parts: {
        guest: {
          roots: [
            resolve(CLIENT, 'components/FormSurface.tsx'),
            kitModule('components/LandingSurface.tsx'),
            resolve(CLIENT, 'publicLanguage.js'),
            resolve(CLIENT, 'components/authRequest.ts'),
          ],
          with: ['public'],
        },
        sdk: {
          roots: [
            resolve(HERE, 'packages/ui/src/internal/ComponentStyleScope.ts'),
            resolve(HERE, 'packages/ui/src/DropMenu.tsx'),
            kitModule('breakdownBatch.ts'),
            kitModule('fileSource.ts'),
            kitModule('components/Dressed.tsx'),
            kitModule('components/CopyValue.tsx'),
            resolve(HERE, 'packages/engine/src/shared/moneyEntry.ts'),
            resolve(HERE, 'packages/engine/src/shared/retry.ts'),
            resolve(HERE, 'packages/mistri/src/shared/tenantContext.ts'),
            resolve(CLIENT, 'pageLoadHints.ts'),
            resolve(CLIENT, 'tenantContextEntry.ts'),
            resolve(CLIENT, 'components/SplitListDetail.tsx'),
            resolve(CLIENT, 'components/assistantDoor.ts'),
            resolve(CLIENT, 'commandAvailability.ts'),
            resolve(CLIENT, 'commandReviews.ts'),
            resolve(CLIENT, 'components/commandStepCheck.ts'),
          ],
          with: ['shell', 'tenant'],
        },
      },
      /* The `site` chunk is on an App's page for what the two share (addresses, the free-form page). The public site's
         own boot and header are not: an App's every first visit downloaded them and ran neither. */
      alone: { siteBoot: 'site' },
      /* An App's page preloads the shell with the App's chrome, a public form/landing its own surface and guest,
         and a signed-out custom `definePage({ public: true })` preloads only the lean `site` surface. */
      pages: {
        [SURFACE_PAGES.shell]: ['shell', 'site', 'sdk'],
        [SURFACE_PAGES.public]: ['public', 'guest'],
        [SURFACE_PAGES.site]: ['site', 'siteBoot'],
      },
    },
  }),
);
