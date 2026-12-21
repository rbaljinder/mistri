/**
 * Browser shell metadata, share cards, branding logo serving, and static/SPA
 * page routing extracted from `tenantAuthenticatedHttp.ts`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  appFaceHead,
  groundsOf,
  lookDensityFor,
  lookFacesFor,
  lookGroundsFor,
  lookSchemeFor,
  lookSheetsFor,
} from '@mistriwork/engine/server/clientSurface.js';
import { renderHtmlPage, sendHtmlPage, serveClient, shellEgress, type SocialHead } from '@mistriwork/engine/server/clientHttp.js';
import { requestOrigin } from '@mistriwork/engine/server/http/requestOrigin.js';
import type { Bound } from '@mistriwork/engine/server/http/trust.js';
import { appHome, mountJson, outward, type AddressMount } from '@mistriwork/engine/shared/mount.js';
import type { AppDef } from '../../shared/app.js';
import { publicComponentIds } from '../../shared/appComponentPlaces.js';
import { cacheWindowSeconds } from '../../shared/appPublicCache.js';
import type { LoadedApp } from '../app/apps.js';
import { componentHrefs, uiKitHref } from '../app/appComponents.js';
import { askedLocale, catalogLocales, requestLocale } from '../app/readerLocale.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import { CLIENT_FILES } from '../clientFiles.js';
import type { namedChallenge } from '../commands/challenges.js';
import { brandRoute } from '../http/brandRoutes.js';
import { tenantComponentRoute } from '../http/componentRoutes.js';
import { fontRoute } from '../http/fontRoutes.js';
import { formHead, landingHead } from '../http/publicHead.js';
import { resolvePublicCachePlan, tenantCacheScopeId, type PublicPageCache } from '../http/publicPageCache.js';
import { baseRecordBranding, type BrandingPresentation } from '../http/recordBranding.js';
import { cardRequest, sendShareCard, shareCard, shareCardImage } from '../http/shareCard.js';
import { getTenantHostIntent, type TenantHostIntent } from '../http/tenantHosts.js';
import { observerHome, observerMounted } from '../observe/mount.js';
import { brandingLogoHeaders, BRANDING_LOGO_PATH, type createTenantBrandingService } from './tenantBranding.js';
import { wearing, type TenantLook } from './tenantLook.js';
import { refuse, sendJson as send } from './tenantAuthHttpHelpers.js';

export function resolveVisitorComponents(loaded: LoadedApp) {
  const components = componentHrefs(loaded.app.id, loaded.components);
  /* The components a signed-out visitor's public pages and public forms draw, and their files: served to a visitor too. */
  const visitorComponents = publicComponentIds(loaded.app, loaded.pages);
  const kit = loaded.components?.kit;
  const visitorFiles = new Set([
    ...Object.entries(loaded.components?.entries ?? {})
      .filter(([id]) => visitorComponents.has(id))
      .flatMap(([, entry]) => [entry.js, ...(entry.css ? [entry.css] : []), ...(entry.sharedCss ?? []), ...(entry.chunks ?? [])]),
    // The control kit draws the sign-in screen too.
    ...(kit ? [kit.js, ...(kit.css ? [kit.css] : []), ...(kit.chunks ?? [])] : []),
  ]);
  const visitorHrefs =
    components && visitorComponents.size
      ? Object.fromEntries(Object.entries(components).filter(([id]) => visitorComponents.has(id)))
      : undefined;
  return { components, visitorFiles, visitorHrefs };
}

export function createTenantAuthShell(deps: {
  readonly loaded: LoadedApp;
  readonly mount: AddressMount;
  readonly publicBound: Bound;
  readonly branding: ReturnType<typeof createTenantBrandingService> | undefined;
  readonly challenge: ReturnType<typeof namedChallenge>;
  readonly visitorFiles: ReadonlySet<string>;
  readonly insidePaths: WeakMap<IncomingMessage, string>;
  readonly getLook: () => TenantLook | undefined;
  readonly hostBranding: (req: IncomingMessage) => Promise<BrandingPresentation | undefined>;
  readonly placedBranding: ((address: string, form: string) => Promise<BrandingPresentation | undefined>) | undefined;
  readonly verify: (req: IncomingMessage) => Promise<VerifiedSessionInstance | null>;
  readonly active: () => void;
  readonly now: () => number;
  readonly publicCache?: PublicPageCache;
  readonly mappedHost?: (req: IncomingMessage) => TenantHostIntent | undefined;
}) {
  const {
    loaded,
    mount,
    publicBound,
    branding,
    challenge,
    visitorFiles,
    insidePaths,
    getLook,
    hostBranding,
    placedBranding,
    verify,
    active,
    now,
    publicCache,
    mappedHost,
  } = deps;

  // Dressed once per look, not per page: wearing copies the App.
  let dressed: { look: TenantLook | undefined; app: AppDef } = { look: undefined, app: loaded.app };
  const worn = () => {
    const current = getLook();
    return dressed.look === current ? dressed.app : (dressed = { look: current, app: wearing(loaded.app, current) }).app;
  };

  /* The App's declared egress in the page's policy, as the ordinary host
     writes it (clientHttp.ts shellEgress): a component may reach only the
     origins the App declared, and its pictures only those; the human check's
     provider may draw its widget. */
  const widget = challenge?.widget?.script;
  const egress = shellEgress([{ ui: loaded.app.ui, components: Boolean(loaded.components), ...(widget ? { widget } : {}) }]);
  const uiKit = uiKitHref(loaded.app.id, loaded.components, (href) => outward(mount, href));

  /* The landing's card: the App's landing in the host tenant's published look, never a member's (hostBranding). */
  const landingCard = (path: string, hosted: BrandingPresentation | undefined) => {
    const head = landingHead(loaded.app, path, hosted?.value.content.name ?? loaded.app.name);
    if (!head?.headline || !head.site) return undefined;
    const summary = head.page?.description?.slice(0, 300);
    const card = shareCard({
      site: head.site,
      title: head.headline,
      ...(summary ? { summary } : {}),
      ui: worn().ui,
      ...(hosted ? { branding: hosted } : {}),
    });
    return card && { head, card, summary };
  };

  /* What a link preview reads of the landing (clientHttp.ts socialMeta), as the ordinary host says it (handler.ts socialHead). */
  const landingSocial = async (req: IncomingMessage, path: string, hosted: BrandingPresentation | undefined) => {
    const landing = landingCard(path, hosted);
    const origin = landing && requestOrigin(req, publicBound);
    if (!landing || !origin) return {};
    const image = await shareCardImage(origin, mount, path, landing.card).catch(() => undefined);
    const social: SocialHead = {
      url: origin + outward(mount, path),
      title: landing.card.title,
      site: landing.card.site,
      type: 'website',
      ...(landing.summary ? { description: landing.summary } : {}),
      ...(image ? { image, imageAlt: landing.card.title } : {}),
    };
    return { canonical: outward(mount, path), social };
  };

  const shell = (path: string, hosted?: BrandingPresentation, req?: IncomingMessage) => ({
    ...(egress ? { egress } : {}),
    /* A public form's page is titled by its form, as the ordinary host titles it (http/publicHead.ts);
       every other page by the tenant's name. */
    title:
      formHead(
        loaded.app,
        /* A root-mounted host's inside address omits the App's segment; the head reads it with. */
        path.startsWith(`/${loaded.app.id}/`) ? path : `/${loaded.app.id}${path}`,
        hosted?.value.content.name ?? loaded.app.name,
      )?.title ??
      hosted?.value.content.name ??
      loaded.app.name,
    // A navigation has no admitted tenant read context. Selectors and host
    // intent alone must never resurrect a previous tenant's presentation:
    // only a mapped host's public branding, which its sign-in page wears.
    branding: hosted ?? baseRecordBranding(loaded.app, null, true),
    mount: { base: mount.base, json: mountJson(mount) },
    path,
    tenant: true as const,
    ...(req && !getTenantHostIntent(req) ? { enters: true as const } : {}),
    /* `ui.microphone` is the App's, whichever host serves it (http/handler.ts says the same of an ordinary App). */
    ...(loaded.app.ui.microphone ? { microphone: true as const } : {}),
    looks: lookSheetsFor(worn().ui, undefined, hosted?.value.theme),
    faces: lookFacesFor(worn().ui, undefined, hosted?.value.theme),
    appFaces: appFaceHead(worn().ui, (href) => outward(mount, href), undefined, hosted?.value.theme),
    density: hosted?.value.theme.density ?? lookDensityFor(worn().ui),
    scheme: hosted ? hosted.value.theme.scheme : lookSchemeFor(worn().ui),
    grounds: hosted ? groundsOf(hosted.value.theme) : lookGroundsFor(worn().ui),
    ...(req ? { locale: requestLocale(loaded.app, { visitor: true, req, asked: askedLocale(req) }) } : {}),
    ...(observerMounted() ? { observe: observerHome(mount) } : {}),
    // Its control kit (Preview), preloaded and installed before the first render (http/handler.ts says the same).
    ...(uiKit ? { uiKit } : {}),
  });

  const handleBrandingLogo = async (req: IncomingMessage, res: ServerResponse, path: string, url: URL) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(405);
    const hash = path.slice(BRANDING_LOGO_PATH.length);
    if (!/^[0-9a-f]{64}$/.test(hash) || url.search) return refuse(404);
    const logo = await branding!.logo(hash);
    active();
    if (!logo)
      return send(req, res, 404, {
        error: 'Not found.',
        code: 'not_found',
      });
    res.writeHead(200, brandingLogoHeaders(logo));
    res.end(req.method === 'HEAD' ? undefined : Buffer.from(logo.bytes));
  };

  const handleShareCard = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(405);
    const asked = cardRequest(url);
    const hosted = asked ? await hostBranding(req) : undefined;
    active();
    const card = asked && !asked.inside.search ? landingCard(asked.inside.pathname, hosted)?.card : undefined;
    return sendShareCard(req, res, card, asked?.version);
  };

  const handleBrowserRequest = async (req: IncomingMessage, res: ServerResponse, path: string, url: URL) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(405);
    // Encoded separators/names must not disguise an API path as a SPA
    // deep link when the static middleware decodes it later.
    let decodedPath: string;
    try {
      decodedPath = new URL(decodeURIComponent(path).replace(/\\/g, '/').replace(/\/+/g, '/'), 'http://localhost').pathname;
    } catch {
      return refuse();
    }
    if (decodedPath === '/api' || decodedPath.startsWith('/api/')) return refuse();
    const inside = insidePaths.get(req) ?? path;
    // The server's root, where the App is mounted elsewhere: its home.
    if (inside === '/') {
      res.writeHead(303, {
        location: appHome(mount, loaded.app.id),
        'cache-control': 'no-store',
        'content-length': '0',
      });
      res.end();
      return;
    }
    /* `/desk/` is `/desk`: the client refuses an empty segment in a tenant link, so a typed trailing
       slash left a dead start screen. Relative, so it holds behind a proxy that strips the base. */
    if (inside.length > 1 && inside.endsWith('/')) {
      const [pathname, query] = (req.url ?? '/').split(/\?(.*)/s);
      const trimmed = pathname.replace(/\/+$/, ''),
        last = trimmed.split('/').pop();
      if (last) {
        const up = '../'.repeat(pathname.length - trimmed.length);
        res.writeHead(308, {
          location: `${up}${last}${query ? `?${query}` : ''}`,
          'cache-control': 'no-store',
          'content-length': '0',
        });
        res.end();
        return;
      }
    }
    /* A theme's font files: presentation the sign-in screen wears too, so to anyone (fontRoutes.ts). */
    const currentLook = getLook();
    if (fontRoute({ req, res }, inside, (id) => (id === loaded.app.id ? (currentLook ? currentLook.fonts : loaded.fonts) : undefined)))
      return;
    if (brandRoute({ req, res }, inside, (id) => (id === loaded.app.id ? loaded.brand : undefined))) return;
    /* A custom component's code and the host modules it imports: code, never a row. Asked by its inside
       address: an App at the root is asked for `/_components/…`, which names it as `/{app}/_components/…`. */
    if (
      await tenantComponentRoute(
        { req, res },
        inside,
        loaded.app.id,
        loaded.components?.files,
        async () => {
          const proof = await verify(req);
          active();
          return proof !== null && proof.expiresAt > now();
        },
        mount.base,
        visitorFiles,
        loaded.components,
      )
    )
      return;
    /* The sign-in page and every other page wear a tenant's name only when the host names the tenant. A public
       form reached through a tenant's own intake address (`?via=`) wears it too: whose form it is is not in doubt. */
    let hosted = await hostBranding(req).catch(() => undefined);
    const via = url.searchParams.get('via');
    const formPath = inside.startsWith(`/${loaded.app.id}/`) ? inside : `/${loaded.app.id}${inside}`;
    if (!hosted && via && placedBranding && formHead(loaded.app, formPath, loaded.app.name)) {
      const formKey = decodeURIComponent(formPath.split('/')[3] ?? '');
      hosted = formKey ? await placedBranding(via, formKey).catch(() => undefined) : undefined;
    }
    // An OAuth consent page is framed by nobody, this origin included (http/handler.ts): a click there gives a token.
    const consenting = url.searchParams.has('authorize');
    if (consenting) res.setHeader('x-frame-options', 'DENY');
    /* A tenant's look dresses a signed-out visitor's page and never refuses it: one that cannot be worn
       leaves the App's own (a field report: a saved name answered every public form 403). */
    const head = async (dress: BrandingPresentation | undefined) => ({
      ...shell(inside, dress, req),
      ...(await landingSocial(req, inside, dress)),
    });
    const page = hosted ? await head(hosted).catch(() => head(undefined)) : await head(undefined);
    const framing = consenting ? { unframed: true } : {};
    const tenantId = mappedHost?.(req)?.tenant;
    if (publicCache && tenantId && !consenting) {
      const multiLocale = catalogLocales(loaded.app).length > 1;
      const cachePlan = resolvePublicCachePlan({
        req,
        served: loaded.app,
        identityId: undefined,
        privateBranding: false,
        placedFormPage: Boolean(via),
        framed: false,
        consenting,
        multiLocale,
        tenantId,
      });
      if (cachePlan) {
        const scopeId = tenantCacheScopeId(loaded.app.id, tenantId);
        const origin = requestOrigin(req, publicBound) ?? '';
        const brandingRev = hosted?.value.content.name ?? '';
        const localeKey = cachePlan.varyLanguage ? (page.locale ?? '') : '';
        const cacheKey = `${scopeId}|${origin}|${mount.base}|${inside}${url.search}|${brandingRev}|${localeKey}`;
        const result = await publicCache
          .getOrRender({
            key: cacheKey,
            appId: scopeId,
            plan: cachePlan,
            render: () => renderHtmlPage(CLIENT_FILES, req, { ...page, ...framing }),
          })
          .catch(() => undefined);
        if (result) {
          await sendHtmlPage(req, res, result.page, {
            ...cacheWindowSeconds(cachePlan.policy),
            tags: cachePlan.tags,
            varyLanguage: cachePlan.varyLanguage,
            status: result.status,
          });
          return;
        }
      }
    }
    /* The look is written into the page as it is sent (clientHttp.ts brandingHead), after the catch above: a
       look the head cannot write still leaves the App's own page, never the 403 a throw here would answer. */
    try {
      return await serveClient(CLIENT_FILES, req, res, { ...page, ...framing });
    } catch (error) {
      if (!hosted || res.headersSent) throw error;
      return serveClient(CLIENT_FILES, req, res, { ...(await head(undefined)), ...framing });
    }
  };

  return { handleBrandingLogo, handleShareCard, handleBrowserRequest };
}
