/** Private App MCP session: newline-delimited JSON-RPC over stdio-shaped
 * streams, with the framing rules of the database server's `mcp/protocol.ts`
 * but none of its tools — no SQL, table or connection selection reaches here.
 * Served by `mistri app-mcp` (stdio) and `…/$mcp` (appMcpHttp.ts); trusted
 * composition supplies the credential, the App, its logical schema and owner engines.
 * Every discovery and every call goes through an owner, which observes the
 * credential natively each time; the session keeps no roles or scope, and
 * neither a session nor a request id is ever authentication. */
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { AppDef } from '../../shared/appModel.js';
import { primaryKey, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { BusinessCommandRegistry } from '../commands/businessCommands.js';
import type { checkApiCommandCatalog } from './apiCommandCatalog.js';
import { checkApiReadCatalog } from './apiReadCatalog.js';
import { previewApiMcpReadTools } from './apiMcpReadTools.js';
import { createApiMcpReadArguments } from './apiMcpReadArguments.js';
import { projectApiMcpCommandTools, type ApiMcpCommandBinding } from './apiMcpCommandTools.js';
import { withApiWrites } from './apiGenericWrites.js';
import { resolveAutoApi } from './apiAutoExposure.js';
import { createApiReadKeyCodec } from './apiReadKey.js';
import { ApiReadFailure } from './apiReadFailure.js';
import { checkChosenAsk, type ApiChosenAsk } from './apiChosen.js';
import { ApiCommandRequestError } from './apiCommandHeaders.js';
import type { ApiCommandRoute } from './apiCommandRoute.js';
import { readApiApp } from './appApiValidation.js';
/* An agent's reads are the MCP door's for the read audit, whichever owner answers them. */
import { withReadRoute } from '../readAudit.js';
import { ApiCommandUnauthenticated, type createSqliteApiCommandOwner } from './sqliteApiCommandOwner.js';
import type { createSqliteApiReadOwner } from './sqliteApiReadOwner.js';
import type { createPostgresApiReadOwner } from './postgresApiReadOwner.js';
import type { createPostgresApiCommandOwner } from './postgresApiCommandOwner.js';
import type { createTenantApiOwner } from './tenantApiReadOwner.js';

const VERSIONS = ['2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28'];
type Id = string | number;
type Answer = Readonly<{ status: number; body: string }>;
type Listing = Readonly<{ tools: true }>;
type Request = Listing | Readonly<{ operationId: string; key: string } | { operationId: string; query: string }>;
type Deliver = (credential: string, request: Request, signal: AbortSignal, write: (answer: Answer) => void) => Promise<void>;
/** A command call as the transport would hand it to an owner's own `map`. */
type CommandCall = Readonly<{
  kind: ApiMcpCommandBinding['kind'];
  route: ApiCommandRoute;
  headers: Readonly<{ expectedVersion?: number; idempotencyKey?: string }>;
  body: unknown;
  /** The call's own picks for the App's `choose` (apiChosen.ts), by name; the mapper judges them again. */
  chosen?: ApiChosenAsk;
}>;
type CommandDeliver = (
  credential: string,
  request: Listing | CommandCall,
  signal: AbortSignal,
  write: (answer: Answer) => void,
) => Promise<void>;
type Json = Record<string, unknown>;

/** SQLite: buffered handle, consumed (natively re-observed) and written on
 * one stack; a cancelled or unwritten handle is discarded. */
export function sqliteAppMcpReads(reader: Awaited<ReturnType<typeof createSqliteApiReadOwner>>): Deliver {
  return (credential, request, signal, write) =>
    withReadRoute('mcp', async () => {
      const handle =
        'tools' in request
          ? await reader.readTools(credential, signal)
          : 'key' in request
            ? await reader.readItem(credential, request.operationId, request.key, signal)
            : await reader.readList(credential, request.operationId, request.query, signal);
      try {
        if (signal.aborted) return;
        write(reader.consumeResult(handle));
      } finally {
        reader.discardResult(handle);
      }
    });
}

/** PostgreSQL: the answer is written inside the owner's native handoff. */
export function postgresAppMcpReads(reader: Awaited<ReturnType<typeof createPostgresApiReadOwner>>): Deliver {
  return (credential, request, signal, write) =>
    withReadRoute('mcp', async () => {
      const send = (answer: Answer) => write(answer);
      await ('tools' in request
        ? reader.readTools(credential, send, signal)
        : 'key' in request
          ? reader.readItem(credential, request.operationId, request.key, send, signal)
          : reader.readList(credential, request.operationId, request.query, send, signal));
    });
}

/** SQLite command owner (api-v1): its own mapper builds the envelope, as for
 * HTTP; the answer is consumed and written on one stack. */
export function sqliteAppMcpCommands(owner: Awaited<ReturnType<typeof createSqliteApiCommandOwner>>): CommandDeliver {
  /* A command's own reads of an audited resource come by the same door as the transport (server/readAudit.ts). */
  return (credential, request, signal, write) =>
    withReadRoute('mcp', async () => {
      const handle =
        'tools' in request
          ? await owner.readTools(credential, signal)
          : request.kind === 'prepare'
            ? await owner.prepare(credential, owner.map(request.route, request.headers, request.body, request.chosen), signal)
            : request.kind === 'recover'
              ? await owner.recover(credential, owner.map(request.route, request.headers, request.body, request.chosen), signal)
              : await owner.execute(credential, owner.map(request.route, request.headers, request.body, request.chosen), signal, 'mcp');
      try {
        if (signal.aborted) return;
        write(owner.consumeResult(handle));
      } finally {
        owner.discardResult(handle);
      }
    });
}

/** PostgreSQL command owner (api-v1): written inside the native handoff. */
export function postgresAppMcpCommands(owner: Awaited<ReturnType<typeof createPostgresApiCommandOwner>>): CommandDeliver {
  /* A command's own reads of an audited resource come by the same door as the transport (server/readAudit.ts). */
  return (credential, request, signal, write) =>
    withReadRoute('mcp', async () => {
      const send = (answer: Answer) => write(answer);
      if ('tools' in request) {
        await owner.readTools(credential, send, signal);
        return;
      }
      const envelope = owner.map(request.route, request.headers, request.body, request.chosen);
      await (request.kind === 'prepare'
        ? owner.prepare(credential, envelope, send, signal)
        : request.kind === 'recover'
          ? owner.recover(credential, envelope, send, signal)
          : owner.execute(credential, envelope, send, signal, 'mcp'));
    });
}

/** A tenant App's one owner, for reads and commands alike: it hands its
 * answer over through `send`, after its own final token check, on either
 * engine (SQLite on its stack, PostgreSQL inside the native handoff). */
export function tenantAppMcpReads(owner: Omit<Awaited<ReturnType<typeof createTenantApiOwner>>, 'serviceLive'>): Deliver {
  return (credential, request, signal, write) =>
    withReadRoute('mcp', async () => {
      if (signal.aborted) return;
      const send = (answer: Answer) => {
        if (signal.aborted) throw new Error('cancelled');
        write(answer);
      };
      await ('tools' in request
        ? owner.readTools(credential, send, signal)
        : 'key' in request
          ? owner.readItem(credential, request.operationId, request.key, send, signal)
          : owner.readList(credential, request.operationId, request.query, send, signal));
    });
}

export function tenantAppMcpCommands(owner: Omit<Awaited<ReturnType<typeof createTenantApiOwner>>, 'serviceLive'>): CommandDeliver {
  /* A command's own reads of an audited resource come by the same door as the transport (server/readAudit.ts). */
  return (credential, request, signal, write) =>
    withReadRoute('mcp', async () => {
      if (signal.aborted) return;
      const send = (answer: Answer) => {
        if (signal.aborted) throw new Error('cancelled');
        write(answer);
      };
      if ('tools' in request) {
        await owner.readTools(credential, send, signal);
        return;
      }
      const envelope = owner.map(request.route, request.headers, request.body, request.chosen);
      await (request.kind === 'prepare'
        ? owner.prepare(credential, envelope, send, signal)
        : request.kind === 'recover'
          ? owner.recover(credential, envelope, send, signal)
          : owner.execute(credential, envelope, send, signal, 'mcp'));
    });
}

interface AppMcpSessionStaticOptions {
  version: string;
  app: AppDef;
  schema: DatabaseSchema;
  integers: 'decimal-string' | 'number';
  deliver: Deliver;
  /** A command-exposing App: its registry and evidence for routing, and the
   * command owner, which also answers discovery for reads and commands alike. */
  commands?: { registry: BusinessCommandRegistry; evidence: Parameters<typeof checkApiCommandCatalog>[4]; deliver: CommandDeliver };
  /** A tenant App: its catalogs from trusted composition (its tenant API
   * owner's routing), which the ordinary checks refuse. Routing only. */
  tenant?: Readonly<{ reads: ReturnType<typeof checkApiReadCatalog>; commands?: ReturnType<typeof checkApiCommandCatalog> }>;
}

export interface AppMcpRouting {
  readonly app: AppDef;
  readonly readApp: ReturnType<typeof readApiApp>;
  readonly catalog: ReturnType<typeof checkApiReadCatalog>;
  readonly reads: ReadonlyMap<string, string>;
  readonly runs: ReadonlyMap<string, ApiMcpCommandBinding>;
  readonly operationByReadTool: ReadonlyMap<string, ReturnType<typeof checkApiReadCatalog>['operations'][number]>;
  readonly toolNameByOperationId: ReadonlyMap<string, string>;
  decoder(operationId: string): ReturnType<typeof createApiMcpReadArguments>;
  keyCodec(resource: string): ReturnType<typeof createApiReadKeyCodec>;
}

/** Credential-free routing projection built once per App MCP endpoint and reused across stateless HTTP POSTs. */
export function prepareAppMcpRouting(
  options: Pick<AppMcpSessionStaticOptions, 'app' | 'schema' | 'integers' | 'commands' | 'tenant'>,
): AppMcpRouting {
  const { app: rawApp, schema, integers, commands, tenant } = options;
  if (!rawApp.api) throw new Error('The App MCP session is unavailable.');
  const app = tenant
    ? rawApp
    : resolveAutoApi(rawApp, schema, {
        ...(commands ? { commands: commands.registry, evidence: commands.evidence } : {}),
      });
  const api = app.api!,
    readApp = readApiApp(app);
  // Routing only: every tool name this catalog could list, to what it runs.
  // The owner still authorizes each call, so a hidden name is simply refused.
  const catalog = tenant?.reads ?? checkApiReadCatalog(readApp.api!, readApp, schema);
  const reads = new Map(
    previewApiMcpReadTools(
      readApp,
      schema,
      { integers },
      { operations: catalog.operations.map((operation) => operation.id), roles: [...api.roles] },
      'preview',
      tenant?.reads,
    ).bindings.map((binding) => [binding.name, binding.operationId]),
  );
  // A single-source owner lists the App's generic writes beside its commands (withApiWrites), so routing projects
  // the same served App; a tenant or policy catalog comes from composition with its writes already in it.
  const served = !commands
    ? undefined
    : tenant?.commands
      ? { app, registry: commands.registry }
      : withApiWrites(app, schema, commands.registry);
  const runs = new Map(
    commands && served
      ? projectApiMcpCommandTools(
          served.app,
          schema,
          served.registry!,
          commands.evidence,
          { integers },
          { operations: served.app.api!.commands.map((exposure) => `command:${exposure.command.id}`), roles: [...api.roles] },
          tenant?.commands,
        ).bindings.map((binding) => [binding.name, binding])
      : [],
  );
  const decoders = new Map<string, ReturnType<typeof createApiMcpReadArguments>>();
  const decoder = (operationId: string) => {
    let codec = decoders.get(operationId);
    if (!codec) {
      codec = createApiMcpReadArguments(readApp, schema, operationId, { integers }, tenant?.reads);
      decoders.set(operationId, codec);
    }
    return codec;
  };
  const keyCodecs = new Map<string, ReturnType<typeof createApiReadKeyCodec>>();
  const keyCodec = (resource: string) => {
    let codec = keyCodecs.get(resource);
    if (!codec) {
      const table = schema.tables.find((value) => value.id === resource);
      if (!table) throw new Error('The App MCP session is unavailable.');
      const key = primaryKey(table);
      codec = createApiReadKeyCodec({ resource, primaryKey: key, fields: key }, schema, { integers });
      keyCodecs.set(resource, codec);
    }
    return codec;
  };
  const operationByReadTool = new Map(catalog.operations.map((op) => [op.id, op]));
  const toolNameByOperationId = new Map<string, string>();
  for (const [toolName, opId] of reads) toolNameByOperationId.set(opId, toolName);
  return Object.freeze({ app, readApp, catalog, reads, runs, operationByReadTool, toolNameByOperationId, decoder, keyCodec });
}

interface AppMcpDispatchOptions extends AppMcpSessionStaticOptions {
  output: { write(chunk: string): unknown };
  credential: string;
  /** Optional precomputed credential-free routing from `prepareAppMcpRouting`. */
  routing?: AppMcpRouting;
  /** Told when an owner refuses the credential itself, so an HTTP transport
   * can answer 401 rather than a tool result. */
  unauthenticated?: () => void;
  /** Over HTTP, the handshake is the client's first request and the one an
   * MCP client expects a 401 on: `initialize` and `ping` first ask the owner
   * whether the token observes, and answer nothing when it does not. */
  verifyHandshake?: boolean;
}

function buildAppMcpDispatcher(options: AppMcpDispatchOptions) {
  const { output, credential, app: rawApp, schema, deliver, commands } = options;
  const refusedToken = (error: unknown) => {
    const refused = (error instanceof ApiReadFailure && error.code === 'unauthenticated') || error instanceof ApiCommandUnauthenticated;
    if (refused) options.unauthenticated?.();
    return refused;
  };
  const refusedAnswer = (answer: Answer) => {
    if (answer.status === 401) options.unauthenticated?.();
  };
  if (!rawApp.api || typeof credential !== 'string' || typeof deliver !== 'function')
    throw new Error('The App MCP session is unavailable.');
  const { app, catalog, reads, runs, operationByReadTool, toolNameByOperationId, decoder, keyCodec } =
    options.routing ?? prepareAppMcpRouting(options);
  const api = app.api!;

  // stdout is the protocol: one JSON message per line, nothing else.
  const line = (id: Id | null, member: 'result' | 'error', json: string) =>
    output.write(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"${member}":${json}}\n`);
  const reply = (id: Id, value: unknown) => line(id, 'result', JSON.stringify(value));
  const fail = (id: Id | null, code: number, message: string) => line(id, 'error', JSON.stringify({ code, message }));
  const refused = (id: Id, text: string) => reply(id, { content: [{ type: 'text', text }], isError: true });
  const mismatch = (id: Id) => refused(id, 'The arguments do not match this tool.');
  // The owner's serialized body, wrapped as text without parsing it again.
  const answered = (id: Id, answer: Answer) => {
    const ok = answer.status === 200;
    line(
      id,
      'result',
      `{"content":[{"type":"text","text":${JSON.stringify(answer.body)}}],` +
        `${ok ? `"structuredContent":${answer.body},` : ''}"isError":${!ok}}`,
    );
  };

  // Requests run in arrival order, one at a time, as in the database server.
  let running: { id: Id; controller: AbortController } | undefined;
  const waiting = new Set<Id>(),
    withdrawn = new Set<Id>();
  const cancel = (id: unknown) => {
    if (running && running.id === id) running.controller.abort();
    else if ((typeof id === 'string' || typeof id === 'number') && waiting.has(id)) withdrawn.add(id);
  };

  const readCall = async (id: Id, operationId: string, args: unknown, signal: AbortSignal) => {
    let request: Request;
    try {
      request = decoder(operationId).decode(args ?? {}, new Date());
    } catch (error) {
      // A choice the call got wrong (a name the App lacks, a key its table cannot hold, one a question needs and the call
      // left out) is named, not "the arguments do not match": the agent can fix it (apiChosen.ts).
      if (error instanceof ApiReadFailure && error.detail !== undefined)
        return refused(id, JSON.stringify({ error: { code: error.code.replace('_', '-'), message: error.detail } }));
      return mismatch(id);
    }
    let written = false;
    try {
      await deliver(credential, request, signal, (answer) => {
        // A cancelled call answers nothing; the owner discards its result.
        if (signal.aborted) throw new Error('cancelled');
        written = true;
        refusedAnswer(answer);
        answered(id, answer);
      });
    } catch (error) {
      if (written || signal.aborted) return;
      refusedToken(error);
      return refused(id, JSON.stringify({ error: { code: error instanceof ApiReadFailure ? error.code : 'temporarily_unavailable' } }));
    }
    if (!written && !signal.aborted) refused(id, JSON.stringify({ error: { code: 'temporarily_unavailable' } }));
  };

  /* A command tool's arguments, checked for shape here and nowhere trusted:
     the owner's own mapper and executor remain the authority for the key,
     the revision, the input and the idempotency key. */
  const commandCall = async (id: Id, binding: ApiMcpCommandBinding, args: unknown, signal: AbortSignal) => {
    const value = args && typeof args === 'object' && !Array.isArray(args) ? (args as Json) : undefined;
    const wanted =
      binding.kind === 'prepare'
        ? ['key']
        : binding.kind === 'one'
          ? ['key', 'version', 'idempotencyKey', 'input']
          : binding.kind === 'many'
            ? ['targets', 'idempotencyKey', 'input']
            : binding.kind === 'create'
              ? ['idempotencyKey', 'input']
              : ['idempotencyKey'];
    // An App that declares `choose` lets a run tool carry its picks beside its arguments, as an optional `chosen` object.
    const picks = !!app.choose && ['one', 'many', 'create'].includes(binding.kind) && !!value && Object.hasOwn(value, 'chosen');
    if (
      !value ||
      Object.keys(value).length !== wanted.length + (picks ? 1 : 0) ||
      wanted.some((name) => !Object.hasOwn(value, name)) ||
      (binding.kind !== 'prepare' && typeof value.idempotencyKey !== 'string')
    )
      return mismatch(id);
    const base = { appId: app.id, version: api.version, command: binding.command, commandVersion: binding.version };
    // A name the App lacks or a key its table cannot hold is the caller's, named so the agent can fix it.
    let chosen: ApiChosenAsk | undefined;
    if (picks) {
      try {
        const said = value.chosen;
        if (!said || typeof said !== 'object' || Array.isArray(said))
          throw new ApiReadFailure('chosen_invalid', 'chosen must be an object keyed by choice name, each a row key.');
        chosen = checkChosenAsk(app, schema, said as Json);
      } catch (error) {
        if (error instanceof ApiReadFailure && error.detail !== undefined)
          return refused(id, JSON.stringify({ error: { code: 'chosen_invalid', message: error.detail } }));
        return mismatch(id);
      }
    }
    let call: CommandCall;
    if (binding.kind === 'prepare') {
      let rawKey: string;
      try {
        rawKey = keyCodec(binding.resource).encode(value.key);
      } catch {
        return mismatch(id);
      }
      call = {
        kind: 'prepare',
        route: Object.freeze({ kind: 'prepare', method: 'GET', ...base, resource: binding.resource, rawKey }),
        headers: {},
        body: undefined,
      };
    } else if (binding.kind === 'one') {
      if (typeof value.idempotencyKey !== 'string') return mismatch(id);
      if (typeof value.version !== 'number') return mismatch(id);
      let rawKey: string;
      try {
        rawKey = keyCodec(binding.resource).encode(value.key);
      } catch {
        return mismatch(id);
      }
      call = {
        kind: 'one',
        route: Object.freeze({ kind: 'one', method: 'POST', ...base, resource: binding.resource, rawKey }),
        headers: { expectedVersion: value.version, idempotencyKey: value.idempotencyKey },
        body: value.input,
      };
    } else if (binding.kind === 'create') {
      // As the HTTP route carries a form's command: the many-route, its body the input alone, no record named.
      call = {
        kind: 'many',
        route: Object.freeze({ kind: 'many', method: 'POST', ...base, resource: binding.resource }),
        headers: { idempotencyKey: value.idempotencyKey as string },
        body: value.input,
      };
    } else if (binding.kind === 'many') {
      if (typeof value.idempotencyKey !== 'string') return mismatch(id);
      call = {
        kind: 'many',
        route: Object.freeze({ kind: 'many', method: 'POST', ...base, resource: binding.resource }),
        headers: { idempotencyKey: value.idempotencyKey },
        body: { targets: value.targets, input: value.input },
      };
    } else {
      if (typeof value.idempotencyKey !== 'string') return mismatch(id);
      call = {
        kind: 'recover',
        route: Object.freeze({ kind: 'recover', method: 'GET', ...base, idempotencyKey: value.idempotencyKey }),
        headers: {},
        body: undefined,
      };
    }
    if (chosen && Object.keys(chosen).length) call = { ...call, chosen };
    let written = false;
    try {
      await commands!.deliver(credential, call, signal, (answer) => {
        if (signal.aborted) throw new Error('cancelled');
        written = true;
        refusedAnswer(answer);
        answered(id, answer);
      });
    } catch (error) {
      if (written || signal.aborted) return;
      // Refused before the owner had the request: nothing ran, so no outcome is claimed.
      if (error instanceof ApiCommandRequestError) return refused(id, JSON.stringify({ error: { code: error.code } }));
      if (refusedToken(error)) return refused(id, JSON.stringify({ error: { code: 'unauthenticated' } }));
      // The owner may have had it: its outcome cannot be denied.
      return refused(id, JSON.stringify({ error: { code: 'temporarily_unavailable', outcome: 'unknown' } }));
    }
    if (!written && !signal.aborted) refused(id, JSON.stringify({ error: { code: 'temporarily_unavailable', outcome: 'unknown' } }));
  };

  const call = async (id: Id, params: Json, signal: AbortSignal) => {
    const name = typeof params.name === 'string' ? params.name : undefined;
    const operationId = name ? reads.get(name) : undefined;
    if (operationId) return readCall(id, operationId, params.arguments, signal);
    const binding = name ? runs.get(name) : undefined;
    if (binding) return commandCall(id, binding, params.arguments, signal);
    return refused(id, 'No such tool.');
  };

  /* Build authorized MCP resources & prompts from a fresh owner tool listing, so
     resources/list, resources/templates/list, resources/read, and prompts/* never
     bypass the token's live grants or expose ungranted resources. */
  const observeAuthorizedToolNames = async (signal: AbortSignal): Promise<Set<string> | undefined> => {
    let names: Set<string> | undefined;
    await (commands ? commands.deliver : deliver)(credential, { tools: true }, signal, (answer) => {
      refusedAnswer(answer);
      if (answer.status !== 200) return;
      try {
        const parsed = JSON.parse(answer.body) as { tools?: Array<{ name?: unknown }> };
        names = new Set(
          Array.isArray(parsed.tools) ? parsed.tools.map((t) => (typeof t?.name === 'string' ? t.name : '')).filter(Boolean) : [],
        );
      } catch {
        names = undefined;
      }
    }).catch((error) => refusedToken(error));
    return names;
  };

  const authorizedPrompts = () => {
    const skills = Object.values(app.assistant?.skills ?? {}).filter((s) => !s.roles || s.roles.length === 0);
    return skills.map((skill) => ({
      name: skill.id,
      title: skill.label,
      description: skill.description,
      instructions: skill.instructions,
    }));
  };

  const appCapabilities = () => ({
    tools: {},
    resources: {},
    ...(authorizedPrompts().length > 0 ? { prompts: {} } : {}),
  });

  const serverDescriptor = (protocolVersion: string) => ({
    protocolVersion,
    capabilities: appCapabilities(),
    serverInfo: { name: 'mistri-app', version: options.version },
    instructions: `${app.name} through its App API. Each tool and resource reads${commands ? ' or runs' : ''} what this token may, checked again on every call.`,
  });

  const dispatch = async (message: Json) => {
    const id = message.id,
      method = message.method;
    const params = message.params && typeof message.params === 'object' && !Array.isArray(message.params) ? (message.params as Json) : {};
    // Notifications get no reply, including the one that ends the handshake.
    if (id === undefined || id === null) return;
    if (typeof id !== 'string' && typeof id !== 'number') return fail(null, -32600, 'The request id is not valid.');
    try {
      if (options.verifyHandshake && (method === 'initialize' || method === 'server/discover' || method === 'ping')) {
        let observed = false;
        await (commands ? commands.deliver : deliver)(credential, { tools: true }, new AbortController().signal, (answer) => {
          refusedAnswer(answer);
          observed = answer.status === 200;
        }).catch((error) => refusedToken(error));
        if (!observed) return fail(id, -32603, 'The App API is unavailable to this credential.');
      }
      if (method === 'server/discover') {
        return reply(id, serverDescriptor(VERSIONS[VERSIONS.length - 1]!));
      }
      if (method === 'initialize') {
        const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        return reply(id, serverDescriptor(VERSIONS.includes(asked) ? asked : VERSIONS[VERSIONS.length - 1]!));
      }
      if (method === 'ping') return reply(id, {});
      if (method === 'tools/list') {
        let written = false;
        // A command-exposing App lists through its command owner, whose one
        // fresh observation holds the token's read and command operations.
        await (commands ? commands.deliver : deliver)(credential, { tools: true }, new AbortController().signal, (answer) => {
          refusedAnswer(answer);
          // Only a listing is a result; a refusal is reported below.
          if (answer.status !== 200) return;
          written = true;
          line(id, 'result', answer.body);
        }).catch((error) => refusedToken(error));
        if (!written) fail(id, -32603, 'The tools are unavailable to this credential.');
        return;
      }
      if (method === 'resources/list') {
        const allowed = await observeAuthorizedToolNames(new AbortController().signal);
        if (!allowed) return fail(id, -32603, 'The resources are unavailable to this credential.');
        const resources: Array<Record<string, unknown>> = [];
        for (const op of catalog.operations) {
          const toolName = toolNameByOperationId.get(op.id);
          if (!toolName || !allowed.has(toolName)) continue;
          if (op.kind === 'list') {
            resources.push({
              uri: `mistri://${encodeURIComponent(app.id)}/resources/${encodeURIComponent(op.resource)}`,
              name: op.resource,
              title: `${app.name}: ${op.resource} list`,
              description: `List exposed ${op.resource} records from ${app.name}.`,
              mimeType: 'application/json',
            });
          } else if (op.kind === 'view') {
            const viewId = op.id.slice(5);
            resources.push({
              uri: `mistri://${encodeURIComponent(app.id)}/views/${encodeURIComponent(viewId)}`,
              name: viewId,
              title: `${app.name}: ${app.views[viewId]?.label ?? viewId}`,
              description: `Read exposed view "${viewId}" from ${app.name}.`,
              mimeType: 'application/json',
            });
          }
        }
        return reply(id, { resources });
      }
      if (method === 'resources/templates/list') {
        const allowed = await observeAuthorizedToolNames(new AbortController().signal);
        if (!allowed) return fail(id, -32603, 'The resource templates are unavailable to this credential.');
        const resourceTemplates: Array<Record<string, unknown>> = [];
        for (const op of catalog.operations) {
          if (op.kind !== 'item') continue;
          const toolName = toolNameByOperationId.get(op.id);
          if (!toolName || !allowed.has(toolName)) continue;
          resourceTemplates.push({
            uriTemplate: `mistri://${encodeURIComponent(app.id)}/resources/${encodeURIComponent(op.resource)}/{key}`,
            name: op.resource,
            title: `${app.name}: ${op.resource} record`,
            description: `Read one ${op.resource} record by key from ${app.name}.`,
            mimeType: 'application/json',
          });
        }
        return reply(id, { resourceTemplates });
      }
      if (method === 'resources/read') {
        const uri = typeof params.uri === 'string' ? params.uri : '';
        const prefix = `mistri://${encodeURIComponent(app.id)}/`;
        if (!uri.startsWith(prefix)) return fail(id, -32002, 'Unknown resource URI.');
        const rest = uri.slice(prefix.length).split('/');
        let request: Request | undefined;
        if (rest[0] === 'views' && rest.length === 2) {
          const viewId = decodeURIComponent(rest[1]!);
          const opId = `view:${viewId}`;
          if (operationByReadTool.has(opId)) request = { operationId: opId, query: '' };
        } else if (rest[0] === 'resources' && rest.length === 2) {
          const resource = decodeURIComponent(rest[1]!);
          const opId = `list:${resource}`;
          if (operationByReadTool.has(opId)) request = { operationId: opId, query: '' };
        } else if (rest[0] === 'resources' && rest.length === 3) {
          const resource = decodeURIComponent(rest[1]!);
          const key = decodeURIComponent(rest[2]!);
          const opId = `item:${resource}`;
          if (operationByReadTool.has(opId)) request = { operationId: opId, key };
        }
        if (!request) return fail(id, -32002, 'Resource not found.');
        let written = false;
        const ac = new AbortController();
        try {
          await deliver(credential, request, ac.signal, (answer) => {
            written = true;
            refusedAnswer(answer);
            if (answer.status !== 200) {
              fail(id, answer.status === 404 ? -32002 : -32603, 'The resource could not be read.');
              return;
            }
            reply(id, { contents: [{ uri, mimeType: 'application/json', text: answer.body }] });
          });
        } catch (error) {
          if (written) return;
          refusedToken(error);
          return fail(id, -32603, 'The resource could not be read.');
        }
        if (!written) fail(id, -32603, 'The resource could not be read.');
        return;
      }
      if (method === 'prompts/list') {
        const allowed = await observeAuthorizedToolNames(new AbortController().signal);
        if (!allowed) return fail(id, -32603, 'The prompts are unavailable to this credential.');
        return reply(id, {
          prompts: authorizedPrompts().map(({ name, title, description }) => ({ name, title, description })),
        });
      }
      if (method === 'prompts/get') {
        const allowed = await observeAuthorizedToolNames(new AbortController().signal);
        if (!allowed) return fail(id, -32603, 'The prompts are unavailable to this credential.');
        const promptName = typeof params.name === 'string' ? params.name : '';
        const found = authorizedPrompts().find((p) => p.name === promptName);
        if (!found) return fail(id, -32602, `Unknown prompt: ${promptName}`);
        return reply(id, {
          description: found.description,
          messages: [{ role: 'user', content: { type: 'text', text: found.instructions } }],
        });
      }
      if (method === 'tools/call') {
        waiting.delete(id);
        const controller = new AbortController();
        if (withdrawn.delete(id)) controller.abort();
        running = { id, controller };
        try {
          await call(id, params, controller.signal);
        } finally {
          running = undefined;
        }
        return;
      }
      return fail(id, -32601, 'No such method.');
    } catch {
      return fail(id, -32603, 'The request could not be completed.');
    }
  };

  return { dispatch, fail, cancel, waiting };
}

/** Dispatch a single pre-parsed JSON-RPC message directly (used by stateless HTTP MCP without Readable/readline framing). */
export async function dispatchAppMcpMessage(options: AppMcpDispatchOptions, message: Json): Promise<void> {
  const { dispatch } = buildAppMcpDispatcher(options);
  if (message.method === 'notifications/cancelled') return;
  await dispatch(message);
}

export function createAppMcpSession(options: AppMcpDispatchOptions & { input: Readable }) {
  const { input } = options;
  const { dispatch, fail, cancel, waiting } = buildAppMcpDispatcher(options);
  let chain: Promise<unknown> = Promise.resolve();
  const reader = createInterface({ input });
  reader.on('line', (text) => {
    if (!text.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      fail(null, -32700, 'That line is not JSON.');
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      fail(null, -32600, 'That is not a JSON-RPC message.');
      return;
    }
    const value = message as Json;
    // A cancel is read out of turn: the call it names is running or waiting.
    if (value.method === 'notifications/cancelled') {
      cancel((value.params as Json | undefined)?.requestId);
      return;
    }
    if (value.method === 'tools/call' && (typeof value.id === 'string' || typeof value.id === 'number')) waiting.add(value.id);
    chain = chain.catch(() => {}).then(() => dispatch(value));
  });
  // Input closing ends the questions, not the answers: drain, then finish.
  const done = new Promise<void>((resolve) =>
    reader.on('close', () => {
      void chain.catch(() => {}).then(() => resolve());
    }),
  );
  return Object.freeze({ done });
}
