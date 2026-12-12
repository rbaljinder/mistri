/**
 * Server-side validation, magic-byte sniffing, and canonical content-block conversion
 * for multimodal image & PDF attachments submitted to `POST /api/assistant/turn`.
 */
import { HttpError } from '@mistriwork/engine/server/http/reply.js';
import {
  ASSISTANT_ATTACHMENT_MIME_TYPES,
  sanitizeAttachmentFilename,
  type AppAssistantAttachments,
  type AssistantAttachment,
  type AssistantAttachmentMediaType,
  type AssistantAttachmentMeta,
} from '../../shared/appAssistantAttachments.js';
import { sniffImage } from '../http/imageSniff.js';
import type { ModelBlock } from './assistantModel.js';

const ALLOWED_ATTACHMENT_KEYS = new Set(['name', 'mediaType', 'dataBase64', 'sizeBytes']);
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const PATH_TRAVERSAL_PATTERN = /(^|[\\/])\.\.([\\/]|$)/;

/** Sniff the true media type from magic bytes (PNG, JPEG, WEBP, GIF, PDF only). */
export function sniffAssistantAttachment(bytes: Uint8Array): AssistantAttachmentMediaType | undefined {
  if (bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) {
    return 'application/pdf';
  }
  const img = sniffImage(bytes);
  if (img === 'image/png' || img === 'image/jpeg' || img === 'image/webp' || img === 'image/gif') {
    return img;
  }
  return undefined;
}

function decodeStrictBase64(raw: unknown, maxBytes: number): Buffer {
  if (typeof raw !== 'string' || !raw.length || raw.length % 4 !== 0 || !BASE64_PATTERN.test(raw)) {
    throw new HttpError(400, 'Attachment dataBase64 must be valid base64.');
  }
  const padding = raw.endsWith('==') ? 2 : raw.endsWith('=') ? 1 : 0;
  const estimated = (raw.length / 4) * 3 - padding;
  if (estimated <= 0 || estimated > maxBytes) {
    throw new HttpError(400, `Attachment exceeds the maximum size of ${maxBytes} bytes.`);
  }
  const bytes = Buffer.from(raw, 'base64');
  if (!bytes.length || bytes.length > maxBytes || bytes.toString('base64') !== raw) {
    throw new HttpError(400, 'Attachment dataBase64 must be valid base64.');
  }
  return bytes;
}

/**
 * Strictly validate an untrusted `attachments` array from `/api/assistant/turn`:
 * enforces enablement, count limit, MIME allowlist, path-traversal/NUL refusal,
 * filename sanitization, strict base64 decoding, decoded byte cap, and magic-byte sniffing.
 */
export function validateAssistantAttachments(raw: unknown, config: AppAssistantAttachments | undefined): AssistantAttachment[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'Attachments must be an array.');
  }
  if (!raw.length) return [];
  if (!config) {
    throw new HttpError(400, 'Attachments are not enabled for this assistant.');
  }
  if (raw.length > config.maxFiles) {
    throw new HttpError(400, `At most ${config.maxFiles} attachments are allowed per turn.`);
  }

  const out: AssistantAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(400, 'Each attachment must be an object: { name, mediaType, dataBase64, sizeBytes }.');
    }
    const entry = item as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_ATTACHMENT_KEYS.has(key)) {
        throw new HttpError(400, `Attachment has an unknown field "${key}".`);
      }
    }
    if (typeof entry.name !== 'string' || !entry.name.trim()) {
      throw new HttpError(400, 'Attachment filename is required.');
    }
    if (entry.name.includes('\0') || PATH_TRAVERSAL_PATTERN.test(entry.name)) {
      throw new HttpError(400, 'Attachment filename contains a forbidden path traversal or NUL byte.');
    }
    const name = sanitizeAttachmentFilename(entry.name);
    if (!name) {
      throw new HttpError(400, 'Attachment filename is invalid.');
    }

    const mediaType = typeof entry.mediaType === 'string' ? entry.mediaType.trim().toLowerCase() : '';
    if (
      !(ASSISTANT_ATTACHMENT_MIME_TYPES as readonly string[]).includes(mediaType) ||
      !(config.accept as readonly string[]).includes(mediaType)
    ) {
      throw new HttpError(400, `Attachment media type "${mediaType || 'unknown'}" is not allowed.`);
    }

    const bytes = decodeStrictBase64(entry.dataBase64, config.maxBytesPerFile);
    if (entry.sizeBytes !== undefined) {
      if (!Number.isSafeInteger(entry.sizeBytes) || (entry.sizeBytes as number) !== bytes.length) {
        throw new HttpError(400, 'Attachment sizeBytes does not match decoded content length.');
      }
    }

    const sniffed = sniffAssistantAttachment(bytes);
    if (!sniffed || sniffed !== mediaType) {
      throw new HttpError(400, `Attachment "${name}" content does not match declared media type "${mediaType}".`);
    }

    out.push({
      name,
      mediaType: mediaType as AssistantAttachmentMediaType,
      dataBase64: entry.dataBase64 as string,
      sizeBytes: bytes.length,
    });
  }
  return out;
}

/** Strip raw base64 bytes so only compact attachment metadata is persisted in conversation history. */
export function attachmentMetadataOf(attachments: readonly AssistantAttachment[]): AssistantAttachmentMeta[] {
  return attachments.map(({ name, mediaType, sizeBytes }) => ({ name, mediaType, sizeBytes }));
}

/** Convert validated attachments into canonical `ModelBlock` entries consumed by all provider adapters. */
export function attachmentBlocksOf(attachments: readonly AssistantAttachment[]): ModelBlock[] {
  return attachments.map((att): ModelBlock => {
    if (att.mediaType === 'application/pdf') {
      return {
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: att.dataBase64 },
        name: att.name,
        sizeBytes: att.sizeBytes,
      };
    }
    return {
      type: 'image',
      source: { type: 'base64', media_type: att.mediaType, data: att.dataBase64 },
      name: att.name,
      sizeBytes: att.sizeBytes,
    };
  });
}
