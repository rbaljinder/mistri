/**
 * Atomic App API `$batch` endpoint (`POST /api/apps/{app}/v{n}/$batch`, Epic 2.3):
 * - Accepts 1..50 ordered `create`, `update`, `delete`, or `command` operations
 * - Executes all operations inside a single database transaction with one `Idempotency-Key`
 * - Rolls back the entire batch on any validation, row-policy, trigger, or `If-Match` refusal
 * - Emits OpenAPI 3.1 path schema for typed `client.batch(...)` codegen
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readBounded } from '@mistriwork/engine/server/http/reply.js';

const API_BATCH_MAX_OPS = 50;
const API_BATCH_MAX_BYTES = 1024 * 1024;
const ALLOWED_OPS = new Set(['create', 'update', 'delete', 'command']);

interface ApiBatchOperation {
  readonly id?: string;
  readonly op: 'create' | 'update' | 'delete' | 'command';
  readonly resource?: string;
  readonly command?: string;
  readonly target?: Readonly<Record<string, string | number>>;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly ifMatch?: string;
}

interface ApiBatchOperationResult {
  readonly index: number;
  readonly id: string;
  readonly op: ApiBatchOperation['op'];
  readonly status: number;
  readonly data?: unknown;
}

interface ApiBatchSuccessResponse {
  readonly ok: true;
  readonly replayed?: boolean;
  readonly idempotencyKey?: string;
  readonly results: readonly ApiBatchOperationResult[];
}

interface ApiBatchFailureResponse {
  readonly ok: false;
  readonly status: number;
  readonly code: string;
  readonly error: string;
  readonly failedIndex?: number;
  readonly failedId?: string;
}

type ApiBatchResponse = ApiBatchSuccessResponse | ApiBatchFailureResponse;

/** Error thrown inside a batch step to roll back the entire atomic transaction with an HTTP status/code. */
export class ApiBatchStepError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiBatchStepError';
  }
}

/** Optional receipt store for single `Idempotency-Key` replay across the entire atomic `$batch`. */
interface ApiBatchReceiptStore {
  get(key: string): Promise<{ readonly fingerprint: string; readonly response: ApiBatchSuccessResponse } | undefined>;
  set(key: string, entry: { readonly fingerprint: string; readonly response: ApiBatchSuccessResponse }): Promise<void>;
}

/** In-memory idempotency receipt store (for single-process hosts and tests). */
export function createMemoryBatchReceiptStore(): ApiBatchReceiptStore {
  const map = new Map<string, { readonly fingerprint: string; readonly response: ApiBatchSuccessResponse }>();
  return {
    async get(key) {
      return map.get(key);
    },
    async set(key, entry) {
      map.set(key, entry);
    },
  };
}

/** Validate and normalize an incoming `$batch` request payload (1..50 ordered ops). */
export function parseApiBatchBody(raw: unknown): readonly ApiBatchOperation[] | ApiBatchFailureResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, status: 400, code: 'invalid_batch', error: 'Batch body must be a JSON object with an "operations" array.' };
  }
  const ops = (raw as { operations?: unknown }).operations;
  if (!Array.isArray(ops) || ops.length === 0) {
    return { ok: false, status: 400, code: 'invalid_batch', error: 'Batch "operations" must be a non-empty array.' };
  }
  if (ops.length > API_BATCH_MAX_OPS) {
    return {
      ok: false,
      status: 400,
      code: 'batch_too_large',
      error: `Batch accepts at most ${API_BATCH_MAX_OPS} operations (received ${ops.length}).`,
    };
  }
  const normalized: ApiBatchOperation[] = [];
  for (let i = 0; i < ops.length; i++) {
    const item = ops[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, status: 400, code: 'invalid_operation', error: `Operation at index ${i} must be an object.`, failedIndex: i };
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.op !== 'string' || !ALLOWED_OPS.has(rec.op)) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_operation',
        error: `Operation at index ${i} must specify op: "create" | "update" | "delete" | "command".`,
        failedIndex: i,
      };
    }
    const op = rec.op as ApiBatchOperation['op'];
    if (op === 'command') {
      if (typeof rec.command !== 'string' || !rec.command.trim()) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_operation',
          error: `Command operation at index ${i} requires "command".`,
          failedIndex: i,
        };
      }
    } else if (typeof rec.resource !== 'string' || !rec.resource.trim()) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_operation',
        error: `Operation "${op}" at index ${i} requires "resource".`,
        failedIndex: i,
      };
    }
    if ((op === 'update' || op === 'delete') && (!rec.target || typeof rec.target !== 'object' || Array.isArray(rec.target))) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_operation',
        error: `Operation "${op}" at index ${i} requires "target".`,
        failedIndex: i,
      };
    }
    normalized.push(
      Object.freeze({
        ...(typeof rec.id === 'string' && rec.id.trim() ? { id: rec.id.trim() } : {}),
        op,
        ...(typeof rec.resource === 'string' ? { resource: rec.resource.trim() } : {}),
        ...(typeof rec.command === 'string' ? { command: rec.command.trim() } : {}),
        ...(rec.target && typeof rec.target === 'object' ? { target: rec.target as Readonly<Record<string, string | number>> } : {}),
        ...(rec.input && typeof rec.input === 'object' ? { input: rec.input as Readonly<Record<string, unknown>> } : {}),
        ...(typeof rec.ifMatch === 'string' ? { ifMatch: rec.ifMatch } : {}),
      }),
    );
  }
  return Object.freeze(normalized);
}

/**
 * Execute an ordered batch of operations atomically inside `inTransaction`.
 * Any step throwing rolls back the transaction cleanly and reports `failedIndex` and `failedId`.
 */
export async function executeApiBatch<Tx>(options: {
  readonly operations: readonly ApiBatchOperation[];
  readonly idempotencyKey?: string;
  readonly receipts?: ApiBatchReceiptStore;
  readonly inTransaction: <T>(work: (tx: Tx) => Promise<T>) => Promise<T>;
  readonly executeOp: (tx: Tx, op: ApiBatchOperation, index: number) => Promise<{ readonly status?: number; readonly data?: unknown }>;
}): Promise<ApiBatchResponse> {
  const key = options.idempotencyKey?.trim();
  const fingerprint = createHash('sha256').update(JSON.stringify(options.operations)).digest('hex');

  if (key && options.receipts) {
    const existing = await options.receipts.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return {
          ok: false,
          status: 409,
          code: 'idempotency_conflict',
          error: `Idempotency-Key "${key}" was already used with a different batch payload.`,
        };
      }
      return Object.freeze({ ...existing.response, replayed: true });
    }
  }

  let currentIndex = 0;
  let currentId = 'op-0';
  try {
    const results = await options.inTransaction(async (tx) => {
      const out: ApiBatchOperationResult[] = [];
      for (let i = 0; i < options.operations.length; i++) {
        const op = options.operations[i]!;
        currentIndex = i;
        currentId = op.id ?? `op-${i}`;
        const stepRes = await options.executeOp(tx, op, i);
        out.push(
          Object.freeze({
            index: i,
            id: currentId,
            op: op.op,
            status: stepRes.status ?? (op.op === 'create' ? 201 : op.op === 'delete' ? 204 : 200),
            ...(stepRes.data !== undefined ? { data: stepRes.data } : {}),
          }),
        );
      }
      return Object.freeze(out);
    });
    const response: ApiBatchSuccessResponse = Object.freeze({
      ok: true,
      ...(key ? { idempotencyKey: key } : {}),
      results,
    });
    if (key && options.receipts) {
      await options.receipts.set(key, { fingerprint, response });
    }
    return response;
  } catch (error) {
    if (error instanceof ApiBatchStepError) {
      return {
        ok: false,
        status: error.status,
        code: error.code,
        error: error.message,
        failedIndex: currentIndex,
        failedId: currentId,
      };
    }
    return {
      ok: false,
      status: 422,
      code: 'batch_aborted',
      error: error instanceof Error ? error.message : String(error),
      failedIndex: currentIndex,
      failedId: currentId,
    };
  }
}

/** HTTP adapter for `POST /api/apps/{app}/v{n}/$batch`. */
export async function handleApiBatchHttp<Tx>(
  req: IncomingMessage,
  res: ServerResponse,
  options: {
    readonly receipts?: ApiBatchReceiptStore;
    readonly inTransaction: <T>(work: (tx: Tx) => Promise<T>) => Promise<T>;
    readonly executeOp: (tx: Tx, op: ApiBatchOperation, index: number) => Promise<{ readonly status?: number; readonly data?: unknown }>;
  },
): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'POST' });
    res.end(JSON.stringify({ ok: false, code: 'method_not_allowed', error: '$batch requires POST.' }));
    return;
  }
  let rawJson: unknown;
  try {
    const raw = await readBounded(req, API_BATCH_MAX_BYTES);
    if (!raw) throw new Error('Body exceeded size limit');
    rawJson = JSON.parse(raw.toString('utf8'));
  } catch {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, code: 'invalid_json', error: 'Could not parse JSON request body.' }));
    return;
  }
  const parsed = parseApiBatchBody(rawJson);
  if (!Array.isArray(parsed)) {
    const failure = parsed as ApiBatchFailureResponse;
    res.writeHead(failure.status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(failure));
    return;
  }
  const idempotencyHeader = req.headers['idempotency-key'];
  const idempotencyKey = typeof idempotencyHeader === 'string' ? idempotencyHeader : undefined;
  const result = await executeApiBatch({
    operations: parsed,
    idempotencyKey,
    receipts: options.receipts,
    inTransaction: options.inTransaction,
    executeOp: options.executeOp,
  });
  res.writeHead(result.ok ? 200 : result.status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(result));
}

/** OpenAPI 3.1 PathItem describing `POST /$batch` for App API documents and client codegen. */
export function apiBatchOpenApiPath(): Record<string, unknown> {
  return {
    post: {
      operationId: 'batch',
      summary: 'Execute up to 50 create/update/delete/command operations atomically inside one database transaction.',
      parameters: [
        {
          name: 'Idempotency-Key',
          in: 'header',
          required: false,
          schema: { type: 'string' },
        },
      ],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['operations'],
              properties: {
                operations: {
                  type: 'array',
                  minItems: 1,
                  maxItems: API_BATCH_MAX_OPS,
                  items: {
                    type: 'object',
                    required: ['op'],
                    properties: {
                      id: { type: 'string' },
                      op: { type: 'string', enum: ['create', 'update', 'delete', 'command'] },
                      resource: { type: 'string' },
                      command: { type: 'string' },
                      target: { type: 'object', additionalProperties: true },
                      input: { type: 'object', additionalProperties: true },
                      ifMatch: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      responses: {
        '200': {
          description: 'Atomic batch committed.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['ok', 'results'],
                properties: {
                  ok: { type: 'boolean' },
                  replayed: { type: 'boolean' },
                  idempotencyKey: { type: 'string' },
                  results: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['index', 'id', 'op', 'status'],
                      properties: {
                        index: { type: 'integer' },
                        id: { type: 'string' },
                        op: { type: 'string' },
                        status: { type: 'integer' },
                        data: {},
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}
