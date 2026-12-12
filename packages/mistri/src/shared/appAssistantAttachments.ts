/**
 * Multimodal image & PDF attachment declarations and shared schema for `assistant(...)`.
 *
 * Pure shared module: no Node-only or DOM runtime imports so both server validation
 * and client composer checks share one allowlist, limits, and filename sanitization policy.
 */

export const ASSISTANT_ATTACHMENT_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf'] as const;

export type AssistantAttachmentMediaType = (typeof ASSISTANT_ATTACHMENT_MIME_TYPES)[number];

export const DEFAULT_ATTACHMENT_MAX_FILES = 4;
const MAX_ATTACHMENT_FILES_CEILING = 10;
export const DEFAULT_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
const MIN_ATTACHMENT_BYTES = 1024;
const MAX_ATTACHMENT_BYTES_CEILING = 20 * 1024 * 1024;
const ATTACHMENT_KEYS = ['maxFiles', 'maxBytesPerFile', 'accept'] as const;

/** Normalized multimodal attachment configuration declared on `assistant.attachments`. */
export interface AppAssistantAttachments {
  readonly maxFiles: number;
  readonly maxBytesPerFile: number;
  readonly accept: readonly AssistantAttachmentMediaType[];
}

/** Persisted attachment metadata kept in conversation history (never carries raw base64). */
export interface AssistantAttachmentMeta {
  readonly name: string;
  readonly mediaType: AssistantAttachmentMediaType;
  readonly sizeBytes: number;
}

/** Validated multimodal attachment submitted on a single assistant turn. */
export interface AssistantAttachment extends AssistantAttachmentMeta {
  readonly dataBase64: string;
}

/**
 * Sanitize an attachment filename according to Mistri's upload security policy:
 * replaces control characters (including NUL) and bidi overrides with `_`,
 * strips directory prefixes (`/` and `\`), strips leading dots, and bounds length.
 */
export function sanitizeAttachmentFilename(raw: string): string {
  const clean = raw.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, '_');
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  const base = (slash >= 0 ? clean.slice(slash + 1) : clean).trim().replace(/^\.+/, '').trim();
  return base.slice(0, 255);
}

/** Parse `assistant.attachments?: boolean | { maxFiles?, maxBytesPerFile?, accept? }`. */
export function parseAssistantAttachments(raw: unknown, where: string): AppAssistantAttachments | undefined {
  if (raw === undefined || raw === false) return undefined;
  if (raw === true) {
    return {
      maxFiles: DEFAULT_ATTACHMENT_MAX_FILES,
      maxBytesPerFile: DEFAULT_ATTACHMENT_MAX_BYTES,
      accept: [...ASSISTANT_ATTACHMENT_MIME_TYPES],
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${where} is true, false, or an object: { maxFiles?, maxBytesPerFile?, accept? }.`);
  }
  const cfg = raw as Record<string, unknown>;
  for (const key of Object.keys(cfg)) {
    if (!(ATTACHMENT_KEYS as readonly string[]).includes(key)) {
      throw new Error(`${where} has an unknown key "${key}"; it takes ${ATTACHMENT_KEYS.join(', ')}.`);
    }
  }
  let maxFiles = DEFAULT_ATTACHMENT_MAX_FILES;
  if (cfg.maxFiles !== undefined) {
    if (!Number.isSafeInteger(cfg.maxFiles) || (cfg.maxFiles as number) < 1 || (cfg.maxFiles as number) > MAX_ATTACHMENT_FILES_CEILING) {
      throw new Error(`${where}.maxFiles is a whole number of attachments, 1 to ${MAX_ATTACHMENT_FILES_CEILING}.`);
    }
    maxFiles = cfg.maxFiles as number;
  }
  let maxBytesPerFile = DEFAULT_ATTACHMENT_MAX_BYTES;
  if (cfg.maxBytesPerFile !== undefined) {
    if (
      !Number.isSafeInteger(cfg.maxBytesPerFile) ||
      (cfg.maxBytesPerFile as number) < MIN_ATTACHMENT_BYTES ||
      (cfg.maxBytesPerFile as number) > MAX_ATTACHMENT_BYTES_CEILING
    ) {
      throw new Error(`${where}.maxBytesPerFile is a whole number of bytes, ${MIN_ATTACHMENT_BYTES} to ${MAX_ATTACHMENT_BYTES_CEILING}.`);
    }
    maxBytesPerFile = cfg.maxBytesPerFile as number;
  }
  let accept: AssistantAttachmentMediaType[] = [...ASSISTANT_ATTACHMENT_MIME_TYPES];
  if (cfg.accept !== undefined) {
    if (!Array.isArray(cfg.accept) || !cfg.accept.length) {
      throw new Error(`${where}.accept is a non-empty list of ${ASSISTANT_ATTACHMENT_MIME_TYPES.map((x) => `"${x}"`).join(', ')}.`);
    }
    for (const mime of cfg.accept) {
      if (typeof mime !== 'string' || !(ASSISTANT_ATTACHMENT_MIME_TYPES as readonly string[]).includes(mime)) {
        throw new Error(
          `${where}.accept names "${String(mime)}"; allowed MIME types are ${ASSISTANT_ATTACHMENT_MIME_TYPES.map((x) => `"${x}"`).join(', ')}.`,
        );
      }
    }
    accept = [...new Set(cfg.accept as AssistantAttachmentMediaType[])];
  }
  return { maxFiles, maxBytesPerFile, accept };
}
