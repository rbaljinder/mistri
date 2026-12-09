/**
 * HTTP email transports (Resend, Postmark, AWS SES v2) and branded HTML
 * templates for platform and tenant mail.
 *
 * Every outbound call travels through Mistri's SSRF-safe `egress.ts` client
 * (`request()`), inheriting DNS pinning, private-IP refusal (unless
 * `allowLinkLocal` is opted in), byte caps, timeouts, and W3C `traceparent`
 * propagation.
 *
 * URL schemes:
 * - `resend://api.resend.com` (or `resend://` defaulting to `api.resend.com`)
 * - `postmark://api.postmarkapp.com` (or `postmark://` defaulting to `api.postmarkapp.com`)
 * - `ses://us-east-1` (region host `email.<region>.amazonaws.com`, or explicit host `ses://host[:port]?region=us-east-1`)
 */
import { HttpSourceError, request, type EgressPolicy } from '@mistriwork/engine/adapters/http/egress.js';
import { sha256Hex, signRequest } from '../files/sigv4.js';

type HttpEmailProvider = 'resend' | 'postmark' | 'ses';

export interface HttpEmailSpec {
  readonly kind: 'http';
  readonly provider: HttpEmailProvider;
  readonly host: string;
  readonly port?: number;
  readonly region?: string;
}

export interface HttpEmailPayload {
  readonly from: string;
  readonly to: readonly string[];
  readonly cc?: readonly string[];
  readonly replyTo?: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly unsubscribe?: string;
  /** Pre-composed RFC 5322 message (with optional DKIM signature), used by SES v2 Raw send when present. */
  readonly raw?: string;
}

interface HttpEmailCredentials {
  readonly token?: string;
  readonly username?: string;
  readonly password?: string;
}

const REGION = /^[a-z]{2}-[a-z-]+-\d$/;

/** Parse `resend://`, `postmark://`, or `ses://` into a validated `HttpEmailSpec`. */
export function parseHttpEmailUrl(url: URL, where: string): HttpEmailSpec {
  const provider = url.protocol.slice(0, -1) as HttpEmailProvider;
  if (url.username || url.password) {
    throw new Error(`${where} has a credential in its "url"; it belongs in "auth".`);
  }
  if (url.hash || (url.pathname && url.pathname !== '/')) {
    throw new Error(`${where} has a path or fragment in its "url"; it is a host or region.`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port ? Number(url.port) : undefined;
  if (provider === 'resend') {
    if (url.search) throw new Error(`${where} takes no query parameters in its "url".`);
    return { kind: 'http', provider: 'resend', host: host || 'api.resend.com', ...(port ? { port } : {}) };
  }
  if (provider === 'postmark') {
    if (url.search) throw new Error(`${where} takes no query parameters in its "url".`);
    return { kind: 'http', provider: 'postmark', host: host || 'api.postmarkapp.com', ...(port ? { port } : {}) };
  }
  // ses://<region> or ses://<host[:port]>?region=<region>
  const queryRegion = url.searchParams.get('region') ?? undefined;
  for (const key of url.searchParams.keys()) {
    if (key !== 'region') throw new Error(`${where} takes only "?region=<aws-region>" on ses:// URLs.`);
  }
  if (REGION.test(host) && !port) {
    return { kind: 'http', provider: 'ses', host: `email.${host}.amazonaws.com`, region: host };
  }
  const inferred = /^email\.([a-z]{2}-[a-z-]+-\d)\.amazonaws\.com$/i.exec(host)?.[1]?.toLowerCase();
  const region = queryRegion ?? inferred;
  if (!host || !region || !REGION.test(region)) {
    throw new Error(`${where} needs an AWS region on ses:// (like "ses://us-east-1" or "ses://host?region=us-east-1").`);
  }
  return { kind: 'http', provider: 'ses', host, ...(port ? { port } : {}), region };
}

function endpointUrl(spec: HttpEmailSpec, path: string, insecure: boolean): URL {
  const scheme = insecure ? 'http' : 'https';
  const hostPart = spec.host.includes(':') ? `[${spec.host}]` : spec.host;
  const portPart = spec.port ? `:${spec.port}` : '';
  return new URL(`${scheme}://${hostPart}${portPart}${path}`);
}

/**
 * Send one email over Resend, Postmark, or AWS SES v2 through Mistri's egress policy.
 * Returns `{ ok: true }` on 2xx or `{ ok: false, status?, permanent, reason }` so `email.ts`
 * can wrap failures in `EmailFailure`.
 */
export async function sendHttpEmail(
  spec: HttpEmailSpec,
  payload: HttpEmailPayload,
  options: {
    readonly credentials: HttpEmailCredentials;
    readonly policy: EgressPolicy;
    readonly insecure?: boolean;
    readonly now?: Date;
  },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly permanent: boolean; readonly reason: string }> {
  const insecure = options.insecure === true;
  let url: URL;
  let headers: Record<string, string>;
  let body: unknown;

  if (spec.provider === 'resend') {
    const apiKey = options.credentials.token ?? options.credentials.password;
    if (!apiKey) return { ok: false, permanent: true, reason: 'Resend requires an API key in "auth".' };
    url = endpointUrl(spec, '/emails', insecure);
    headers = { authorization: `Bearer ${apiKey}` };
    const customHeaders: Record<string, string> = {};
    if (payload.unsubscribe) {
      customHeaders['List-Unsubscribe'] = `<${payload.unsubscribe}>`;
      customHeaders['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
    }
    body = {
      from: payload.from,
      to: [...payload.to],
      ...(payload.cc?.length ? { cc: [...payload.cc] } : {}),
      ...(payload.replyTo ? { reply_to: payload.replyTo } : {}),
      subject: payload.subject,
      text: payload.text,
      ...(payload.html ? { html: payload.html } : {}),
      ...(Object.keys(customHeaders).length ? { headers: customHeaders } : {}),
    };
  } else if (spec.provider === 'postmark') {
    const token = options.credentials.token ?? options.credentials.password;
    if (!token) return { ok: false, permanent: true, reason: 'Postmark requires a server token in "auth".' };
    url = endpointUrl(spec, '/email', insecure);
    headers = { 'x-postmark-server-token': token };
    const extraHeaders = payload.unsubscribe
      ? [
          { Name: 'List-Unsubscribe', Value: `<${payload.unsubscribe}>` },
          { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' },
        ]
      : undefined;
    body = {
      From: payload.from,
      To: payload.to.join(', '),
      ...(payload.cc?.length ? { Cc: payload.cc.join(', ') } : {}),
      ...(payload.replyTo ? { ReplyTo: payload.replyTo } : {}),
      Subject: payload.subject,
      TextBody: payload.text,
      ...(payload.html ? { HtmlBody: payload.html } : {}),
      ...(extraHeaders ? { Headers: extraHeaders } : {}),
    };
  } else {
    let sesCredentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string } | undefined =
      options.credentials.username && options.credentials.password
        ? { accessKeyId: options.credentials.username, secretAccessKey: options.credentials.password }
        : undefined;
    if (!sesCredentials) {
      const { platformCredentials } = await import('../files/platformCredentials.js');
      const roleSource = platformCredentials(process.env);
      if (roleSource) {
        try {
          sesCredentials = await roleSource();
        } catch (cause) {
          return {
            ok: false,
            permanent: false,
            reason: `AWS SES could not obtain platform IAM credentials: ${cause instanceof Error ? cause.message : String(cause)}`,
          };
        }
      }
    }
    if (!sesCredentials) {
      return {
        ok: false,
        permanent: true,
        reason: 'AWS SES requires access key id (username) and secret access key (password) in "auth", or an attached AWS IAM role.',
      };
    }
    url = endpointUrl(spec, '/v2/email/outbound-emails', insecure);
    body = payload.raw
      ? {
          FromEmailAddress: payload.from,
          Destination: {
            ToAddresses: [...payload.to],
            ...(payload.cc?.length ? { CcAddresses: [...payload.cc] } : {}),
          },
          Content: { Raw: { Data: Buffer.from(payload.raw, 'utf8').toString('base64') } },
        }
      : {
          FromEmailAddress: payload.from,
          Destination: {
            ToAddresses: [...payload.to],
            ...(payload.cc?.length ? { CcAddresses: [...payload.cc] } : {}),
          },
          ...(payload.replyTo ? { ReplyToAddresses: [payload.replyTo] } : {}),
          Content: {
            Simple: {
              Subject: { Data: payload.subject, Charset: 'UTF-8' },
              Body: {
                Text: { Data: payload.text, Charset: 'UTF-8' },
                ...(payload.html ? { Html: { Data: payload.html, Charset: 'UTF-8' } } : {}),
              },
            },
          },
        };
    const serialized = JSON.stringify(body);
    const signed = signRequest(
      {
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payloadHash: sha256Hex(Buffer.from(serialized, 'utf8')),
      },
      {
        credentials: sesCredentials,
        region: spec.region ?? 'us-east-1',
        service: 'ses',
        now: options.now ?? new Date(),
      },
    );
    try {
      const reply = await request(
        url,
        {
          method: 'POST',
          headers: signed,
          text: { type: 'application/json', body: serialized },
          discard: true,
          kind: 'http',
        },
        options.policy,
      );
      if (reply.status >= 200 && reply.status < 300) return { ok: true };
      const permanent = reply.status >= 400 && reply.status < 500 && reply.status !== 429;
      return { ok: false, permanent, reason: `HTTP ${reply.status} from ${spec.provider}` };
    } catch (error) {
      const reason = error instanceof HttpSourceError ? error.message : error instanceof Error ? error.message : 'network error';
      return { ok: false, permanent: error instanceof HttpSourceError && error.reason === 'refused', reason };
    }
  }

  try {
    const reply = await request(
      url,
      {
        method: 'POST',
        headers,
        body,
        discard: true,
        kind: 'http',
      },
      options.policy,
    );
    if (reply.status >= 200 && reply.status < 300) return { ok: true };
    const permanent = reply.status >= 400 && reply.status < 500 && reply.status !== 429;
    return { ok: false, permanent, reason: `HTTP ${reply.status} from ${spec.provider}` };
  } catch (error) {
    const reason = error instanceof HttpSourceError ? error.message : error instanceof Error ? error.message : 'network error';
    return { ok: false, permanent: error instanceof HttpSourceError && error.reason === 'refused', reason };
  }
}

const escapeHtml = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

const SAFE_COLOR = /^#[0-9a-fA-F]{3,8}$/;
const SAFE_LINK = /^https?:\/\/[^\s"'<>]+$/i;

/**
 * Render an accessible, XSS-safe branded HTML email from plain-text paragraphs
 * and an optional call-to-action button (for verification links, invites, magic links, and notifications).
 */
export function renderPlatformEmailHtml(options: {
  readonly brand?: string;
  readonly heading: string;
  readonly text: string;
  readonly actionUrl?: string;
  readonly actionLabel?: string;
  readonly accent?: string;
  readonly footer?: string;
}): string {
  const accent = options.accent && SAFE_COLOR.test(options.accent) ? options.accent : '#1d4ed8';
  const brand = options.brand ? escapeHtml(options.brand) : undefined;
  const heading = escapeHtml(options.heading);
  const paragraphs = options.text
    .split(/\r?\n\r?\n+/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p style="margin:0 0 14px;line-height:1.55;color:#1f2937;">${escapeHtml(block).replaceAll('\n', '<br />')}</p>`)
    .join('');
  const cta =
    options.actionUrl && SAFE_LINK.test(options.actionUrl)
      ? `<p style="margin:22px 0;"><a href="${escapeHtml(options.actionUrl)}" style="display:inline-block;padding:11px 20px;border-radius:6px;background:${accent};color:#ffffff;text-decoration:none;font-weight:600;">${escapeHtml(options.actionLabel ?? 'Open')}</a></p>`
      : '';
  const footer = options.footer
    ? `<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #e5e7eb;font-size:12px;color:#6b7280;">${escapeHtml(options.footer)}</p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" /><title>${heading}</title></head>
<body style="margin:0;padding:24px;background:#f7f7f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111827;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;padding:28px;">
    ${brand ? `<div style="font-size:13px;font-weight:600;letter-spacing:0.02em;color:${accent};margin-bottom:10px;">${brand}</div>` : ''}
    <h1 style="margin:0 0 16px;font-size:20px;line-height:1.3;color:#111827;">${heading}</h1>
    ${paragraphs}
    ${cta}
    ${footer}
  </div>
</body>
</html>`;
}
