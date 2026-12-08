/**
 * Multi-replica single-use realtime WebSocket handshake passes, crash-safe AES-256-GCM
 * encrypted disk spool, and barge-in spoken transcript truncation (`@mistriwork/mistri/agents`).
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/* ---------- Multi-replica single-use realtime WebSocket handshake ---------- */

const MIN_SECRET_LENGTH = 24;

function assertSecret(secret: string, label: string): void {
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`${label} must be at least ${MIN_SECRET_LENGTH} characters long.`);
  }
}

function hmacHex(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface RealtimePassClaims {
  readonly passId: string;
  readonly subject: string;
  readonly tenantId?: string;
  readonly scope?: readonly string[];
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface IssueRealtimePassOptions {
  readonly secret: string;
  readonly subject: string;
  readonly tenantId?: string;
  readonly scope?: readonly string[];
  /** Lifetime in milliseconds (default 30_000, clamped 1_000..300_000). */
  readonly ttlMs?: number;
  readonly nowMs?: number;
  readonly passId?: string;
}

export interface IssuedRealtimePass {
  readonly passId: string;
  readonly token: string;
  readonly expiresAt: number;
  readonly claims: RealtimePassClaims;
}

/** Issue a short-lived HMAC-SHA256 signed WebSocket handshake pass. */
export function issueRealtimePass(options: IssueRealtimePassOptions): IssuedRealtimePass {
  assertSecret(options.secret, 'issueRealtimePass secret');
  if (!options.subject?.trim()) throw new Error('issueRealtimePass: subject is required.');
  const now = options.nowMs ?? Date.now();
  const ttlMs = Math.max(1_000, Math.min(300_000, Math.floor(options.ttlMs ?? 30_000)));
  const passId = options.passId ?? randomBytes(16).toString('hex');
  const claims: RealtimePassClaims = {
    passId,
    subject: options.subject,
    ...(options.tenantId ? { tenantId: options.tenantId } : {}),
    ...(options.scope ? { scope: [...options.scope] } : {}),
    issuedAt: now,
    expiresAt: now + ttlMs,
  };
  const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sig = hmacHex(options.secret, `realtime-pass.v1.${encoded}`);
  return {
    passId,
    token: `${encoded}.${sig}`,
    expiresAt: claims.expiresAt,
    claims,
  };
}

/** Atomic single-use pass consumption store (implement backed by Redis/Postgres for multi-replica deployments). */
export interface RealtimePassStore {
  /** Atomically mark `passId` consumed until `expiresAt`; returns `true` iff this call was the first consumer. */
  consumeOnce(passId: string, expiresAt: number): boolean | Promise<boolean>;
}

const DEFAULT_MAX_PASS_ENTRIES = 65_536;
const PASS_SWEEP_INTERVAL_MS = 5_000;

/** Create an in-memory `RealtimePassStore` suitable for single-replica servers and unit tests. */
export function createMemoryRealtimePassStore(options?: { readonly maxEntries?: number }): RealtimePassStore {
  const maxEntries = Math.max(16, Math.floor(options?.maxEntries ?? DEFAULT_MAX_PASS_ENTRIES));
  const seen = new Map<string, number>();
  let lastSweep = 0;

  const sweep = (now: number): void => {
    lastSweep = now;
    for (const [key, exp] of seen) {
      if (exp <= now) seen.delete(key);
    }
    // Bound memory under bursty traffic by evicting oldest consumed entries if still over cap.
    while (seen.size >= maxEntries) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  };

  return {
    consumeOnce(passId: string, expiresAt: number): boolean {
      const now = Date.now();
      const existingExp = seen.get(passId);
      if (existingExp !== undefined) {
        if (existingExp > now) return false;
        seen.delete(passId);
      }
      if (seen.size >= maxEntries || (seen.size > 0 && now - lastSweep >= PASS_SWEEP_INTERVAL_MS)) {
        sweep(now);
      }
      seen.set(passId, expiresAt);
      return true;
    },
  };
}

export type VerifyRealtimePassResult =
  | { readonly ok: true; readonly claims: RealtimePassClaims }
  | { readonly ok: false; readonly reason: 'malformed' | 'invalid_signature' | 'expired' | 'replayed' };

/**
 * Verify a signed realtime handshake pass and atomically consume its single-use `passId`
 * when a `store` is supplied.
 */
export async function verifyRealtimePass(
  token: string,
  options: {
    readonly secret: string;
    readonly store?: RealtimePassStore;
    readonly nowMs?: number;
  },
): Promise<VerifyRealtimePassResult> {
  assertSecret(options.secret, 'verifyRealtimePass secret');
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) {
    return { ok: false, reason: 'malformed' };
  }
  const encoded = token.slice(0, dot);
  const providedSig = token.slice(dot + 1);
  const expectedSig = hmacHex(options.secret, `realtime-pass.v1.${encoded}`);
  if (!safeEqual(providedSig, expectedSig)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  let claims: RealtimePassClaims;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<RealtimePassClaims>;
    if (
      typeof parsed.passId !== 'string' ||
      typeof parsed.subject !== 'string' ||
      typeof parsed.issuedAt !== 'number' ||
      typeof parsed.expiresAt !== 'number'
    ) {
      return { ok: false, reason: 'malformed' };
    }
    claims = parsed as RealtimePassClaims;
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  const now = options.nowMs ?? Date.now();
  if (now > claims.expiresAt) {
    return { ok: false, reason: 'expired' };
  }

  if (options.store) {
    const firstUse = await options.store.consumeOnce(claims.passId, claims.expiresAt);
    if (!firstUse) return { ok: false, reason: 'replayed' };
  }

  return { ok: true, claims };
}

/** Compute the server's HMAC-SHA256 `go` confirmation proof for a verified `passId`. */
export function computeRealtimeGo(passId: string, secret: string): string {
  assertSecret(secret, 'computeRealtimeGo secret');
  if (!passId) throw new Error('computeRealtimeGo: passId is required.');
  return hmacHex(secret, `realtime-go.v1.${passId}`);
}

/** Constant-time verification of a server `go` confirmation proof for `passId`. */
export function verifyRealtimeGo(passId: string, proof: string, secret: string): boolean {
  assertSecret(secret, 'verifyRealtimeGo secret');
  if (!passId || !proof) return false;
  return safeEqual(proof, computeRealtimeGo(passId, secret));
}

/* ---------- AES-256-GCM 0o600 Crash-Safe Encrypted Disk Spool ---------- */

export interface EncryptedSpoolEntry<T = unknown> {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly payload: T;
}

export interface EncryptedSpoolOptions {
  readonly dir: string;
  /** 32-byte key Buffer, or string secret (>= 24 chars, SHA-256 derived into 32 bytes). */
  readonly key: Buffer | string;
}

export interface EncryptedSpool<T = unknown> {
  /** Atomically encrypt and persist an entry (`0o600`). Re-enqueuing an existing `idempotencyKey` is a no-op returning its ID. */
  enqueue(idempotencyKey: string, payload: T): EncryptedSpoolEntry<T>;
  /** Read and decrypt all pending entries in FIFO order. */
  list(): readonly EncryptedSpoolEntry<T>[];
  /** Replay all pending entries sequentially; entries whose handler resolves without throwing are acknowledged and removed. */
  replay(handler: (entry: EncryptedSpoolEntry<T>) => Promise<void> | void): Promise<{
    readonly replayed: number;
    readonly failed: number;
    readonly errors: readonly { readonly id: string; readonly message: string }[];
  }>;
  /** Remove a single entry by ID after processing. */
  ack(id: string): boolean;
  /** Remove every entry in the spool. */
  purge(): void;
}

function deriveAesKey(key: Buffer | string): Buffer {
  if (Buffer.isBuffer(key)) {
    if (key.length !== 32) throw new Error('createEncryptedSpool: Buffer key must be exactly 32 bytes.');
    return key;
  }
  assertSecret(key, 'createEncryptedSpool key');
  return createHash('sha256').update(key, 'utf8').digest();
}

function keyHash(idempotencyKey: string): string {
  return createHash('sha256').update(idempotencyKey, 'utf8').digest('hex').slice(0, 24);
}

/**
 * Create a crash-safe, AES-256-GCM encrypted disk spool (`0o600` files inside a `0o700` directory)
 * with atomic write-then-rename and idempotent replay.
 */
export function createEncryptedSpool<T = unknown>(options: EncryptedSpoolOptions): EncryptedSpool<T> {
  const aesKey = deriveAesKey(options.key);
  mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(options.dir, 0o700);
  } catch {
    /* Ignore chmod on filesystems that do not support POSIX modes. */
  }

  let seq = 0;

  const encryptBlob = (entry: EncryptedSpoolEntry<T>): Buffer => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
    const plaintext = Buffer.from(JSON.stringify(entry), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from('MSPL1', 'ascii'), iv, tag, encrypted]);
  };

  const decryptBlob = (blob: Buffer): EncryptedSpoolEntry<T> => {
    if (blob.length < 5 + 12 + 16 || blob.subarray(0, 5).toString('ascii') !== 'MSPL1') {
      throw new Error('Encrypted spool entry header is invalid.');
    }
    const iv = blob.subarray(5, 17);
    const tag = blob.subarray(17, 33);
    const ciphertext = blob.subarray(33);
    const decipher = createDecipheriv('aes-256-gcm', aesKey, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(plain) as EncryptedSpoolEntry<T>;
  };

  const spoolFiles = (): string[] => {
    if (!existsSync(options.dir)) return [];
    return readdirSync(options.dir)
      .filter((name) => name.endsWith('.spool'))
      .sort();
  };

  // Lazy in-memory index of `keyHash -> filename` avoids scanning/sorting the directory on every enqueue.
  let hashIndex: Map<string, string> | undefined;
  const ensureHashIndex = (): Map<string, string> => {
    if (!hashIndex) {
      hashIndex = new Map<string, string>();
      for (const name of spoolFiles()) {
        const lastSep = name.lastIndexOf('_');
        if (lastSep > 0 && name.endsWith('.spool')) {
          const hash = name.slice(lastSep + 1, -'.spool'.length);
          if (!hashIndex.has(hash)) hashIndex.set(hash, name);
        }
      }
    }
    return hashIndex;
  };

  const enqueue = (idempotencyKey: string, payload: T): EncryptedSpoolEntry<T> => {
    if (!idempotencyKey?.trim()) throw new Error('createEncryptedSpool.enqueue: idempotencyKey is required.');
    const hash = keyHash(idempotencyKey);
    const index = ensureHashIndex();
    const existingFile = index.get(hash);
    if (existingFile) {
      const existingPath = join(options.dir, existingFile);
      if (existsSync(existingPath)) {
        return decryptBlob(readFileSync(existingPath));
      }
      index.delete(hash);
    }

    const stamp = `${String(Date.now()).padStart(15, '0')}_${String(++seq).padStart(6, '0')}`;
    const id = `${stamp}_${hash}`;
    const fileName = `${id}.spool`;
    const entry: EncryptedSpoolEntry<T> = {
      id,
      idempotencyKey,
      createdAt: new Date().toISOString(),
      payload,
    };
    const finalPath = join(options.dir, fileName);
    const tempPath = join(options.dir, `.${id}.${randomBytes(4).toString('hex')}.tmp`);
    const blob = encryptBlob(entry);
    writeFileSync(tempPath, blob, { mode: 0o600 });
    try {
      chmodSync(tempPath, 0o600);
    } catch {
      /* Ignore chmod errors on non-POSIX filesystems. */
    }
    renameSync(tempPath, finalPath);
    index.set(hash, fileName);
    return entry;
  };

  const list = (): readonly EncryptedSpoolEntry<T>[] => spoolFiles().map((name) => decryptBlob(readFileSync(join(options.dir, name))));

  const ack = (id: string): boolean => {
    const fileName = `${id}.spool`;
    const filePath = join(options.dir, fileName);
    if (!existsSync(filePath)) return false;
    rmSync(filePath, { force: true });
    if (hashIndex) {
      const lastSep = id.lastIndexOf('_');
      if (lastSep > 0) {
        const hash = id.slice(lastSep + 1);
        if (hashIndex.get(hash) === fileName) hashIndex.delete(hash);
      }
    }
    return true;
  };

  const replay = async (handler: (entry: EncryptedSpoolEntry<T>) => Promise<void> | void) => {
    const files = spoolFiles();
    let replayed = 0;
    let failed = 0;
    const errors: { readonly id: string; readonly message: string }[] = [];
    for (const name of files) {
      const filePath = join(options.dir, name);
      if (!existsSync(filePath)) continue;
      let entry: EncryptedSpoolEntry<T>;
      try {
        entry = decryptBlob(readFileSync(filePath));
      } catch (err) {
        failed += 1;
        errors.push({ id: name.slice(0, -'.spool'.length), message: err instanceof Error ? err.message : String(err) });
        continue;
      }
      try {
        await handler(entry);
        ack(entry.id);
        replayed += 1;
      } catch (err) {
        failed += 1;
        errors.push({ id: entry.id, message: err instanceof Error ? err.message : String(err) });
      }
    }
    return { replayed, failed, errors };
  };

  const purge = (): void => {
    for (const name of spoolFiles()) {
      rmSync(join(options.dir, name), { force: true });
    }
    hashIndex?.clear();
  };

  return { enqueue, list, replay, ack, purge };
}

/* ---------- Barge-in spoken transcript truncation ---------- */

export interface TrimToSpokenOptions {
  /** Trailing marker appended when truncation cuts the original utterance (default `''`). */
  readonly suffix?: string;
}

/**
 * Truncate an assistant's full planned transcript to the prefix actually spoken before
 * a user barge-in, snapping cleanly to word boundaries.
 */
export function trimToSpoken(
  fullText: string,
  spokenDurationMs: number,
  totalDurationMs: number,
  options: TrimToSpokenOptions = {},
): string {
  const cleaned = fullText.trim();
  if (!cleaned) return '';
  if (spokenDurationMs <= 0) return '';
  if (totalDurationMs <= 0 || spokenDurationMs >= totalDurationMs) return cleaned;

  const ratio = Math.max(0, Math.min(1, spokenDurationMs / totalDurationMs));
  const targetChars = Math.floor(cleaned.length * ratio);
  if (targetChars <= 0) return '';
  if (targetChars >= cleaned.length) return cleaned;

  /* Snap backward to the last whitespace boundary so we never emit a half-spoken word. */
  const cut = cleaned.slice(0, targetChars);
  const lastSpace = cut.lastIndexOf(' ');
  const prefix = (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).replace(/[,;:\-–—]+$/, '').trimEnd();
  if (!prefix) return '';
  const suffix = options.suffix ?? '';
  return suffix ? `${prefix}${suffix}` : prefix;
}
