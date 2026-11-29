/**
 * Sign-in handoff on a tenant's own custom or subdomain host (`sign-in`,
 * `handoff`, `sign-out`, and `staff` routes) extracted from
 * `tenantAuthenticatedHttp.ts`.
 *
 * The mapped host sets a `__Host-` verifier cookie and redirects to the
 * deployment's own staff route; once signed in and membership-verified, the
 * staff route mints a single-use code (after an explicit same-site POST
 * confirmation on custom domains) and redirects back to the mapped host's
 * handoff endpoint.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { doorRefusal, type Bound } from '@mistriwork/engine/server/http/trust.js';
import { appHome, type AddressMount } from '@mistriwork/engine/shared/mount.js';
import type { captureHostSignIn, VerifiedSessionInstance } from '../auth/auth.js';
import {
  hostSignInConfirmPage,
  hostSignInPath,
  hostSignInStaffPath,
  isHostToken,
  newHostToken,
  safeReturnPath,
  verifierHashOf,
} from '../auth/hostHandoff.js';
import { getTenantHostIntent, type TenantHostIntent } from '../http/tenantHosts.js';
import { endAdmissionSession } from './tenantAdmissionCache.js';

const HOST_VERIFIER = { secure: '__Host-mistri-host-v', plain: 'mistri-host-v' } as const;

function cookieOf(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== 'string') return undefined;
  let found: string | undefined;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0 || part.slice(0, at).trim() !== name) continue;
    // Two of the same name is no answer: either could be a neighbour's.
    if (found !== undefined) return undefined;
    found = part.slice(at + 1).trim();
  }
  return found;
}

interface TenantHostSignInOptions {
  readonly appId: string;
  readonly linkOrigin: string;
  readonly suiteBase: string;
  readonly mount: AddressMount;
  readonly hostSignIns: ReturnType<typeof captureHostSignIn>;
  readonly hostIntent?: (app: string, host: string) => TenantHostIntent | undefined;
  readonly platformHost?: (host: string) => boolean;
  readonly active: () => void;
  readonly binding: () => Bound;
  readonly verify: (req: IncomingMessage) => Promise<VerifiedSessionInstance | null>;
  readonly memberOf: (accountId: string, tenantId: string, environment: string) => Promise<unknown>;
  readonly mappedHost: (req: IncomingMessage) => TenantHostIntent | undefined;
}

/** Build the handler for tenant host sign-in handoff routes (`sign-in`, `handoff`, `sign-out`, `staff`). */
export function createTenantHostSignIn(options: TenantHostSignInOptions) {
  const { appId, linkOrigin, suiteBase, mount, hostSignIns, hostIntent, platformHost, active, binding, verify, memberOf, mappedHost } =
    options;
  return async (req: IncomingMessage, res: ServerResponse, route: 'sign-in' | 'handoff' | 'sign-out' | 'staff') => {
    const answer = (status: number, extra: Record<string, string | string[]> = {}) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...extra }).end();
    };
    active();
    if (!hostSignIns) return answer(404);
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return answer(400);
    }
    const once = (name: string) => {
      const all = url.searchParams.getAll(name);
      return all.length === 1 ? all[0] : undefined;
    };
    const to = url.searchParams.getAll('to');
    if (to.length > 1) return answer(400);
    const secure = new URL(linkOrigin).protocol === 'https:';
    const verifierName = secure ? HOST_VERIFIER.secure : HOST_VERIFIER.plain;
    // Path=/ and no Domain, as `__Host-` requires: the verifier is this host's alone, whatever the App's mount.
    const verifierCookie = (value: string, age: number) =>
      `${verifierName}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
    if (route === 'staff') {
      if (getTenantHostIntent(req)) return answer(404);
      /* A POST is the custom domain's Continue (below), as a form's write: same-site and from this origin only. */
      const confirming = req.method === 'POST';
      if (req.method !== 'GET' && req.method !== 'HEAD' && !confirming) return answer(405);
      if (doorRefusal(req, binding(), confirming ? { writing: true, origin: 'writes', sameSite: true, json: false } : { writing: false }))
        return answer(403);
      const host = once('host'),
        verifierHash = once('v');
      if (once('app') !== appId || host === undefined || !isHostToken(verifierHash)) return answer(400);
      const proof = await verify(req).catch(() => null);
      active();
      // Not signed in here yet: the deployment's own sign-in, which comes back to this address once it is.
      if (!proof) return answer(303, { location: `${suiteBase}/_mistri/apps?next=${encodeURIComponent(req.url ?? '/')}` });
      // Only a host the router holds for this App is a redirect's target; the address's own spelling goes no further.
      const at = hostIntent?.(appId, host);
      if (!at || at.app !== appId) return answer(404);
      // Asked now, by account: a membership ended since this session began hands out nothing.
      const member = await memberOf(proof.identity.id, at.tenant, 'host');
      active();
      if (!member) return answer(403);
      const back = new URL(linkOrigin);
      back.hostname = at.host;
      /* A custom domain is a host the deployment does not name itself: whoever controls one can send a signed-in
         person here with a link. So a link alone mints nothing for it: the person is asked, by name of the host, and
         only their Continue — a same-site POST to this address — mints. A subdomain of the deployment's own is its
         own, and goes straight back. */
      if (!confirming && !platformHost?.(at.host)) {
        const nonce = randomBytes(18).toString('base64');
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          // The Continue's answer is a redirect to the tenant's host, which a form's `form-action` must also allow.
          'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self' ${back.origin}; base-uri 'none'; frame-ancestors 'none'`,
          'x-content-type-options': 'nosniff',
          /* same-origin, not no-referrer: under no-referrer a browser sends the Continue's POST with `Origin: null`, which
             the door refuses. No Referer leaves for the tenant's host either way. */
          'referrer-policy': 'same-origin',
        });
        res.end(
          req.method === 'HEAD'
            ? undefined
            : hostSignInConfirmPage({
                host: at.host,
                who: proof.identity.name ? `${proof.identity.name} (${proof.identity.who})` : proof.identity.who,
                action: req.url ?? '/',
                cancel: `${suiteBase}/_mistri/apps`,
                nonce,
              }),
        );
        return;
      }
      // The landing path goes into the code's row, not its address: what the handoff spends is all it follows.
      const code = await hostSignIns.mint(
        proof,
        { app: at.app, tenant: at.tenant, host: at.host },
        verifierHash,
        safeReturnPath(to[0], appHome(mount, appId)),
      );
      active();
      back.pathname = hostSignInPath(mount, appId, 'handoff');
      back.search = new URLSearchParams({ code }).toString();
      return answer(303, { location: back.href });
    }
    const intent = mappedHost(req);
    if (!intent) return answer(404);
    const place = { app: intent.app, tenant: intent.tenant, host: intent.host };
    if (route === 'sign-in' || route === 'handoff') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return answer(405);
      if (doorRefusal(req, binding(), { writing: false })) return answer(403);
    }
    if (route === 'sign-in') {
      const verifier = newHostToken();
      const staff = new URL(`${linkOrigin}${hostSignInStaffPath(suiteBase)}`);
      staff.search = new URLSearchParams({
        app: appId,
        host: intent.host,
        v: verifierHashOf(verifier),
        to: safeReturnPath(to[0], appHome(mount, appId)),
      }).toString();
      return answer(303, { location: staff.href, 'set-cookie': verifierCookie(verifier, 300) });
    }
    if (route === 'handoff') {
      const cleared = verifierCookie('', 0);
      const code = once('code');
      if (!isHostToken(code)) return answer(400, { 'set-cookie': cleared });
      const spent = await hostSignIns.redeem(code, cookieOf(req, verifierName), place, String(req.headers['user-agent'] ?? ''));
      active();
      if (!spent) return answer(403, { 'set-cookie': cleared });
      return answer(303, { location: spent.to, 'set-cookie': [...spent.cookies, cleared] });
    }
    if (req.method !== 'POST') return answer(405);
    if (doorRefusal(req, binding(), { writing: true, origin: 'writes', sameSite: true, json: false })) return answer(403);
    const proof = await verify(req).catch(() => null);
    active();
    const pin = proof && hostSignIns.pinned(proof);
    if (!proof || !pin) return answer(204);
    const everywhere = url.searchParams.get('everywhere') === '1';
    /* The clearing lines first, and sent however the sign-out goes: a store that fails to end the sessions still
       leaves this browser signed out of this host. */
    const cleared = await hostSignIns.clearing(req.headers.cookie);
    let ended = false;
    try {
      // Each before its session ends, as the native sign-out does: evidence kept for them goes however the sign-out goes.
      await hostSignIns.signOut(proof, everywhere, (sessionIds) => sessionIds.forEach((id) => endAdmissionSession(id)));
      ended = true;
    } finally {
      active();
      answer(ended ? 204 : 500, { 'set-cookie': cleared });
    }
  };
}
