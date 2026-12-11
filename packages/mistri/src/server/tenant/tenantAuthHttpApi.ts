/**
 * Mounts the tenant App API transports (reads, commands, MCP over HTTP, and
 * service live streams) over a single shared tenant API owner.
 */
import type { IncomingMessage } from 'node:http';
import type { Bound, ProxyRange } from '@mistriwork/engine/server/http/trust.js';
import { captureTenantData, denyTenant, tenantOptions } from '@mistriwork/engine/server/evidence.js';
import { runtimeVersion } from '@mistriwork/engine/server/packageVersion.js';
import type { AppHost, LoadedApp } from '../app/apps.js';
import type { AppAuthRuntime } from '../auth/auth.js';
import { bearerChallenge } from '../auth/oauthResource.js';
import { createTenantApiOwner } from '../api/tenantApiReadOwner.js';
import { createAppMcpHttp } from '../api/appMcpHttp.js';
import { tenantAppMcpCommands, tenantAppMcpReads } from '../api/appMcpSession.js';
import { createApiReadHandoffHttp } from '../api/postgresApiReadHttp.js';
import { createApiCommandHttp } from '../api/apiCommandHttp.js';
import { apiAdmission } from '../api/apiHttpAdmission.js';
import { createApiPublicSpec, renderAppApiOpenApi } from '../api/apiPublicSpec.js';
import { captureTenantEnrollment, type createTenantEnrollment } from './tenantEnrollment.js';
import { createTenantServiceLiveHttp } from './tenantServiceLive.js';
import type { TenantAuthenticatedHttpOptions } from './tenantAuthHttpHelpers.js';

type TenantEnrollmentRuntime = Awaited<ReturnType<typeof createTenantEnrollment<IncomingMessage>>>;

export interface TenantAuthHttpApiMount {
  readonly owner: Awaited<ReturnType<typeof createTenantApiOwner>>;
  readonly configuredApiBase: string | undefined;
  readonly api: {
    readonly reads: ReturnType<typeof createApiReadHandoffHttp>;
    readonly commands?: ReturnType<typeof createApiCommandHttp>;
    readonly mcp: ReturnType<typeof createAppMcpHttp>;
    readonly live: ReturnType<typeof createTenantServiceLiveHttp>;
  };
}

export async function mountTenantAuthHttpApi(deps: {
  readonly rawApi: unknown;
  readonly loaded: LoadedApp;
  readonly enrollment: TenantEnrollmentRuntime;
  readonly auth: AppAuthRuntime;
  readonly bound: Bound;
  readonly renderLinks: (value: unknown, tenantId: string) => Promise<unknown>;
}): Promise<TenantAuthHttpApiMount> {
  const { rawApi, loaded, enrollment, auth, bound, renderLinks } = deps;
  let configuredApiBase: string | undefined;
  const chosen = tenantOptions(rawApi, [
    'integers',
    'requestsPerMinute',
    'network',
    'trustedProxies',
    'basePath',
  ]) as TenantAuthenticatedHttpOptions['api'] & object;
  if (chosen.basePath !== undefined) {
    if (typeof chosen.basePath !== 'string') return denyTenant();
    configuredApiBase = chosen.basePath;
  }
  if (chosen.network !== undefined && (chosen.network !== true || loaded.app.api?.network !== true))
    throw new Error('The App API serves beyond loopback only for an App whose api declares network: true.');
  const owner = await createTenantApiOwner({
    enrollment,
    auth,
    integers: chosen.integers,
    renderLinks,
  });
  try {
    const apiHost = Object.freeze({
      app: loaded,
      auth,
      pages: [],
    }) as unknown as AppHost;
    const routing = owner.routing;
    const transport = {
      bound: {
        ...bound,
        ...(chosen.trustedProxies?.length
          ? {
              trustedProxies: captureTenantData(chosen.trustedProxies) as readonly ProxyRange[],
            }
          : {}),
      },
      integers: chosen.integers,
      requestsPerMinute: chosen.requestsPerMinute,
      admission: apiAdmission(chosen.requestsPerMinute, {
        network: chosen.network === true,
      }),
      ...(loaded.app.api?.publicSpec
        ? {
            publicSpec: createApiPublicSpec(async () => ({
              from: routing,
              document: () =>
                renderAppApiOpenApi(routing.app, routing.schema, {
                  integers: chosen.integers,
                  ...(routing.registry ? { commands: routing.registry } : {}),
                  evidence: routing.evidence,
                  tenant: {
                    reads: routing.reads,
                    ...(routing.commands ? { commands: routing.commands } : {}),
                  },
                }),
            })),
          }
        : {}),
    };
    const reads = createApiReadHandoffHttp(apiHost, transport, async () => owner);
    const commands = routing.commands
      ? createApiCommandHttp(apiHost, transport, {
          acquire: async () => owner,
          async deliver(active, kind, credential, envelope, signal, write) {
            const send = (
              answer: Readonly<{
                status: number;
                headers?: Readonly<Record<string, string>>;
                body: string;
              }>,
            ) =>
              write({
                status: answer.status,
                headers: answer.headers ?? {},
                body: answer.body,
              });
            await (kind === 'spec'
              ? active.readSpec(credential, send)
              : kind === 'whoami'
                ? active.readWhoami(credential, send, signal)
                : kind === 'prepare'
                  ? active.prepare(credential, envelope, send, signal)
                  : kind === 'recover'
                    ? active.recover(credential, envelope, send, signal)
                    : active.execute(credential, envelope, send, signal));
          },
        })
      : undefined;
    // Ready before listening: a transport that cannot acquire refuses startup.
    await reads.prepare();
    await commands?.prepare();
    /* The same API as MCP tools over HTTP, for an agent that speaks MCP
       over the network rather than stdio: one owner, one token, the same
       admission. Mounted before the reads, which claim the namespace. */
    const mcp = createAppMcpHttp({
      appId: loaded.app.id,
      version: loaded.app.api!.version,
      bound: transport.bound,
      admission: transport.admission,
      app: routing.app,
      session: {
        version: runtimeVersion(),
        app: routing.app,
        schema: routing.schema,
        integers: chosen.integers,
        deliver: tenantAppMcpReads(owner),
        tenant: {
          reads: routing.reads,
          ...(routing.commands ? { commands: routing.commands } : {}),
        },
        ...(routing.commands
          ? {
              commands: {
                registry: routing.registry!,
                evidence: routing.evidence,
                deliver: tenantAppMcpCommands(owner),
              },
            }
          : {}),
      },
      // A refused bearer names the authorization server an agent can get one from, where the deployment has one.
      challenge: (presented: boolean) => bearerChallenge(auth, 'mcp', presented),
    });
    /* A tenant service token's change stream, admitted as the API admits it. Not in the API namespace the reads
       claim: a member's `/api/live` (no bearer) still falls through to their lease. */
    const live = createTenantServiceLiveHttp({
      app: loaded.app,
      ownership: captureTenantEnrollment(enrollment).ownership,
      owner,
      bound: transport.bound,
      admission: transport.admission,
      auth,
    });
    return {
      owner,
      configuredApiBase,
      api: { reads, mcp, live, ...(commands ? { commands } : {}) },
    };
  } catch (error) {
    await owner.retire().catch(() => {});
    throw error;
  }
}
