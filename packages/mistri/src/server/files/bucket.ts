/**
 * One S3-compatible bucket, spoken to over fetch with the requests signed
 * here (sigv4.ts): put an object, get it (whole or a range), delete it, list
 * a prefix, and presign a GET. That is all a file store needs, and each is
 * the same request on AWS S3, Cloudflare R2, MinIO, Backblaze B2 and Tigris;
 * they differ only in the endpoint, the region and whether the bucket is in
 * the host name or the path.
 */
import { encodePath, presignUrl, sha256Hex, signRequest, type SigningCredentials } from './sigv4.js';

/** Fixed keys, or a source that answers with the current ones (a task or instance role's, which expire). */
export type BucketCredentials = SigningCredentials | (() => Promise<SigningCredentials>);

/** Where a bucket is: what `resources.*.file.bucket` says. */
interface BucketLocation {
  readonly name: string;
  /** AWS's region, or what the provider asks for (R2: `auto`). Default `us-east-1`. */
  readonly region?: string;
  /** The provider's S3 endpoint; AWS S3 when unsaid. */
  readonly endpoint?: string;
  /** The bucket in the path (`endpoint/bucket/key`) rather than the host; MinIO and most self-hosted stores want it. */
  readonly pathStyle?: boolean;
  /** Byte size above which `put()` uses S3 multipart upload (default 8 MiB). */
  readonly multipartThresholdBytes?: number;
  /** Byte size per multipart chunk (default 8 MiB). */
  readonly multipartPartBytes?: number;
  /** When `true`, send `x-amz-content-sha256: UNSIGNED-PAYLOAD` on object uploads to avoid hashing large buffers. */
  readonly unsignedPayload?: boolean;
}

const DEFAULT_MULTIPART_THRESHOLD = 8 * 1024 * 1024;
const DEFAULT_MULTIPART_PART = 8 * 1024 * 1024;

export class BucketError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'BucketError';
  }
}

/** One listed object. */
interface BucketObject {
  readonly key: string;
  readonly size: number;
  readonly lastModified: Date;
}

/** An object's bytes as the bucket answered: whole (200) or the range asked for (206). */
interface BucketRead {
  readonly status: 200 | 206;
  readonly body: ReadableStream<Uint8Array>;
  readonly length?: number;
  readonly contentRange?: string;
  readonly etag?: string;
}

const TIMEOUT_MS = 60_000;

const xmlText = (value: string) =>
  value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, '&');
const tag = (xml: string, name: string) => {
  const found = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return found ? xmlText(found[1]) : undefined;
};

export class Bucket {
  private readonly base: URL;
  private readonly region: string;

  constructor(
    readonly location: BucketLocation,
    private readonly credentials: BucketCredentials,
    private readonly fetcher: typeof fetch = fetch,
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.region = location.region ?? 'us-east-1';
    const endpoint = new URL(location.endpoint ?? `https://s3.${this.region}.amazonaws.com`);
    if (location.pathStyle) {
      endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}/${encodePath(location.name)}/`;
    } else {
      endpoint.host = `${location.name}.${endpoint.host}`;
      endpoint.pathname = endpoint.pathname.replace(/\/?$/, '/');
    }
    this.base = endpoint;
  }

  private url(key: string): URL {
    return new URL(`${this.base.pathname}${encodePath(key)}`, this.base);
  }

  private async place() {
    const credentials = typeof this.credentials === 'function' ? await this.credentials() : this.credentials;
    return { credentials, region: this.region, service: 's3', now: this.clock() };
  }

  private async send(
    method: string,
    url: URL,
    headers: Record<string, string>,
    body?: Uint8Array,
    unsignedPayload = false,
  ): Promise<Response> {
    const payloadHash = unsignedPayload && body ? 'UNSIGNED-PAYLOAD' : body ? sha256Hex(body) : sha256Hex('');
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let signed: Record<string, string>;
      try {
        signed = signRequest(
          { method, url, headers: { ...headers, 'x-amz-content-sha256': payloadHash }, payloadHash },
          await this.place(),
        );
      } catch (error) {
        throw new BucketError(`The bucket "${this.location.name}" has no credentials to sign with: ${(error as Error).message}`, 503);
      }
      /* fetch sets host itself; a second one is refused. */
      delete signed.host;
      let response: Response;
      try {
        response = await this.fetcher(url, {
          method,
          headers: signed,
          redirect: 'manual',
          // A Buffer over a shared ArrayBuffer is still bytes to fetch; only the DOM's types say otherwise.
          ...(body ? { body: body as Uint8Array<ArrayBuffer> } : {}),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (error) {
        const name = (error as { name?: string })?.name;
        const retryable = attempt < maxAttempts && name !== 'TimeoutError' && name !== 'AbortError';
        if (retryable) {
          await new Promise((done) => setTimeout(done, attempt * 25 + Math.floor(Math.random() * 25)));
          continue;
        }
        throw new BucketError(`The bucket "${this.location.name}" could not be reached: ${(error as Error).message}`, 503);
      }
      if (
        attempt < maxAttempts &&
        (response.status === 500 || response.status === 502 || response.status === 503 || response.status === 504)
      ) {
        await response.body?.cancel().catch(() => {});
        await new Promise((done) => setTimeout(done, attempt * 25 + Math.floor(Math.random() * 25)));
        continue;
      }
      return response;
    }
    /* Unreachable: loop always returns or throws. */
    throw new BucketError(`The bucket "${this.location.name}" could not be reached.`, 503);
  }

  private async refused(response: Response, doing: string): Promise<never> {
    const text = await response.text().catch(() => '');
    const code = tag(text, 'Code');
    const message = tag(text, 'Message');
    throw new BucketError(
      `The bucket "${this.location.name}" refused to ${doing}: ${response.status}${code ? ` ${code}` : ''}${message ? ` (${message})` : ''}.`,
      response.status,
      code,
    );
  }

  /** Store large objects via S3 multipart upload (aborting cleanly if any part fails). */
  private async putMultipart(key: string, bytes: Uint8Array, type: string): Promise<void> {
    const initUrl = this.url(key);
    initUrl.searchParams.set('uploads', '');
    const initRes = await this.send('POST', initUrl, { 'content-type': type });
    if (!initRes.ok) await this.refused(initRes, `start multipart upload for ${key}`);
    const initXml = await initRes.text();
    const uploadId = tag(initXml, 'UploadId');
    if (!uploadId) throw new BucketError(`The bucket "${this.location.name}" returned no UploadId for ${key}.`, 502);

    const partSize = Math.max(1, this.location.multipartPartBytes ?? DEFAULT_MULTIPART_PART);
    const unsigned = this.location.unsignedPayload === true;
    const completedParts: Array<{ partNumber: number; etag: string }> = [];
    try {
      let partNumber = 1;
      for (let offset = 0; offset < bytes.byteLength; offset += partSize) {
        const chunk = bytes.subarray(offset, Math.min(offset + partSize, bytes.byteLength));
        const partUrl = this.url(key);
        partUrl.searchParams.set('partNumber', String(partNumber));
        partUrl.searchParams.set('uploadId', uploadId);
        const partRes = await this.send('PUT', partUrl, {}, chunk, unsigned);
        if (!partRes.ok) await this.refused(partRes, `upload part ${partNumber} of ${key}`);
        const etag = partRes.headers.get('etag') ?? `"${sha256Hex(chunk).slice(0, 32)}"`;
        await partRes.body?.cancel();
        completedParts.push({ partNumber, etag });
        partNumber += 1;
      }
      const completeXml =
        '<CompleteMultipartUpload>' +
        completedParts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`).join('') +
        '</CompleteMultipartUpload>';
      const completeUrl = this.url(key);
      completeUrl.searchParams.set('uploadId', uploadId);
      const completeRes = await this.send('POST', completeUrl, { 'content-type': 'application/xml' }, Buffer.from(completeXml, 'utf8'));
      if (!completeRes.ok) await this.refused(completeRes, `complete multipart upload for ${key}`);
      await completeRes.body?.cancel();
    } catch (error) {
      const abortUrl = this.url(key);
      abortUrl.searchParams.set('uploadId', uploadId);
      await this.send('DELETE', abortUrl, {})
        .then((r) => r.body?.cancel())
        .catch(() => {});
      throw error;
    }
  }

  /** Store the bytes under the key, replacing whatever was there. Automatically uses multipart upload past the configured threshold. */
  async put(key: string, bytes: Uint8Array, type = 'application/octet-stream'): Promise<void> {
    const threshold = this.location.multipartThresholdBytes ?? DEFAULT_MULTIPART_THRESHOLD;
    if (bytes.byteLength > threshold) {
      await this.putMultipart(key, bytes, type);
      return;
    }
    const response = await this.send('PUT', this.url(key), { 'content-type': type }, bytes, this.location.unsignedPayload === true);
    if (!response.ok) await this.refused(response, `store ${key}`);
    await response.body?.cancel();
  }

  /** Inspect an object's metadata without reading its bytes; undefined when there is none. */
  async head(key: string): Promise<{ readonly size: number; readonly contentType?: string; readonly etag?: string } | undefined> {
    const response = await this.send('HEAD', this.url(key), {});
    await response.body?.cancel();
    if (response.status === 404) return undefined;
    if (!response.ok) await this.refused(response, `inspect ${key}`);
    const length = Number(response.headers.get('content-length'));
    const contentType = response.headers.get('content-type') ?? undefined;
    const etag = response.headers.get('etag') ?? undefined;
    return {
      size: Number.isSafeInteger(length) && length >= 0 ? length : 0,
      ...(contentType ? { contentType } : {}),
      ...(etag ? { etag } : {}),
    };
  }

  /** The object, or the range of it asked for (`bytes=0-99`); undefined when there is none. */
  async get(key: string, range?: string): Promise<BucketRead | undefined> {
    const response = await this.send('GET', this.url(key), range ? { range } : {});
    if (response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    if ((response.status !== 200 && response.status !== 206) || !response.body) await this.refused(response, `read ${key}`);
    const length = Number(response.headers.get('content-length'));
    return {
      status: response.status as 200 | 206,
      body: response.body!,
      ...(Number.isSafeInteger(length) && length >= 0 && response.headers.has('content-length') ? { length } : {}),
      ...(response.headers.get('content-range') ? { contentRange: response.headers.get('content-range')! } : {}),
      ...(response.headers.get('etag') ? { etag: response.headers.get('etag')! } : {}),
    };
  }

  /** The whole object's bytes, or undefined when there is none. */
  async bytes(key: string): Promise<Uint8Array | undefined> {
    const read = await this.get(key);
    return read ? new Uint8Array(await new Response(read.body).arrayBuffer()) : undefined;
  }

  /**
   * The whole object's bytes when it weighs at most `most`; otherwise how much it weighs (or, where the bucket will
   * not say, that it weighs more), with no more than `most` + 1 bytes read off the wire. Undefined when there is none.
   */
  async bytesAtMost(key: string, most: number): Promise<{ bytes: Uint8Array } | { over: number } | undefined> {
    const response = await this.send('GET', this.url(key), { range: `bytes=0-${most}` });
    if (response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    // A range from 0 is unsatisfiable only for an object with no bytes at all.
    if (response.status === 416) {
      await response.body?.cancel();
      return { bytes: new Uint8Array() };
    }
    if ((response.status !== 200 && response.status !== 206) || !response.body) await this.refused(response, `read ${key}`);
    const whole = Number(/\/(\d+)$/.exec(response.headers.get('content-range') ?? '')?.[1] ?? NaN);
    if (Number.isSafeInteger(whole) && whole > most) {
      await response.body!.cancel();
      return { over: whole };
    }
    // A bucket that ignored the range sends the whole object: read no further than one byte past the most.
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > most) {
        await reader.cancel();
        return { over: size };
      }
      chunks.push(value);
    }
    return { bytes: new Uint8Array(Buffer.concat(chunks)) };
  }

  /** Remove the object; one already gone is not an error. */
  async delete(key: string): Promise<void> {
    const response = await this.send('DELETE', this.url(key), {});
    if (!response.ok && response.status !== 404) await this.refused(response, `delete ${key}`);
    await response.body?.cancel();
  }

  /** One page of the objects under a prefix (ListObjectsV2), at most `most` of them, and the token for the next. */
  async list(prefix: string, continuation?: string, most?: number): Promise<{ objects: BucketObject[]; next?: string }> {
    const url = new URL(this.base);
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', prefix);
    if (continuation) url.searchParams.set('continuation-token', continuation);
    if (most !== undefined) url.searchParams.set('max-keys', String(most));
    const response = await this.send('GET', url, {});
    if (!response.ok) await this.refused(response, `list ${prefix}`);
    const xml = await response.text();
    const objects: BucketObject[] = [];
    for (const [, entry] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = tag(entry, 'Key');
      if (key === undefined) continue;
      objects.push({ key, size: Number(tag(entry, 'Size') ?? 0), lastModified: new Date(tag(entry, 'LastModified') ?? 0) });
    }
    const next = tag(xml, 'IsTruncated') === 'true' ? tag(xml, 'NextContinuationToken') : undefined;
    return { objects, ...(next ? { next } : {}) };
  }

  /**
   * A GET of the object anyone may follow for `seconds`, its reply's type and
   * disposition fixed by the signature (`response-content-type`,
   * `response-content-disposition`), so the bucket answers as the server would.
   */
  async presign(key: string, seconds: number, reply: { type?: string; disposition?: string } = {}): Promise<string> {
    const url = this.url(key);
    if (reply.type) url.searchParams.set('response-content-type', reply.type);
    if (reply.disposition) url.searchParams.set('response-content-disposition', reply.disposition);
    url.searchParams.set('response-cache-control', 'private, no-store');
    return presignUrl({ method: 'GET', url, expiresSeconds: seconds }, await this.place()).href;
  }

  /**
   * A direct-to-bucket PUT anyone holding the URL and exact signed headers may
   * perform until it expires. Signing `content-type` and `content-length` locks
   * the MIME type and byte size at the storage provider so a browser cannot
   * substitute an arbitrary payload or exceed its upload quota.
   */
  async presignPut(
    key: string,
    seconds: number,
    upload: { readonly contentType: string; readonly contentLength: number; readonly checksumSha256?: string },
  ): Promise<{
    readonly url: string;
    readonly method: 'PUT';
    readonly headers: Readonly<Record<string, string>>;
    readonly expiresAt: string;
  }> {
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 604_800) {
      throw new RangeError('Presigned upload expiry must be between 1 and 604800 seconds.');
    }
    const contentType = upload.contentType.trim();
    if (!contentType || /[\r\n]/.test(contentType)) {
      throw new RangeError('Presigned upload contentType must be a single-line non-empty MIME type.');
    }
    if (!Number.isSafeInteger(upload.contentLength) || upload.contentLength < 0) {
      throw new RangeError('Presigned upload contentLength must be a non-negative safe integer.');
    }
    const headers: Record<string, string> = {
      'content-type': contentType,
      'content-length': String(upload.contentLength),
    };
    if (upload.checksumSha256 !== undefined) {
      const checksum = upload.checksumSha256.trim();
      if (!checksum || /[\r\n]/.test(checksum)) {
        throw new RangeError('Presigned upload checksumSha256 must be a single-line non-empty value.');
      }
      headers['x-amz-checksum-sha256'] = checksum;
    }
    const place = await this.place();
    const url = presignUrl({ method: 'PUT', url: this.url(key), expiresSeconds: Math.floor(seconds), headers }, place).href;
    const expiresAt = new Date(place.now.getTime() + Math.floor(seconds) * 1000).toISOString();
    return { url, method: 'PUT', headers: Object.freeze(headers), expiresAt };
  }

  /** Initiate an S3/R2 multipart upload for direct client-to-bucket uploads exceeding single-PUT limits. */
  async createMultipartUpload(key: string, contentType = 'application/octet-stream'): Promise<{ readonly uploadId: string }> {
    const cleanType = contentType.trim();
    if (!cleanType || /[\r\n]/.test(cleanType)) {
      throw new RangeError('Multipart upload contentType must be a single-line non-empty MIME type.');
    }
    const initUrl = this.url(key);
    initUrl.searchParams.set('uploads', '');
    const initRes = await this.send('POST', initUrl, { 'content-type': cleanType });
    if (!initRes.ok) await this.refused(initRes, `start multipart upload for ${key}`);
    const initXml = await initRes.text();
    const uploadId = tag(initXml, 'UploadId');
    if (!uploadId) throw new BucketError(`The bucket "${this.location.name}" returned no UploadId for ${key}.`, 502);
    return { uploadId };
  }

  /** Sign a direct-to-bucket `PUT` URL for one part (`1..10000`) of an active multipart upload. */
  async presignPart(
    key: string,
    uploadId: string,
    partNumber: number,
    seconds: number,
    upload: { readonly contentLength?: number; readonly checksumSha256?: string } = {},
  ): Promise<{
    readonly partNumber: number;
    readonly url: string;
    readonly method: 'PUT';
    readonly headers: Readonly<Record<string, string>>;
    readonly expiresAt: string;
  }> {
    if (!uploadId || /[\r\n]/.test(uploadId)) {
      throw new RangeError('Multipart uploadId must be a non-empty single-line string.');
    }
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
      throw new RangeError('Multipart partNumber must be an integer between 1 and 10000.');
    }
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 604_800) {
      throw new RangeError('Presigned part expiry must be between 1 and 604800 seconds.');
    }
    const headers: Record<string, string> = {};
    if (upload.contentLength !== undefined) {
      if (!Number.isSafeInteger(upload.contentLength) || upload.contentLength < 0) {
        throw new RangeError('Presigned part contentLength must be a non-negative safe integer.');
      }
      headers['content-length'] = String(upload.contentLength);
    }
    if (upload.checksumSha256 !== undefined) {
      const checksum = upload.checksumSha256.trim();
      if (!checksum || /[\r\n]/.test(checksum)) {
        throw new RangeError('Presigned part checksumSha256 must be a single-line non-empty value.');
      }
      headers['x-amz-checksum-sha256'] = checksum;
    }
    const url = this.url(key);
    url.searchParams.set('partNumber', String(partNumber));
    url.searchParams.set('uploadId', uploadId);
    const place = await this.place();
    const signedUrl = presignUrl({ method: 'PUT', url, expiresSeconds: Math.floor(seconds), headers }, place).href;
    const expiresAt = new Date(place.now.getTime() + Math.floor(seconds) * 1000).toISOString();
    return { partNumber, url: signedUrl, method: 'PUT', headers: Object.freeze(headers), expiresAt };
  }

  /** Complete a multipart upload from its uploaded part numbers and ETags. */
  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: readonly { readonly partNumber: number; readonly etag: string }[],
  ): Promise<void> {
    if (!uploadId || /[\r\n]/.test(uploadId)) {
      throw new RangeError('Multipart uploadId must be a non-empty single-line string.');
    }
    if (!parts.length) throw new RangeError('Multipart completion requires at least one uploaded part.');
    const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const completeXml =
      '<CompleteMultipartUpload>' +
      ordered
        .map((p) => {
          if (!Number.isSafeInteger(p.partNumber) || p.partNumber < 1 || p.partNumber > 10_000) {
            throw new RangeError(`Invalid multipart partNumber ${p.partNumber}.`);
          }
          return `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`;
        })
        .join('') +
      '</CompleteMultipartUpload>';
    const completeUrl = this.url(key);
    completeUrl.searchParams.set('uploadId', uploadId);
    const completeRes = await this.send('POST', completeUrl, { 'content-type': 'application/xml' }, Buffer.from(completeXml, 'utf8'));
    if (!completeRes.ok) await this.refused(completeRes, `complete multipart upload for ${key}`);
    await completeRes.body?.cancel();
  }

  /** Abort an in-progress multipart upload, releasing any uploaded part storage. */
  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    if (!uploadId || /[\r\n]/.test(uploadId)) return;
    const abortUrl = this.url(key);
    abortUrl.searchParams.set('uploadId', uploadId);
    await this.send('DELETE', abortUrl, {})
      .then((r) => r.body?.cancel())
      .catch(() => {});
  }
}
