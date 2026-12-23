/** A typed fetch client for an App's API, written from the document `--export openapi` prints. A pure function of
 * that document: the same one gives the same bytes (everything is sorted by name, nothing is dated), and the file
 * it returns imports nothing, so it runs wherever `fetch`, `URL` and `URLSearchParams` do. The document is the only
 * input on purpose: the client can never describe an operation the exported contract does not, and `compare-openapi`
 * on two documents is also a statement about the two clients. */

type Json = Record<string, unknown>;
type Schema = Json | boolean | undefined;

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const DOCUMENTS = ['app-api', 'app-api-reads'];
const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The exported document, or the one-line reason it is not one. */
function checkAppApiDocument(document: unknown): Json {
  if (!isObject(document) || typeof document.openapi !== 'string' || !isObject(document.paths)) {
    throw new Error('not an OpenAPI document; give the file `mistri --export openapi` wrote.');
  }
  if (typeof document['x-mistri-document'] !== 'string' || !DOCUMENTS.includes(document['x-mistri-document'])) {
    throw new Error('not an App API document made by mistri; export one with `mistri --app <dir> --export openapi`.');
  }
  return document;
}

/** mistri hex-encodes the part of a name that is the App's own (`read_6c6973743a6974656d` is `read_list:item`). */
function unhex(text: string): string {
  const parts = text.split('_');
  const last = parts[parts.length - 1];
  if (parts.length < 2 || !/^(?:[0-9a-f]{2})+$/.test(last)) return text;
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(last.match(/../g)!, (h) => parseInt(h, 16)));
    return `${parts.slice(0, -1).join('_')}_${decoded}`;
  } catch {
    return text;
  }
}
const words = (text: string) =>
  unhex(text)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
const camel = (text: string) => {
  const w = words(text).map((x) => x.toLowerCase());
  const name = w.map((x, i) => (i ? x[0].toUpperCase() + x.slice(1) : x)).join('');
  return /^[a-z]/.test(name) ? name : `op${name[0]?.toUpperCase() ?? ''}${name.slice(1)}`;
};
const pascal = (text: string) => {
  const name = camel(text);
  return name[0].toUpperCase() + name.slice(1);
};
/** A name nothing else has: later claimants get a number, in the order they were sorted. */
function uniqueNames(keys: string[], make: (key: string) => string): Map<string, string> {
  const taken = new Set<string>(),
    out = new Map<string, string>();
  for (const key of [...keys].sort(byText)) {
    const base = make(key);
    let name = base,
      n = 2;
    while (taken.has(name)) name = `${base}${n++}`;
    taken.add(name);
    out.set(key, name);
  }
  return out;
}

const literal = (value: unknown) => JSON.stringify(value) ?? 'unknown';

function toType(schema: Schema, names: Map<string, string>, pad: string): string {
  if (schema === true || schema === undefined) return 'unknown';
  if (schema === false) return 'never';
  if (typeof schema.$ref === 'string') {
    const name = names.get(schema.$ref.replace('#/components/schemas/', ''));
    return name ?? 'unknown';
  }
  if ('const' in schema) return literal(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map(literal).join(' | ') || 'never';
  const union = (list: unknown, glue: string) => (list as Schema[]).map((s) => `(${toType(s, names, pad)})`).join(glue);
  const parts: string[] = [];
  const type = schema.type;
  if (Array.isArray(type))
    parts.push(
      type.map((t) => toType({ ...schema, type: t, anyOf: undefined, oneOf: undefined, allOf: undefined }, names, pad)).join(' | '),
    );
  else if (type === 'string') parts.push('string');
  else if (type === 'number' || type === 'integer') parts.push('number');
  else if (type === 'boolean') parts.push('boolean');
  else if (type === 'null') parts.push('null');
  else if (type === 'array') parts.push(`Array<${toType(schema.items as Schema, names, pad)}>`);
  else if (type === 'object' || isObject(schema.properties) || isObject(schema.additionalProperties))
    parts.push(objectType(schema, names, pad));
  if (Array.isArray(schema.allOf) && schema.allOf.length) parts.push(union(schema.allOf, ' & '));
  const either = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined;
  if (either?.length) parts.push(union(either, ' | '));
  if (!parts.length) return 'unknown';
  return parts.length === 1 ? parts[0] : parts.map((p) => `(${p})`).join(' & ');
}

function objectType(schema: Json, names: Map<string, string>, pad: string): string {
  const properties = isObject(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const inner = `${pad}  `;
  const lines = Object.keys(properties)
    .sort(byText)
    .map(
      (key) =>
        `${inner}${/^[A-Za-z_$][\w$]*$/.test(key) ? key : literal(key)}${required.has(key) ? '' : '?'}: ${toType(properties[key] as Schema, names, inner)};`,
    );
  const extra = schema.additionalProperties;
  if (isObject(extra) || extra === true) lines.push(`${inner}[key: string]: ${isObject(extra) ? toType(extra, names, inner) : 'unknown'};`);
  return lines.length ? `{\n${lines.join('\n')}\n${pad}}` : 'Record<string, never>';
}

type Param = { key: string; wire: string; where: 'path' | 'query' | 'header'; required: boolean; type: string };
type Operation = {
  method: string;
  path: string;
  id: string;
  summary?: string;
  params: Param[];
  body?: { type: string; required: boolean };
  result: string;
  isEventStream?: boolean;
};

const SSE_PREAMBLE = `export type AppStreamEvent = {
  readonly id?: string;
  readonly event: string;
  readonly data: unknown;
  readonly rawData: string;
};

type StreamWire = Wire & { signal?: AbortSignal; reconnectMs?: number };

function createStreamTransport(options: ClientOptions) {
  const base = options.baseUrl.replace(/\\/+$/, '');
  return async function* stream(wire: StreamWire): AsyncGenerator<AppStreamEvent, void, void> {
    const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    let lastId = typeof wire.headers['Last-Event-ID'] === 'string' ? wire.headers['Last-Event-ID'] : undefined;
    const baseDelay = Math.max(100, wire.reconnectMs ?? 1500);
    const pause = () =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          wire.signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, baseDelay);
        wire.signal?.addEventListener('abort', done, { once: true });
      });
    // Once it has connected, a stream lost on the way (a dropped network, a server on its way back) is opened again
    // from its last event, as one the server closed is. A first connection that fails is thrown.
    let opened = false;
    const again = () => opened && wire.reconnectMs !== 0 && !wire.signal?.aborted;
    for (;;) {
      if (wire.signal?.aborted) return;
      const url = new URL(base + wire.path);
      for (const [name, value] of Object.entries(wire.query)) {
        if (value === undefined || value === null) continue;
        url.searchParams.set(name, Array.isArray(value) ? value.join(',') : String(value));
      }
      const token = typeof options.token === 'function' ? await options.token() : options.token;
      const headers: Record<string, string> = { accept: 'text/event-stream', authorization: \`Bearer \${token}\` };
      for (const [name, value] of Object.entries(wire.headers)) if (value !== undefined && value !== null) headers[name] = String(value);
      if (lastId) headers['Last-Event-ID'] = lastId;
      let response: Response;
      try {
        response = await fetcher(url, { method: wire.method, headers, signal: wire.signal });
      } catch (error) {
        if (!again()) throw error;
        await pause();
        continue;
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        if (response.status >= 500 && again()) {
          await pause();
          continue;
        }
        let parsed: unknown = undefined;
        if (text) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = text;
          }
        }
        throw new ApiError(response.status, parsed);
      }
      if (!response.body) return;
      opened = true;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let eventName = 'message';
      let eventId: string | undefined;
      let dataLines: string[] = [];
      try {
        for (;;) {
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            chunk = await reader.read();
          } catch (error) {
            if (!again()) throw error;
            break;
          }
          const { done, value } = chunk;
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf('\\n')) !== -1) {
            const line = buffer.slice(0, nl).replace(/\\r$/, '');
            buffer = buffer.slice(nl + 1);
            if (line === '') {
              if (dataLines.length > 0) {
                const rawData = dataLines.join('\\n');
                let parsed: unknown = rawData;
                try {
                  parsed = JSON.parse(rawData);
                } catch {
                  parsed = rawData;
                }
                if (eventId !== undefined) lastId = eventId;
                yield { ...(eventId !== undefined ? { id: eventId } : {}), event: eventName, data: parsed, rawData };
              }
              eventName = 'message';
              eventId = undefined;
              dataLines = [];
              continue;
            }
            if (line.startsWith(':')) continue;
            const colon = line.indexOf(':');
            const field = colon === -1 ? line : line.slice(0, colon);
            const val = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
            if (field === 'event') eventName = val || 'message';
            else if (field === 'id') eventId = val;
            else if (field === 'data') dataLines.push(val);
          }
        }
      } finally {
        // A caller that stops reading (a break in its loop) closes the connection, not only its hold on it.
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      if (wire.signal?.aborted || wire.reconnectMs === 0) return;
      await pause();
    }
  };
}
`;

const PREAMBLE = `/** The App API's client, generated by \`mistri api client\` from its exported OpenAPI document. Do not edit it:
 * export the document again and generate it again. It imports nothing and uses only fetch, URL and URLSearchParams,
 * so it runs in a browser, Node 20+, Deno and Workers. */

export type ApiToken = string | (() => string | Promise<string>);

export type ClientOptions = {
  /** The server's origin and, under it, the App's API path: the document's \`servers\` entry. */
  baseUrl: string;
  /** A token from \`mistri api-token issue\`, or a function returning one. */
  token: ApiToken;
  fetch?: typeof globalThis.fetch;
};

/** The problem details a refusal carries (RFC 9457), where the App's API sends them. */
export type ApiProblem = {
  type: string;
  title: string;
  status: number;
  code: string;
  field?: string;
  outcome?: 'not_applied' | 'unknown';
  [key: string]: unknown;
};

/** A response outside 2xx: \`problem\` is set when the body is the App's problem details (403, 409, 410, 422 and the
 * rest), \`body\` is whatever was parsed either way. */
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly problem: ApiProblem | undefined;
  constructor(status: number, body: unknown) {
    const problem = isProblem(body) ? body : undefined;
    super(problem ? \`\${status} \${problem.code}: \${problem.title}\` : \`The API answered \${status}.\`);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    this.problem = problem;
  }
}

function isProblem(body: unknown): body is ApiProblem {
  return (
    !!body &&
    typeof body === 'object' &&
    typeof (body as ApiProblem).type === 'string' &&
    typeof (body as ApiProblem).code === 'string' &&
    typeof (body as ApiProblem).title === 'string'
  );
}

// A path parameter: one value, or a composite key in simple style with explode=true, column=value pairs joined by
// literal commas with each value encoded once, as the document describes it.
function segment(value: unknown): string {
  if (value !== null && typeof value === 'object')
    return Object.entries(value as Record<string, unknown>)
      .map(([column, part]) => column + '=' + encodeURIComponent(String(part)))
      .join(',');
  return encodeURIComponent(String(value));
}

type Wire = { method: string; path: string; query: Record<string, unknown>; headers: Record<string, unknown>; body?: unknown };

function createTransport(options: ClientOptions) {
  const base = options.baseUrl.replace(/\\/+$/, '');
  return async function send<T>(wire: Wire): Promise<T> {
    const url = new URL(base + wire.path);
    for (const [name, value] of Object.entries(wire.query)) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(name, Array.isArray(value) ? value.join(',') : String(value));
    }
    const token = typeof options.token === 'function' ? await options.token() : options.token;
    const headers: Record<string, string> = { accept: 'application/json', authorization: \`Bearer \${token}\` };
    for (const [name, value] of Object.entries(wire.headers)) if (value !== undefined && value !== null) headers[name] = String(value);
    const init: RequestInit = { method: wire.method, headers };
    if (wire.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(wire.body);
    }
    const response = await (options.fetch ?? globalThis.fetch.bind(globalThis))(url, init);
    const text = await response.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!response.ok) throw new ApiError(response.status, parsed);
    return parsed as T;
  };
}
`;

function collect(document: Json, names: Map<string, string>): Operation[] {
  const paths = document.paths as Json;
  const raw: { method: string; path: string; op: Json; id: string }[] = [];
  for (const path of Object.keys(paths).sort(byText)) {
    const entry = paths[path];
    if (!isObject(entry)) continue;
    for (const method of METHODS) {
      const op = entry[method];
      if (isObject(op)) raw.push({ method, path, op, id: typeof op.operationId === 'string' ? op.operationId : `${method} ${path}` });
    }
  }
  const functionNames = uniqueNames(
    raw.map((r) => r.id),
    camel,
  );
  return raw.map(({ method, path, op, id }) => {
    const declared = (Array.isArray(op.parameters) ? op.parameters : []).filter(isObject);
    const keys = uniqueNames(
      declared.map((p) => `${p.in}:${p.name}`),
      (key) => camel(key.slice(key.indexOf(':') + 1)) || 'param',
    );
    if ([...keys.values()].includes('body')) for (const [k, v] of keys) if (v === 'body') keys.set(k, 'bodyParam');
    const params: Param[] = declared
      .filter((p) => ['path', 'query', 'header'].includes(String(p.in)))
      .map((p) => ({
        key: keys.get(`${p.in}:${p.name}`)!,
        wire: String(p.name),
        where: p.in as Param['where'],
        required: p.required === true || p.in === 'path',
        type: toType(p.schema as Schema, names, '  '),
      }))
      .sort((a, b) => byText(a.where + a.key, b.where + b.key));
    const content = isObject(op.requestBody) && isObject(op.requestBody.content) ? op.requestBody.content['application/json'] : undefined;
    const responses = isObject(op.responses) ? op.responses : {};
    const ok = Object.keys(responses)
      .filter((code) => /^2\d\d$/.test(code))
      .sort(byText)[0];
    const okMedia =
      ok && isObject(responses[ok]) && isObject((responses[ok] as Json).content) ? ((responses[ok] as Json).content as Json) : undefined;
    const okContent = okMedia?.['application/json'];
    const isEventStream = !okContent && isObject(okMedia?.['text/event-stream']);
    return {
      method,
      path,
      id: functionNames.get(id)!,
      summary: typeof op.summary === 'string' ? op.summary : undefined,
      params,
      body: isObject(content)
        ? { type: toType(content.schema as Schema, names, '  '), required: (op.requestBody as Json).required === true }
        : undefined,
      result: isEventStream ? 'AppStreamEvent' : isObject(okContent) ? toType(okContent.schema as Schema, names, '  ') : 'void',
      ...(isEventStream ? { isEventStream: true } : {}),
    };
  });
}

/** Summary of an exported App API document's operations, shared by the fetch client and React Query hooks generators. */
export interface AnalyzedApiOperation {
  readonly id: string;
  readonly method: string;
  readonly path: string;
  readonly summary?: string;
  readonly hasArgs: boolean;
  readonly argsOptional: boolean;
  readonly result: string;
  readonly isEventStream?: boolean;
}

/** Validate an exported App API document and extract its sorted operations using the client generator's exact naming rules. */
export function analyzeAppApiDocument(input: unknown): {
  readonly title: string;
  readonly servers?: string;
  readonly operations: readonly AnalyzedApiOperation[];
} {
  const document = checkAppApiDocument(input);
  const components = isObject(document.components) && isObject(document.components.schemas) ? document.components.schemas : {};
  const typeNames = uniqueNames(Object.keys(components), pascal);
  for (const [key, name] of typeNames)
    if (['ApiError', 'ApiProblem', 'ApiToken', 'AppStreamEvent', 'ClientOptions', 'Client'].includes(name))
      typeNames.set(key, `${name}Schema`);
  const info = isObject(document.info) ? document.info : {};
  const title = typeof info.title === 'string' ? info.title.replace(/\*\//g, '* /').replace(/\s+/g, ' ') : 'App';
  const servers =
    Array.isArray(document.servers) && isObject(document.servers[0]) && typeof document.servers[0].url === 'string'
      ? document.servers[0].url
      : undefined;
  const operations = [...collect(document, typeNames)]
    .sort((a, b) => byText(a.id, b.id))
    .map((op) => {
      const hasArgs = op.params.length > 0 || op.body !== undefined || Boolean(op.isEventStream);
      const argsOptional = hasArgs && !op.params.some((p) => p.required) && !op.body?.required;
      return {
        id: op.id,
        method: op.method,
        path: op.path,
        ...(op.summary ? { summary: op.summary } : {}),
        hasArgs,
        argsOptional,
        result: op.result,
        ...(op.isEventStream ? { isEventStream: true } : {}),
      };
    });
  return { title, ...(servers ? { servers } : {}), operations };
}

/** The client's source for one exported App API document; throws a one-line message when it is not one. */
export function renderApiClient(input: unknown): string {
  const document = checkAppApiDocument(input);
  const components = isObject(document.components) && isObject(document.components.schemas) ? document.components.schemas : {};
  const typeNames = uniqueNames(Object.keys(components), pascal);
  // The names a hand-written client of the same file would not clash with.
  for (const [key, name] of typeNames)
    if (['ApiError', 'ApiProblem', 'ApiToken', 'AppStreamEvent', 'ClientOptions', 'Client'].includes(name))
      typeNames.set(key, `${name}Schema`);
  const operations = collect(document, typeNames);
  const hasStreams = operations.some((op) => op.isEventStream);
  const out = [PREAMBLE, ...(hasStreams ? [SSE_PREAMBLE] : [])];
  for (const key of Object.keys(components).sort(byText)) {
    const schema = components[key] as Schema;
    const body = toType(schema, typeNames, '');
    out.push(`export type ${typeNames.get(key)} = ${body};\n`);
  }
  const info = isObject(document.info) ? document.info : {};
  const title = typeof info.title === 'string' ? info.title.replace(/\*\//g, '* /').replace(/\s+/g, ' ') : 'App';
  const servers =
    Array.isArray(document.servers) && isObject(document.servers[0]) && typeof document.servers[0].url === 'string'
      ? document.servers[0].url
      : undefined;
  out.push(
    `/** The ${title} API${servers ? `, served under \`${servers.replace(/\*\//g, '')}\`` : ''}. */\nexport function createClient(options: ClientOptions) {\n  const send = createTransport(options);${hasStreams ? '\n  const stream = createStreamTransport(options);' : ''}\n  return {`,
  );
  for (const op of [...operations].sort((a, b) => byText(a.id, b.id))) {
    const fields = [
      ...op.params.map((p) => `${p.key}${p.required ? '' : '?'}: ${p.type}`),
      ...(op.body ? [`body${op.body.required ? '' : '?'}: ${op.body.type}`] : []),
      ...(op.isEventStream ? ['signal?: AbortSignal', 'reconnectMs?: number'] : []),
    ];
    const optional = fields.length > 0 && !op.params.some((p) => p.required) && !op.body?.required;
    const arg = fields.length ? `args${optional ? '?' : ''}: { ${fields.join('; ')} }` : '';
    const pick = (where: Param['where']) => {
      const list = op.params.filter((p) => p.where === where);
      return `{ ${list.map((p) => `${literal(p.wire)}: args${optional ? '?' : ''}.${p.key}`).join(', ')} }`;
    };
    // The path lands inside a template literal in the client, so its own text is escaped: a document is data, and a
    // backtick or `${` in it must stay text rather than end the literal or run as code. Every `$` is escaped, since a
    // placeholder may split it from its brace.
    const inTemplate = (text: string) => text.replace(/[\\`$]/g, (m) => `\\${m}`);
    const path = op.path
      .split(/(\{[^}]+\})/)
      .map((piece) => {
        const name = /^\{([^}]+)\}$/.exec(piece)?.[1];
        const p = name === undefined ? undefined : op.params.find((x) => x.where === 'path' && x.wire === name);
        return p ? `\${segment(args.${p.key})}` : inTemplate(piece);
      })
      .join('');
    const doc = op.summary
      ? `    /** ${op.summary.replace(/\*\//g, '* /')} (${op.method.toUpperCase()} ${op.path.replace(/\*\//g, '')}) */\n`
      : '';
    if (op.isEventStream) {
      out.push(
        `${doc}    ${op.id}: (${arg}): AsyncIterable<AppStreamEvent> =>\n      stream({ method: ${literal(op.method.toUpperCase())}, path: \`${path}\`, query: ${pick('query')}, headers: ${pick('header')}, signal: args${optional ? '?' : ''}.signal, reconnectMs: args${optional ? '?' : ''}.reconnectMs }),`,
      );
    } else {
      out.push(
        `${doc}    ${op.id}: (${arg}): Promise<${op.result}> =>\n      send<${op.result}>({ method: ${literal(op.method.toUpperCase())}, path: \`${path}\`, query: ${pick('query')}, headers: ${pick('header')}${op.body ? `, body: args${optional ? '?' : ''}.body` : ''} }),`,
      );
    }
  }
  out.push('  };\n}\n\nexport type Client = ReturnType<typeof createClient>;\n');
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}
