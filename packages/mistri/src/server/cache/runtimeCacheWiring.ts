/**
 * Auto-wiring of a shared non-memory `CacheStore` (Valkey/Redis) across
 * Mistri's distributed runtime subsystems:
 *
 * - Cross-instance agent SSE stream fan-out (`configureAgentStreamTransport`)
 * - Cross-pod read-your-write replica stickiness (`configureReplicaStickiness`)
 * - Cross-replica tenant quota cache & invalidation (`configureTenantQuotaCache`)
 *
 * When no cache is configured, or when the cache is purely in-process (`kind === 'memory'`),
 * all three subsystems stay in their zero-overhead in-process defaults.
 */
import { scopedCache, type CacheStore } from '@mistriwork/engine/adapters/cache/cacheStore.js';
import { configureReplicaStickiness, type ReplicaStickinessStore } from '@mistriwork/engine/adapters/replicas.js';
import { configureAgentStreamTransport, type AgentStreamEnvelope, type AgentStreamTransport } from '../agents/agentStream.js';
import { configureTenantQuotaCache, type TenantQuotaCacheBackend } from '../tenant/tenantQuotas.js';

const MAX_STREAM_PAYLOAD_BYTES = 262_144;
const STREAM_CHANNEL = 'events';

export interface RuntimeCacheWiringOptions {
  /** Optional deployment, app, or suite namespace inserted into cache key/channel prefixes. */
  readonly namespace?: string;
}

export interface DistributedRuntimeWiring {
  /** True when a non-memory `CacheStore` was wired into distributed runtime stores. */
  readonly active: boolean;
  /** Which subsystems were wired to the shared cache. */
  readonly wired: Readonly<{
    readonly agentStream: boolean;
    readonly replicaStickiness: boolean;
    readonly tenantQuotas: boolean;
  }>;
  /** Restore in-process defaults and release Pub/Sub subscriptions cleanly. Safe to call repeatedly. */
  readonly dispose: () => void;
}

let activeGeneration = 0;
let activeAgentStreamUnsub: (() => void) | null = null;

function releaseActiveAgentStream(): void {
  if (!activeAgentStreamUnsub) return;
  try {
    activeAgentStreamUnsub();
  } catch {
    // Ignore teardown failures from replaced transports.
  }
  activeAgentStreamUnsub = null;
}

function resetAllToDefaults(): void {
  releaseActiveAgentStream();
  configureAgentStreamTransport(null);
  configureReplicaStickiness(null);
  configureTenantQuotaCache(null);
}

function parseStreamMessage(raw: string): {
  readonly origin: string;
  readonly sessionId: string;
  readonly ownerId?: string;
  readonly envelope: AgentStreamEnvelope;
} | null {
  if (raw.length > MAX_STREAM_PAYLOAD_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as {
    origin?: unknown;
    sessionId?: unknown;
    ownerId?: unknown;
    envelope?: unknown;
  };
  if (
    typeof record.origin !== 'string' ||
    typeof record.sessionId !== 'string' ||
    !record.envelope ||
    typeof record.envelope !== 'object'
  ) {
    return null;
  }
  const env = record.envelope as Partial<AgentStreamEnvelope>;
  if (
    typeof env.seq !== 'number' ||
    typeof env.sessionId !== 'string' ||
    typeof env.timestamp !== 'number' ||
    typeof env.event !== 'string' ||
    !env.data ||
    typeof env.data !== 'object'
  ) {
    return null;
  }
  return {
    origin: record.origin,
    sessionId: record.sessionId,
    ...(typeof record.ownerId === 'string' ? { ownerId: record.ownerId } : {}),
    envelope: env as AgentStreamEnvelope,
  };
}

/**
 * Adapt a non-memory `CacheStore` (Valkey/Redis) into Mistri's distributed
 * agent stream transport, read-replica stickiness store, and tenant quota cache.
 *
 * Returns a handle whose `dispose()` restores purely in-process defaults cleanly
 * on server shutdown or at the end of a test.
 */
export function wireDistributedRuntimeStores(cache: CacheStore | undefined, options?: RuntimeCacheWiringOptions): DistributedRuntimeWiring {
  activeGeneration += 1;
  const generation = activeGeneration;
  releaseActiveAgentStream();

  if (!cache || cache.kind === 'memory') {
    resetAllToDefaults();
    return Object.freeze({
      active: false,
      wired: Object.freeze({
        agentStream: false,
        replicaStickiness: false,
        tenantQuotas: false,
      }),
      dispose: () => {},
    });
  }

  const ns = options?.namespace?.trim();
  const nsSuffix = ns ? `${ns}:` : '';

  const replicaScoped = scopedCache(cache, `mistri:replica:${nsSuffix}`);
  const replicaBackend: ReplicaStickinessStore & { readonly delete: (key: string) => Promise<void> } = Object.freeze({
    get: (key: string) => replicaScoped.get(key),
    set: (key: string, value: string, ttlMs: number) => replicaScoped.set(key, value, ttlMs),
    delete: (key: string) => replicaScoped.delete(key),
  });
  configureReplicaStickiness(replicaBackend);

  const quotaScoped = scopedCache(cache, `mistri:quota:${nsSuffix}`);
  const quotaBackend: TenantQuotaCacheBackend & { readonly del: (key: string) => Promise<void> } = Object.freeze({
    get: (key: string) => quotaScoped.get(key),
    set: (key: string, value: string, ttlMs: number) => quotaScoped.set(key, value, ttlMs),
    delete: (key: string) => quotaScoped.delete(key),
    del: (key: string) => quotaScoped.delete(key),
  });
  configureTenantQuotaCache(quotaBackend);

  let wiredAgentStream = false;
  if (cache.publish && cache.subscribe) {
    const streamScoped = scopedCache(cache, `mistri:agent-stream:${nsSuffix}`);
    const transport: AgentStreamTransport = {
      async publish(message) {
        let serialized: string;
        try {
          serialized = JSON.stringify(message);
        } catch {
          return;
        }
        if (Buffer.byteLength(serialized, 'utf8') > MAX_STREAM_PAYLOAD_BYTES) return;
        try {
          await streamScoped.publish!(STREAM_CHANNEL, serialized);
        } catch {
          // Transport fanout failures must never disrupt local SSE delivery.
        }
      },
      subscribe(onMessage) {
        return streamScoped.subscribe!(STREAM_CHANNEL, (raw) => {
          const decoded = parseStreamMessage(raw);
          if (decoded) onMessage(decoded);
        });
      },
    };
    activeAgentStreamUnsub = configureAgentStreamTransport(transport);
    wiredAgentStream = true;
  } else {
    configureAgentStreamTransport(null);
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (generation !== activeGeneration) return;
    resetAllToDefaults();
  };

  return Object.freeze({
    active: true,
    wired: Object.freeze({
      agentStream: wiredAgentStream,
      replicaStickiness: true,
      tenantQuotas: true,
    }),
    dispose,
  });
}
