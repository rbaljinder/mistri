/**
 * Business commands over HTTP: the App's own verbs, for a signed-in actor,
 * against the entry point — or inside the row-policy context when the
 * deployment has one.
 */
import { appEntrypoint } from '../app/appEntrypoint.js';
import { dispatchBusinessCommandHttp, dispatchScopedBusinessCommandHttp } from '../commands/businessCommandHttp.js';
import { send } from '@mistriwork/engine/server/http/reply.js';
import { hearingWrites, WRITES_HEADER, writesHeader } from '../commands/commandWrites.js';
import { clientAddress, publicFormLimiter } from '@mistriwork/engine/server/http/rateLimit.js';
import { COMMAND_ROUTES } from '../../shared/commandRoutes.js';
import { commandActionLabel } from '../recordHistory.js';
import { sessionActorWords } from '../app/appStamps.js';
import type { ServerResponse } from 'node:http';
import type { Identity, RequestContext } from '@mistriwork/engine/server/http/context.js';
import { captureHttpCommandFlags } from '../flags/httpRuntime.js';
import { stageFileHttp, stagePolicyFileHttp } from '../commands/stagedFileHttp.js';
import { loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import { servesLinks, withLinkUrls } from '../links/linkLookup.js';
import { withAppPublicUrls } from '../links/publicLink.js';
import { personLocale, requestLocale } from '../app/readerLocale.js';
import { CHOICE_HEADER, readChosen, type Chosen } from '../app/appChoices.js';
import { storedForPerson } from '../app/appPreferences.js';
import { resolveSource } from './source.js';
import { invalidatePublicApp, invalidatePublicTables } from './publicPageCache.js';
import { withCommandUserToken } from '../auth/delegatedTokens.js';
import type { AppDef } from '../../shared/appModel.js';

/** Who runs a command on an App with no row policy: the verified session's account, roles and words. */
export function sessionCommandActor(identity: Identity, id: string, appId: string) {
  return {
    id,
    appId,
    roles: (identity.role ?? '')
      .split(',')
      .map((role) => role.trim())
      .filter(Boolean),
    ...sessionActorWords(identity),
  };
}

/**
 * `body`: the command's body where it was read already — availability asked
 * inside a record page's composed read (recordCompose.ts), which passes its
 * own reply and refusal in `ctx` and goes through every check below.
 */
export async function commandRoutes(ctx: RequestContext, body?: unknown): Promise<boolean> {
  const { req, res, url, path, registry, commands, identity, signedIn, commandRequest, commandRefusal, policyContext } = ctx;
  const given = body === undefined ? {} : { body };

  if (commandRequest) {
    if (!signedIn?.auth || !identity.id) {
      commandRefusal('unauthenticated');
      return true;
    }
    const userToken = signedIn.auth.userAccessToken
      ? (provider?: string) => signedIn.auth!.userAccessToken!(identity.id!, provider !== undefined ? { provider } : undefined)
      : undefined;
    /* A step's check has its own budget, 60 a minute from one client, apart from what it may run. */
    if (path === COMMAND_ROUTES.check) {
      const decision = await publicFormLimiter('check').take(clientAddress(req, ctx.bound.trustedProxies));
      if (!decision.ok) {
        res.setHeader('retry-after', String(decision.retryAfterSeconds));
        send(res, 429, {
          code: 'rate_limited',
          error: `Too many checks. Try again in ${decision.retryAfterSeconds} seconds.`,
          retryAfter: decision.retryAfterSeconds,
        });
        return true;
      }
    }
    if (!commands || commands.appId !== signedIn.app.app.id) {
      commandRefusal('forbidden');
      return true;
    }
    if (url.searchParams.has('conn') || (url.searchParams.has('app') && url.searchParams.get('app') !== commands.appId)) {
      commandRefusal('forbidden');
      return true;
    }
    if (policyContext) {
      if (!policyContext.commands) {
        commandRefusal('forbidden');
        return true;
      }
      res.setHeader('x-mistri-app', signedIn.app.app.id);
      if (path === COMMAND_ROUTES.files) {
        if (!policyContext.commands.holdFile) {
          commandRefusal('forbidden');
          return true;
        }
        await stagePolicyFileHttp(ctx, policyContext.commands.holdFile);
        return true;
      }
      /* Their own row, read under their own rows as their pages read it (http/source.ts); else their pick. */
      const runs = path === COMMAND_ROUTES.execute || path === COMMAND_ROUTES.draft;
      const person = runs
        ? await personLocale(signedIn.app.app, policyContext.schema, policyContext.data, {
            email: sessionActorWords(identity).email,
            account: identity.id,
          }).catch(() => undefined)
        : undefined;
      const locale = requestLocale(signedIn.app.app, { ...(person ? { person } : {}), visitor: false, req });
      /* The App-wide choices, read again under the same rows (app/appChoices.ts): `ctx.chosen` for what runs. */
      const chosen = runs
        ? await readChosen(
            signedIn.app.app,
            policyContext.schema,
            policyContext.data,
            req.headers[CHOICE_HEADER],
            await storedForPerson(ctx.registry, signedIn, identity.id),
          )
        : undefined;
      const scoped = policyContext.commands;
      const result = await withCommandUserToken(userToken, () =>
        hearingWrites(async (heard) => {
          const answer = await dispatchScopedBusinessCommandHttp({
            req,
            res,
            path,
            commands: scoped,
            label: (body) => commandActionLabel(signedIn.app.app, body),
            ...given,
            ...(locale ? { locale } : {}),
            ...(chosen ? { chosen } : {}),
          });
          sayWrites(ctx.registry, res, signedIn.app.app, path, heard, answer);
          return answer;
        }),
      );
      send(res, 200, path === COMMAND_ROUTES.execute ? await policyLinkUrls(ctx, result) : result);
      return true;
    }
    const connection = appEntrypoint(signedIn, registry);
    // No one connection the App names is how this deployment is set up, not a while: a retry would never succeed.
    if (!connection) {
      commandRefusal('forbidden');
      return true;
    }
    res.setHeader('x-mistri-app', signedIn.app.app.id);
    const actor = sessionCommandActor(identity, identity.id, signedIn.app.app.id);
    /* A file held for a command's files field, under the grant that runs the command (stagedFiles.ts). */
    if (path === COMMAND_ROUTES.files) {
      await stageFileHttp(ctx, connection, actor);
      return true;
    }
    const result = await withCommandUserToken(userToken, () =>
      hearingWrites(async (heard) => {
        const answer = await dispatchBusinessCommandHttp({
          req,
          res,
          path,
          registry,
          connection,
          captureFlags: captureHttpCommandFlags,
          app: signedIn.app.app,
          commands: commands.registry,
          ...(commands.events ? { events: commands.events } : {}),
          label: (body) => commandActionLabel(signedIn.app.app, body),
          ...given,
          actor,
          ...(await browserChosen(ctx, signedIn.app.app, path)),
        });
        sayWrites(registry, res, signedIn.app.app, path, heard, answer);
        return answer;
      }),
    );
    send(res, 200, result);
    return true;
  }

  return false;
}

/* What an executed command wrote, for the page that ran it (commands/commandWrites.ts): said with its own answer only. */
function sayWrites(
  registry: RequestContext['registry'],
  res: ServerResponse,
  app: AppDef,
  path: string,
  heard: ReadonlyMap<string, readonly string[]>,
  answer: unknown,
): void {
  const wrote = path === COMMAND_ROUTES.execute ? writesHeader(app, heard, answer) : undefined;
  if (wrote !== undefined && !res.headersSent) res.setHeader(WRITES_HEADER, wrote);
  if (path === COMMAND_ROUTES.execute) {
    const tables = [...new Set([...heard.values()].flat())];
    if (tables.length) invalidatePublicTables(registry, app.id, tables);
    else if (answer && typeof answer === 'object' && (answer as { status?: unknown }).status === 'applied') {
      invalidatePublicApp(registry, app.id);
    }
  }
}

/* A link a row-policy command minted is said as its URL to whoever ran it, as on the unscoped path
   (businessCommandHttp.ts): the receipt keeps the reference only. The link's row is the platform's, read by id. */
async function policyLinkUrls(ctx: RequestContext, answer: unknown): Promise<unknown> {
  const app = ctx.signedIn?.app.app;
  if (!app) return answer;
  const result = await withAppPublicUrls(app, answer);
  if (!servesLinks(app)) return result;
  const connection = appEntrypoint(ctx.signedIn as never, ctx.registry);
  if (!connection) return result;
  const releases: Array<() => void> = [];
  try {
    const resources = await loadAppRuntimeResources(ctx.registry, app, connection, (owner) => releases.push(ctx.registry.lease(owner)));
    return await withLinkUrls(app, resources, result);
  } finally {
    for (const release of releases.reverse()) release();
  }
}

/* The App-wide choices the tab sent, for a command that runs, read again under the rows this person's pages read
   (http/source.ts): `ctx.chosen` in its handler. Nothing is read for an App that declares no choose. */
async function browserChosen(ctx: RequestContext, app: AppDef, path: string): Promise<{ chosen?: Chosen }> {
  if (!app.choose || (path !== COMMAND_ROUTES.execute && path !== COMMAND_ROUTES.draft)) return {};
  const source = await resolveSource(ctx, app.id);
  const chosen = await readChosen(
    app,
    source.schema,
    source.adapter,
    ctx.req.headers[CHOICE_HEADER],
    await storedForPerson(ctx.registry, source.selectedHost, ctx.identity.id),
  );
  return chosen ? { chosen } : {};
}
