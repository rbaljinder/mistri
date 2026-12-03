/** Deterministic, zero-dependency JSON-to-YAML 1.2 serializer for OpenAPI and
 * AsyncAPI documents, plus HTTP `Accept` negotiation for `/$openapi`. */

const YAML_KEYWORDS = /^(?:~|null|true|false|yes|no|on|off|y|n|\.nan|[+-]?\.inf)$/i;
const YAML_NUMBER =
  /^[+-]?(?:[0-9][0-9_]*(?:\.[0-9_]*)?|\.[0-9][0-9_]*)(?:[eE][+-]?[0-9_]+)?$|^[+-]?0[xXoObB][0-9a-fA-F_]+$|^[+-]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?$|^\d{4}-\d{1,2}-\d{1,2}(?:(?:[tT]|\s+)\d{1,2}:\d{2}:\d{2}(?:\.\d+)?(?:[zZ]|[+-]\d{1,2}(?::?\d{2})?)?)?$/;
const YAML_LEADING = /^[\s\-?:,[\]{}#&*!|>'"%@`]/;
const YAML_DOC_MARKER = /^(?:---|\.\.\.)(?:\s|$)/;
const YAML_UNSAFE = /\p{Cc}|[\u007f-\u009f\u2028\u2029\ufeff]|:\s|\s#|\s$/u;
const YAML_FLOW = /[[\]{},]/;
const SAFE_KEY = /^[A-Za-z_][A-Za-z0-9_./-]*$/;
const MAX_YAML_DEPTH = 128;
const MAX_ACCEPT_LENGTH = 4096;

function quoteString(value: string): string {
  return JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028\u2029\ufeff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function formatKey(key: string): string {
  if (!key || YAML_KEYWORDS.test(key) || YAML_NUMBER.test(key) || !SAFE_KEY.test(key)) return quoteString(key);
  return key;
}

function formatScalar(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'string') {
    if (
      !value ||
      YAML_KEYWORDS.test(value) ||
      YAML_NUMBER.test(value) ||
      YAML_LEADING.test(value) ||
      YAML_DOC_MARKER.test(value) ||
      YAML_UNSAFE.test(value) ||
      YAML_FLOW.test(value)
    ) {
      return quoteString(value);
    }
    // Trailing colon also starts a mapping in YAML.
    if (value.endsWith(':')) return quoteString(value);
    return value;
  }
  return quoteString(String(value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emitNode(value: unknown, indent: number, depth: number): string {
  if (depth > MAX_YAML_DEPTH) throw new Error('OpenAPI document exceeds maximum YAML nesting depth.');
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const lines: string[] = [];
    for (const item of value) {
      if (Array.isArray(item)) {
        if (item.length === 0) lines.push(`${pad}- []`);
        else lines.push(`${pad}-\n${emitNode(item, indent + 2, depth + 1)}`);
      } else if (isPlainObject(item)) {
        const entries = Object.entries(item).filter(([, v]) => v !== undefined);
        if (entries.length === 0) {
          lines.push(`${pad}- {}`);
        } else {
          const [firstKey, firstVal] = entries[0];
          const firstFormatted = emitEntry(firstKey, firstVal, indent + 2, depth + 1);
          lines.push(`${pad}- ${firstFormatted.slice(indent + 2)}`);
          for (let i = 1; i < entries.length; i++) {
            lines.push(emitEntry(entries[i][0], entries[i][1], indent + 2, depth + 1));
          }
        }
      } else {
        lines.push(`${pad}- ${formatScalar(item)}`);
      }
    }
    return lines.join('\n');
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return '{}';
    return entries.map(([key, child]) => emitEntry(key, child, indent, depth + 1)).join('\n');
  }
  return `${pad}${formatScalar(value)}`;
}

function emitEntry(key: string, value: unknown, indent: number, depth: number): string {
  if (depth > MAX_YAML_DEPTH) throw new Error('OpenAPI document exceeds maximum YAML nesting depth.');
  const pad = ' '.repeat(indent);
  const k = formatKey(key);
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}${k}: []`;
    return `${pad}${k}:\n${emitNode(value, indent + 2, depth + 1)}`;
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return `${pad}${k}: {}`;
    return `${pad}${k}:\n${emitNode(value, indent + 2, depth + 1)}`;
  }
  return `${pad}${k}: ${formatScalar(value)}`;
}

/** Serialize an OpenAPI JSON object to deterministic YAML 1.2 text with a trailing newline. */
export function renderOpenApiYaml(document: unknown): string {
  return `${emitNode(document, 0, 0)}\n`;
}

const YAML_MEDIA = new Set(['application/yaml', 'text/yaml', 'application/x-yaml', 'application/openapi+yaml']);
const JSON_MEDIA = new Set(['application/json', 'application/openapi+json']);

/** Whether an HTTP `Accept` header explicitly prefers YAML over JSON.
 * Default / absent / wildcard `*\/*` stays JSON. */
export function wantsOpenApiYaml(accept: string | string[] | undefined): boolean {
  const raw = Array.isArray(accept) ? accept.join(',') : accept;
  if (!raw || raw.length > MAX_ACCEPT_LENGTH || !raw.trim()) return false;
  let bestYaml = -1;
  let bestJson = -1;
  for (const part of raw.split(',')) {
    const segments = part.trim().split(';');
    const media = segments[0]?.trim().toLowerCase();
    if (!media) continue;
    let q = 1;
    let valid = true;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i].trim();
      if (!/^q\s*=/i.test(param)) continue;
      const m = /^q\s*=\s*(1(?:\.0{1,3})?|0(?:\.[0-9]{1,3})?)$/i.exec(param);
      if (!m) {
        valid = false;
        break;
      }
      q = Number(m[1]);
    }
    if (!valid || q <= 0) continue;
    if (YAML_MEDIA.has(media) && q > bestYaml) bestYaml = q;
    if (JSON_MEDIA.has(media) && q > bestJson) bestJson = q;
  }
  return bestYaml > 0 && bestYaml > bestJson;
}
