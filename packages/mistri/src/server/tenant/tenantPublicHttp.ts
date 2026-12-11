/**
 * A tenant App's public surface on its dedicated host: the landing and the
 * public forms, served signed out and signed in alike, and the one submission
 * route, which runs public intake (tenantIntake.ts). The same paths, bodies
 * and limits as the ordinary host's (formRoutes.ts, landingRoutes.ts), so the
 * same client page draws them.
 *
 * What the tenant host adds is the intake address: `?via=` on the submission,
 * copied from the page the tenant published, or, on this App's mapped host,
 * the address its tenant holds (an address beside the host is refused). One
 * rule places a form's read, its submission and every saved step. The address
 * is the only thing a submission's URL may say, and nothing in an answer
 * depends on it: every
 * placement answers with the same status, the same headers and a body of the
 * same shape. No tenant header is read or written here; a request carrying
 * one names a member's context, which the public has none of, and is refused
 * before anything is counted or read.
 *
 * A form saved on every step is served here as on the ordinary host
 * (forms/savedFormHttp.ts): its steps, its submit and its resume, each
 * carrying the address on to the intake, which resolves it every time. Its
 * status check, step-up and details too: read in the place the address
 * resolves to, with that place's lockouts, codes and session, so a cookie
 * proved under one tenant's host opens nothing under another's.
 *
 * A public command page (`definePage({ public: true, commands })`) is a door
 * of the same kind: its ticket and its commands at the ordinary host's paths
 * and under its rules (http/pageCommandRoutes.ts), placed by the same address
 * and taken by the same intake (tenantIntakePages.ts says what it can take).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AppDef, AppFormView } from '../../shared/app.js';
import type { AppCommandField } from '../../../schema/command.js';
import { wearing, type TenantLook } from './tenantLook.js';
import { withIconGlyphs } from '../app/iconPayload.js';
import { cookieUnder } from '@mistriwork/engine/shared/mount.js';
import { TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import { MAX_COMMAND_BYTES } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { businessCommandHttpError, CommandBodyTooLarge, commandBody, holdCommandBody } from '../commands/businessCommandHttp.js';
import { BusinessCommandExecutionError } from '../commands/businessCommandExecution.js';
import { CommandInputError } from '../commands/commandPayload.js';
import type { BusinessCommandRegistry } from '../commands/businessCommands.js';
import {
  declaredMessages,
  decoyReply,
  parseSubmission,
  presentForm,
  publicFormParts,
  publicMessage,
  publicScalars,
} from '../commands/formHttp.js';
import type { HumanCheck } from '../commands/challenges.js';
import type { CompiledComponents } from '../app/appComponents.js';
import { checkCommandStep } from '../commands/commandCheck.js';
import {
  CHALLENGE_REFUSAL,
  challengeAnsweredBy,
  countDecoy,
  publicFormBudget,
  publicFormPath,
  publicForms,
  rateLimited,
  stepsSoFar,
} from '../http/formRoutes.js';
import { isSavedForm } from '../../shared/appSavedForms.js';
import type { EmailTransport } from '../email/email.js';
import type { LinkAccount } from '../forms/formLinkHttp.js';
import {
  dispatchIntakeSavedFormHttp,
  savedFormAction,
  type SavedForm,
  type SavedFormAction,
  type SavedFormIntake,
} from '../forms/savedFormHttp.js';
import { secureRequest } from '../forms/savedForms.js';
import { attributeWrites } from '@mistriwork/engine/adapters/writeAttribution.js';
import { answerLanding, LANDING_PATH } from '../http/landingRoutes.js';
import { holdsPublicRef, sealAuthoredRefs, withoutPublicRefs } from '../links/publicLink.js';
import { clientAddress, publicFormLimiter } from '@mistriwork/engine/server/http/rateLimit.js';
import { HttpError, readJson, send } from '@mistriwork/engine/server/http/reply.js';
import { newVisitorToken, PUBLIC_STAGED_FILE_MOST, readVisitorToken, StageRefusal, visitorCookie } from '../commands/stagedFiles.js';
import { publicFileBytesRefused } from '../commands/stagedFileHttp.js';
import { doorRefusal, type Bound } from '@mistriwork/engine/server/http/trust.js';
import type { TenantIntake } from './tenantIntake.js';
import {
  baseRecordBranding,
  brandingTenant,
  recordBrandingSpec,
  withRecordBranding,
  type BrandingPresentation,
} from '../http/recordBranding.js';
import { getTenantHostIntent } from '../http/tenantHosts.js';
import { tenantPublicPlacement } from './tenantPublicPlacement.js';
import { pageCommandPath, TICKET_HEADER } from '../http/pageCommandRoutes.js';
import { issueTicket, ticketMessage, ticketRefusal } from '../forms/publicTicket.js';
import { tenantPublicPages } from './tenantIntakePages.js';
import { askedLocale, catalogLocales, requestLocale, varyOnPick } from '../app/readerLocale.js';
import { localizedApp } from '../app/apps.js';
import type { PageDef } from '@mistriwork/engine/shared/page.js';

/** A public file's body: base64 of the largest file a public form holds, and room for the rest (commands/stagedFileHttp.ts). */
const PUBLIC_FILE_BODY = Math.ceil(PUBLIC_STAGED_FILE_MOST / 3) * 4 + 64 * 1024;

/** The paths this module answers: the landing, the public forms and the public command pages' doors. */
export function isTenantPublicPath(path: string): boolean {
  return path === LANDING_PATH || publicFormPath(path) !== undefined || pageCommandPath(path) !== undefined;
}

interface TenantPublicHttpOptions {
  readonly app: AppDef;
  /** The App's pages as loaded: what a visitor's own words are parsed beside (`localizedApp`). */
  readonly pages: readonly PageDef[];
  /** The look a save changed in place (tenantLook.ts): what the landing and a form's page wear. */
  readonly look?: () => TenantLook | undefined;
  /** The App's compiled components: where a public form's input components are served, for its page. */
  readonly components?: CompiledComponents;
  /** The human check `auth.challenge` names (commands/challenges.ts): the App's, one for every tenant, its secret held in
      the verifier and never in an answer. Its widget — the script, the global and the public site key — is all a page
      is told. Absent: the App names none. */
  readonly challenge?: HumanCheck;
  /** A form's choices from a table, read for the tenant the request's intake address places (tenantPublicChoices.ts). */
  readonly choices?: (
    address: string | undefined,
    key: string,
    form: AppFormView,
    input: AppCommandField[],
    /** The visitor's locale, which a choice's `labelColumns` says its rows in. */
    locale?: string,
  ) => Promise<AppCommandField[]>;
  /** A form's inputs asked by the placing tenant's shared profile (`when: 'tenant.<column> = …'`), judged for the tenant
      the request's intake address places, or for none (tenantPublicAsked.ts). */
  readonly asked?: (address: string | undefined, key: string, input: AppCommandField[]) => Promise<AppCommandField[]>;
  /** A tenant's own intake address, as its profile row holds it now (tenantEnrollment.ts `addresses`): how this App's
      mapped host places a request, through the same resolution and fence as a link's `?via=`. */
  readonly hostAddress?: (tenant: string) => Promise<string | undefined>;
  /** The intake address of the tenant a visitor's public address (`?via=`, `public.address`) places, or nothing when it
      places none. A public page's visitor carries the address its reads are placed by, which is not the tenant's intake
      address, so a page's run is placed through this. Absent (no public reads): a carried address places nobody. */
  readonly pageAddress?: (carried: string) => Promise<string | undefined>;
  /** The deployment's public intake; absent when the App has no public form or public command page. */
  readonly submit?: TenantIntake['submit'];
  /** The App's commands: the words a stock form's decoy answers with are the first its command declares (formHttp.ts). */
  readonly commands?: BusinessCommandRegistry;
  /** A saved form's resume on the same intake. */
  readonly resume?: TenantIntake['resume'];
  /** A file held for a stock form's command, in the place its address resolves to. */
  readonly hold?: TenantIntake['hold'];
  /** A saved form's status check, step-up and details, read in the place its address resolves to. */
  readonly status?: TenantIntake['status'];
  /** A handler's message with its public links said as URLs of the tenant `address` places, for the form or page
      `form`; undefined where it places none or a link has no address. Absent: no such message is said. */
  readonly publicLinks?: (text: string, address: string | undefined, form: string) => Promise<string | undefined>;
  /** The host's email service, for a status check's step-up code or email verification; absent, a code is not sent (and says nothing). */
  readonly mail?: () => EmailTransport | undefined;
  /** Optional per-tenant email transport resolver (e.g. platform email fallback with tenant-branded From & Reply-To). */
  readonly mailForTenant?: (tenantId: string) => EmailTransport | undefined;
  /** Optional verified session account resolver for saved-form link actions (`claim`, `link`, `mine`, `found`). */
  readonly linkAccount?: (req: IncomingMessage, tenantId: string, action: SavedFormAction['kind']) => Promise<LinkAccount | undefined>;
  readonly bound: Bound;
  readonly basePath: string;
  readonly assertActive: () => void;
  /** Optional explicitly PUBLIC read owner. Native tenant membership is never
   * manufactured to serve a public page. Absent, the static base is served. */
  readonly branding?: (req: IncomingMessage, url: URL) => Promise<BrandingPresentation | undefined>;
  /** The published look of the tenant a form link's intake address (`?via=`) places, for that form's read: a public
      form reached through a tenant's own link wears that tenant's name, as one on its mapped host does. Absent, or
      for an address that places no tenant, the App's own. */
  readonly placedBranding?: (address: string, form: string) => Promise<BrandingPresentation | undefined>;
}

export function createTenantPublicHttp(options: TenantPublicHttpOptions) {
  /** The handler's message as its visitor reads it: a public link in it said as the placing tenant's URL. Where one
      cannot be said (no tenant is placed), the sentence that held each reference goes and the rest is kept, as a person is
      never shown `mistri-public:<view>.<seal>` and no URL is made up at the root origin. */
  const sayMessage = async (said: { message?: string }, address: string | undefined, form: string): Promise<{ message?: string }> => {
    if (said.message === undefined) return said;
    // The message is a literal the output declares, the author's words: a reference written in it is the App's own.
    const message = sealAuthoredRefs(said.message, options.app.id);
    if (!holdsPublicRef(message, options.app.id)) return said;
    const text = (await options.publicLinks?.(message, address, form)) ?? withoutPublicRefs(message, options.app.id);
    return text === '' ? {} : { message: text };
  };
  /** One file, held for the visitor in the place the intake address resolves to: charged to the client's day of bytes,
      the cookie set here where they have none, and the answer the ordinary host's (commands/stagedFileHttp.ts), a
      refusal said as it says it. */
  const holdFile = async (req: IncomingMessage, res: ServerResponse, key: string, client: string, address: string | undefined) => {
    const length = Number(req.headers['content-length']);
    const refuse = (status: number, code: string, error: string) => send(res, status, { code, error });
    if (Number.isFinite(length) && length > PUBLIC_FILE_BODY) {
      // The rest of the body is left unread, so the connection carries nothing after the answer.
      res.setHeader('connection', 'close');
      return refuse(413, 'too_large', 'This file is too large.');
    }
    let body: Record<string, unknown>;
    try {
      body = await readJson(req, PUBLIC_FILE_BODY);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      if (error.status === 413) res.setHeader('connection', 'close');
      return refuse(error.status, error.status === 413 ? 'too_large' : 'invalid_input', error.message);
    }
    if (await publicFileBytesRefused(res, client, body)) return;
    let visitor = readVisitorToken(req, key);
    const fresh = !visitor;
    visitor ??= newVisitorToken();
    try {
      const held = await options.hold!({ form: key, address, body, visitor });
      assertActive();
      if (fresh) res.setHeader('set-cookie', cookieUnder(basePath, visitorCookie(key, visitor, secureRequest(req, bound.trustedProxies))));
      send(res, 200, held);
    } catch (error) {
      if (error instanceof StageRefusal) return refuse(error.status, error.code, error.message);
      // Never what failed or where the file would have landed.
      refuse(503, 'temporarily_unavailable', 'Files cannot be held just now.');
    }
  };
  const { app: base, submit, resume, hold, bound, basePath, assertActive } = options;
  const forms = publicForms(base);
  const pages = tenantPublicPages(base);
  const invalid = (res: ServerResponse) => send(res, 400, { code: 'invalid_input', error: 'This request is not valid.' });
  /** The forms as a visitor reads them: in their pick, else their browser's language, among the App's catalogs, as a
      public page is (tenantPublicReadHttp.ts). Said from the load, never the worn look, which keeps no catalogs; the
      answer varies on both where the App has words to choose between. */
  const visitorForms = (req: IncomingMessage, res: ServerResponse) => {
    const locale = requestLocale(base, { visitor: true, req, res, asked: askedLocale(req) });
    if (catalogLocales(base).length > 1) varyOnPick(res);
    const said = localizedApp({ app: base, pages: [...options.pages] }, locale).app;
    return { locale, forms: said === base ? forms : publicForms(said) };
  };
  /** A public command page's ticket or submission, in the ordinary host's order (http/pageCommandRoutes.ts), each guard
      before anything later is read; what is added is the intake address, placed as a form's submission is. */
  const answerPage = async (req: IncomingMessage, res: ServerResponse, url: URL, match: { page: string; command?: string }) => {
    const refuse = (status: number, code: string, error: string) => send(res, status, { code, error });
    const named = pages.get(match.page);
    // A page that is not a public door, or a command it does not name, reads from outside as one that does not exist.
    if (!named || (match.command !== undefined && !named.includes(match.command))) return refuse(404, 'not_found', 'No such page.');
    const reading = match.command === undefined;
    if (reading ? req.method !== 'GET' && req.method !== 'HEAD' : req.method !== 'POST') {
      res.setHeader('allow', reading ? 'GET, HEAD' : 'POST');
      return refuse(405, 'method_not_allowed', reading ? 'A ticket is read with GET.' : 'A page runs a command with POST.');
    }
    // A ticket's URL says nothing; a submission's says at most its address, once.
    const keys = [...url.searchParams.keys()];
    if ((reading ? keys.length > 0 : keys.some((key) => key !== 'via')) || url.searchParams.getAll('via').length > 1) return invalid(res);
    const carried = url.searchParams.get('via') ?? undefined;
    const placement = tenantPublicPlacement(req, base.id, carried, options.hostAddress);
    if (placement.conflict) return invalid(res);
    const address = clientAddress(req, bound.trustedProxies);
    /* The budget a public form spends, shared rather than a second allowance: this client's part first, the ceiling
       every visitor shares only once the ticket and the check have passed. */
    const budgets = [reading ? 'read' : 'submit'] as Array<'read' | 'submit'>;
    if (await rateLimited(res, budgets, address, 'client')) return;
    if (reading) {
      if (await rateLimited(res, budgets, address, 'all')) return;
      return send(res, 200, { ticket: issueTicket(base.id, match.page) });
    }
    // The page's own origin only, as on the ordinary host: a write door open to the public stands for no embed host.
    if (doorRefusal(req, bound, { writing: true, origin: 'always', sameSite: true }))
      return refuse(403, 'cross_origin', 'This page takes submissions from its own page only.');
    const refused = ticketRefusal(req.headers[TICKET_HEADER], base.id, match.page);
    if (refused) return refuse(refused === 'early' ? 425 : 403, 'ticket_refused', ticketMessage(refused));
    const tooLarge = () => {
      /* The rest of the body is left unread, so the connection carries nothing after the answer. */
      res.setHeader('connection', 'close');
      refuse(413, 'too_large', 'This submission is too large.');
    };
    const length = Number(req.headers['content-length']);
    if (Number.isFinite(length) && length > MAX_COMMAND_BYTES) return tooLarge();
    try {
      const held = await holdCommandBody(req);
      if (held === 'too_large') return tooLarge();
      if (held === 'too_slow') {
        res.setHeader('connection', 'close');
        return refuse(408, 'too_slow', 'This submission took too long to arrive.');
      }
    } catch {
      return; // The visitor went away before the body arrived; there is no one to answer.
    }
    if (!(await challengeAnsweredBy(options.challenge, req, address))) return refuse(403, 'challenge_failed', CHALLENGE_REFUSAL);
    if (await rateLimited(res, budgets, address, 'all')) return;
    assertActive();
    if (!submit) return refuse(403, 'forbidden', 'This page is not accepting submissions.');
    const controller = new AbortController(),
      abort = () => controller.abort();
    req.once('aborted', abort);
    res.once('close', abort);
    try {
      if (req.aborted || res.destroyed) abort();
      const { input, submission } = parseSubmission(await commandBody(req));
      /* A mapped host places the run with its tenant's intake address, as a form's; an address the visitor carries is
         the public one its page was read under, turned into that tenant's intake address. Either way the intake
         resolves and fences it, and one that places nobody lands in triage. */
      const placed = carried === undefined ? await placement.address() : await options.pageAddress?.(carried);
      assertActive();
      // A public submission's writes are the page's, as a form's are: the record history says so.
      const result = await attributeWrites({ via: 'form' }, () =>
        submit(
          { form: match.page, command: match.command, address: placed, input, submission },
          { signal: controller.signal, ...visitorLocale(base, req) },
        ),
      );
      const reference = (result.result as { reference?: unknown } | null)?.reference;
      if (typeof reference !== 'string' || !reference.trim() || reference.length > 64)
        throw new BusinessCommandExecutionError('invalid_result', 'unknown');
      send(res, 200, {
        reference,
        receipt: { id: result.receiptId, status: result.status },
        ...(await sayMessage(publicMessage(result.result), placed, match.page)),
        ...publicScalars(result.result, match.command ? options.commands?.[match.command]?.output : undefined),
      });
    } catch (error) {
      if (error instanceof CommandBodyTooLarge) return tooLarge();
      // Fixed public messages and the field they are about; never the input, never where it landed.
      const failure = businessCommandHttpError(
        error instanceof CommandInputError ? new BusinessCommandExecutionError('invalid_input', 'not_applied', error.field) : error,
      );
      const { outcome: _outcome, ...body } = failure.body;
      send(res, failure.status, body);
    } finally {
      req.off('aborted', abort);
      res.off('close', abort);
    }
  };
  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    assertActive();
    const app = wearing(base, options.look?.());
    // rawHeaders, so a duplicate the convenience map folds still counts.
    const tenantHeaders = new Set(Object.values(headers) as string[]);
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      if (tenantHeaders.has(req.rawHeaders[index].toLowerCase())) {
        res.setHeader('cache-control', 'no-store');
        invalid(res);
        return;
      }
    }
    const page = pageCommandPath(url.pathname);
    if (page) {
      res.setHeader('cache-control', 'no-store');
      await answerPage(req, res, url, page);
      return;
    }
    let branding = baseRecordBranding(app);
    let hostDressed = false;
    if ((req.method === 'GET' || req.method === 'HEAD') && options.branding) {
      try {
        const resolved = await options.branding(req, url);
        if (
          resolved &&
          !resolved.private &&
          resolved.value.identity.app === app.id &&
          resolved.value.identity.tenant ===
            (recordBrandingSpec(app) ? brandingTenant(req, app, url) : (getTenantHostIntent(req)?.tenant ?? null))
        ) {
          branding = resolved;
          hostDressed = true;
        }
      } catch {
        /* A public read that fails supplies only the base. */
      }
      /* No host named a tenant, but the link carries its intake address: the form wears that tenant's published look.
         Only the form's own read — the sign-in page and the landing are dressed only when the host names the tenant. */
      const via = url.searchParams.get('via');
      const formId = publicFormPath(url.pathname)?.id;
      if (!hostDressed && via && formId !== undefined && options.placedBranding) {
        try {
          const placed = await options.placedBranding(via, formId);
          if (placed && !placed.private && placed.value.identity.app === app.id) branding = placed;
        } catch {
          /* An address that cannot be placed leaves the App's own name. */
        }
      }
      assertActive();
    }
    /* A tenant's saved look dresses the page and never decides whether it is served: a presentation that cannot be
       worn leaves the App's own, as a read that failed does above (a field report: a saved name closed every form). */
    let visible: typeof app;
    try {
      visible = withRecordBranding(app, branding);
    } catch {
      branding = baseRecordBranding(app);
      visible = withRecordBranding(app, branding);
    }
    /* The logo, with the glyph of an icon it names: the brand row draws the App's mark, and without it a lettered
       square (appBrand.tsx), where the App's signed-in screens and the ordinary host's forms draw the icon. */
    const presentation = {
      app: withIconGlyphs({
        id: visible.id,
        name: visible.name,
        ...(visible.ui.logo ? { logo: visible.ui.logo } : {}),
        ...(visible.ui.theme ? { theme: visible.ui.theme } : {}),
        ...(visible.ui.customThemes ? { customThemes: visible.ui.customThemes } : {}),
      }),
    };
    if (url.pathname === LANDING_PATH) {
      answerLanding(req, res, app, false, branding);
      return;
    }
    const match = publicFormPath(url.pathname)!;
    res.setHeader('cache-control', 'no-store');
    // A wrong key and a missing feature read the same from outside.
    if (!forms.length) {
      send(res, 404, { error: `No such endpoint: ${url.pathname}` });
      return;
    }
    const reading = req.method === 'GET' || req.method === 'HEAD';
    const named = match.id === undefined ? undefined : forms.find(([key]) => key === match.id);
    const files = match.action === 'files';
    const checking = match.action === 'check';
    const soFar = checking && named ? stepsSoFar(named[1], match.step ?? '') : undefined;
    const action = named && !files && !checking ? savedFormAction(named[1], match) : undefined;
    // A saved form's paths are served only on a form that has them; a step check only on a declared step.
    if (match.action !== undefined && !files && !action && !soFar) {
      send(res, 404, { code: 'no_such_form', error: 'No such form.' });
      return;
    }
    // Before any budget is taken, as on the ordinary host.
    if ((!reading || match.action !== undefined) && (req.method !== 'POST' || match.id === undefined)) {
      res.setHeader('allow', match.id === undefined ? 'GET, HEAD' : match.action !== undefined ? 'POST' : 'GET, HEAD, POST');
      send(res, 405, {
        error: files
          ? 'A file is held with POST.'
          : checking
            ? 'A step is checked with POST.'
            : 'A public form takes GET to read it and POST to submit it.',
      });
      return;
    }
    // The list of forms says nothing in its URL; a form's read and a submission say at most its address and its
    // language, each once: the read's address places its choices from a table (tenantPublicChoices.ts), the
    // submission's places the submission, and the language is the visitor's pick, which the client fetches without.
    const keys = [...url.searchParams.keys()];
    if (
      (reading && match.id === undefined ? keys.length > 0 : keys.some((key) => key !== 'via' && key !== 'locale')) ||
      url.searchParams.getAll('via').length > 1 ||
      url.searchParams.getAll('locale').length > 1
    ) {
      invalid(res);
      return;
    }
    /* Where this request lands: the read's choices, the submission and every saved step are placed by this one rule
       (tenantPublicPlacement.ts). This App's mapped host names its tenant, and an address there would name a second:
       refused for the read, the submission and every saved step alike, as a visitor's read and a page's flags are. */
    const placement = tenantPublicPlacement(req, base.id, url.searchParams.get('via') ?? undefined, options.hostAddress);
    if (placement.conflict) {
      invalid(res);
      return;
    }
    if (doorRefusal(req, bound, { writing: !reading })) {
      send(res, 403, { code: 'forbidden', error: 'This form accepts submissions from its own page only.' });
      return;
    }
    const address = clientAddress(req, bound.trustedProxies);
    if (checking) {
      const decision = await publicFormLimiter('check').take(address);
      if (!decision.ok) {
        res.setHeader('retry-after', String(decision.retryAfterSeconds));
        send(res, 429, {
          code: 'rate_limited',
          error: `Too many checks. Try again in ${decision.retryAfterSeconds} seconds.`,
          retryAfter: decision.retryAfterSeconds,
        });
        return;
      }
      const command = options.commands?.[named![1].command.id];
      if (!command || command.version !== named![1].command.version) {
        send(res, 409, { code: 'command_version_mismatch', error: 'This form has changed. Reload the page.' });
        return;
      }
      let body: unknown;
      try {
        body = await commandBody(req);
      } catch {
        send(res, 400, { code: 'invalid_input', error: 'The check could not be read.' });
        return;
      }
      const input = body && typeof body === 'object' ? (body as { input?: unknown }).input : undefined;
      send(res, 200, { problems: checkCommandStep(command, input, soFar!) });
      return;
    }
    const budgets = files ? (['file'] as const) : publicFormBudget(reading, named?.[1], action, req, match.id);
    /* In the ordinary host's order (formRoutes.ts): this client's budgets first, then — on a door that writes — the
       App's human check, and the ceiling every visitor shares only once the request has proved what it can, so a
       tokenless flood from many addresses never spends what a person's submission needs. */
    if (await rateLimited(res, [...budgets], address, 'client')) return;
    /* A key that names no form is answered from this visitor's own budget, before the check and the ceiling every
       visitor shares: a flood of mistyped or invented keys never spends what a person's submission needs. */
    if (match.id !== undefined && !named) {
      send(res, 404, { code: 'no_such_form', error: 'No such form.' });
      return;
    }
    if (!reading && named && (action?.kind === 'submit' || action?.kind === 'step')) {
      /* Said from the length before anything leaves this server: a body the run would refuse never costs a provider's call. */
      const length = Number(req.headers['content-length']);
      const tooLarge = () => {
        /* The rest of the body is left unread, so the connection carries nothing after the answer. */
        res.setHeader('connection', 'close');
        send(res, 413, { code: 'too_large', error: 'This submission is too large.' });
      };
      if (Number.isFinite(length) && length > MAX_COMMAND_BYTES) {
        tooLarge();
        return;
      }
      /* And by reading it: a chunked body says no length, so the envelope is held while it arrives, before the check, and
         for no longer than the hold allows. */
      try {
        const held = await holdCommandBody(req);
        if (held === 'too_large') {
          tooLarge();
          return;
        }
        if (held === 'too_slow') {
          /* A body still arriving at the hold's deadline (BODY_HOLD_MS) is abandoned unread, as one past the envelope is. */
          res.setHeader('connection', 'close');
          send(res, 408, { code: 'too_slow', error: 'This submission took too long to arrive.' });
          return;
        }
      } catch {
        return; // The visitor went away before the body arrived; there is no one to answer.
      }
      /* Asked before the body is parsed or run, on every door that writes: a stock form's submission, a saved form's steps
         and its submit. The same refusal for a missing, wrong, spent or late token, wherever the address points. */
      if (!(await challengeAnsweredBy(options.challenge, req, address))) {
        send(res, 403, { code: 'challenge_failed', error: CHALLENGE_REFUSAL });
        return;
      }
    }
    /* A file held for a form writes too, so it asks the same check, from its header before the body is read: unasked, it
       was the one door a script could fill without answering. A provider's token answers one request: one per file. */
    if (files && named && !(await challengeAnsweredBy(options.challenge, req, address))) {
      send(res, 403, { code: 'challenge_failed', error: CHALLENGE_REFUSAL });
      return;
    }
    if (await rateLimited(res, [...budgets], address, 'all')) return;
    assertActive();
    /* A placement that names no tenant sends the submission to triage. */
    const placing = () => placement.address();
    if (reading && match.id === undefined) {
      send(res, 200, { ...presentation, forms: visitorForms(req, res).forms.map(([key, form]) => presentForm(key, form)) });
      return;
    }
    const found = forms.find(([key]) => key === match.id);
    if (!found) {
      send(res, 404, { code: 'no_such_form', error: 'No such form.' });
      return;
    }
    const [key, form] = found;
    /* A file held for the form's command (commands/stagedFiles.ts), for this visitor by their cookie. A form saved on
       every step, or one this host cannot take, holds none: closed for good, as its submission is. */
    if (files) {
      if (!hold || !submit || isSavedForm(form)) {
        send(res, 403, { code: 'forbidden', error: 'This form is not accepting submissions.' });
        return;
      }
      await holdFile(req, res, key, address, await placing());
      return;
    }
    if (reading) {
      const visitor = visitorForms(req, res);
      const said = visitor.forms.find(([name]) => name === key)?.[1] ?? form;
      const parts = publicFormParts(base, options.components, said, visitor.locale);
      /* The provider's widget the stock form draws: what the browser may be told, and nothing of the verifier's. */
      const widget = options.challenge?.widget;
      const served = presentForm(key, said);
      const chosen = options.choices ? await options.choices(await placing(), key, form, served.input, visitor.locale) : served.input;
      const input = options.asked ? await options.asked(await placing(), key, chosen) : chosen;
      assertActive();
      send(res, 200, {
        ...presentation,
        form: { ...served, input, ...parts, ...(widget ? { challenge: widget } : {}) },
      });
      return;
    }
    // A form this host has no way to take is closed for good, not for a while (formRoutes.ts says the same).
    if (!submit || (isSavedForm(form) && !resume)) {
      send(res, 403, { code: 'forbidden', error: 'This form is not accepting submissions.' });
      return;
    }
    const controller = new AbortController(),
      abort = () => controller.abort();
    req.once('aborted', abort);
    res.once('close', abort);
    if (isSavedForm(form)) {
      try {
        if (req.aborted || res.destroyed) abort();
        // A public submission's writes are the form's, as on the ordinary host: the record history says so.
        const intake: SavedFormIntake = {
          submit: (request, execution) =>
            attributeWrites({ via: 'form' }, () => submit(request, { ...execution, ...visitorLocale(base, req) })),
          resume: (request) => resume!(request),
          ...(options.status ? { status: options.status } : {}),
        };
        const reply = await dispatchIntakeSavedFormHttp({
          req,
          key,
          form: form as SavedForm,
          action: action!,
          intake,
          signal: controller.signal,
          address: await placing(),
          secure: secureRequest(req, bound.trustedProxies),
          client: clientAddress(req, bound.trustedProxies),
          app: base,
          ...(options.linkAccount ? { account: (tenant, kind) => options.linkAccount!(req, tenant, kind) } : {}),
          ...(options.mailForTenant
            ? { mail: (tenant: string) => options.mailForTenant!(tenant) ?? options.mail?.() }
            : options.mail?.()
              ? { mail: options.mail()! }
              : {}),
        });
        assertActive();
        // The submit's thank-you, a public link in it said as the stock form's is.
        const thanked = reply.body as { message?: unknown } | null;
        if (reply.status === 200 && typeof thanked?.message === 'string') {
          const { message: _unsaid, ...rest } = thanked;
          reply.body = { ...rest, ...(await sayMessage({ message: thanked.message }, await placing(), key)) };
        }
        if (reply.cookies?.length)
          res.setHeader(
            'set-cookie',
            reply.cookies.map((cookie) => cookieUnder(basePath, cookie)),
          );
        send(res, reply.status, reply.body);
      } finally {
        req.off('aborted', abort);
        res.off('close', abort);
      }
      return;
    }
    try {
      if (req.aborted || res.destroyed) abort();
      const { input, submission, extra } = parseSubmission(await commandBody(req), ['trap']);
      /* The stock form's decoy, filled: answered as an accepted submission is, and written nowhere (formRoutes.ts). */
      const declared = declaredMessages(options.commands?.[form.command.id]?.output);
      if (typeof extra.trap === 'string' && extra.trap.trim()) {
        countDecoy(form.command.id);
        // Said as a real submission's would be, a public link in it too: a raw reference would mark the decoy.
        send(
          res,
          200,
          decoyReply(undefined, (await sayMessage({ ...(declared[0] ? { message: declared[0] } : {}) }, await placing(), key)).message),
        );
        return;
      }
      const placed = await placing();
      assertActive();
      const result = await attributeWrites({ via: 'form' }, () =>
        submit(
          {
            form: key,
            address: placed,
            input,
            submission,
            // Whose held files the submission may take: this visitor's, by their own cookie.
            ...(readVisitorToken(req, key) ? { visitor: readVisitorToken(req, key) } : {}),
          },
          { signal: controller.signal, ...visitorLocale(base, req) },
        ),
      );
      const reference = (result.result as { reference?: unknown } | null)?.reference;
      // The receipt is durable either way; a handler that returned no
      // reference has left the applicant nothing to quote, which is its bug.
      if (typeof reference !== 'string' || !reference.trim() || reference.length > 64)
        throw new BusinessCommandExecutionError('invalid_result', 'unknown');
      // The handler's own words for its visitor, only where the decoy could have said them (formHttp.ts publicMessage).
      send(res, 200, {
        reference,
        receipt: { id: result.receiptId, status: result.status },
        ...(await sayMessage(publicMessage(result.result, declared), placed, key)),
        ...publicScalars(result.result, options.commands?.[form.command.id]?.output),
      });
    } catch (error) {
      // Fixed public messages and the field they are about; never the input, never where it landed.
      const failure = businessCommandHttpError(
        error instanceof CommandInputError ? new BusinessCommandExecutionError('invalid_input', 'not_applied', error.field) : error,
      );
      const { outcome: _outcome, ...body } = failure.body;
      send(res, failure.status, body);
    } finally {
      req.off('aborted', abort);
      res.off('close', abort);
    }
  };
}

/* A visitor's `ctx.locale`: the language their request names (`?locale=`), else their pick, else their browser where
   the App ships more than one catalog (readerLocale.ts). */
function visitorLocale(app: AppDef, req: IncomingMessage): { locale?: string } {
  const locale = requestLocale(app, { visitor: true, req, asked: askedLocale(req) });
  return locale ? { locale } : {};
}
