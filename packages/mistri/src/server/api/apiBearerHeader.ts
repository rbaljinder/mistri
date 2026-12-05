/** Private transport extraction only, never credential verification. Consume
 * Node rawHeaders so duplicate Authorization fields cannot disappear in its
 * normalized header map. Cookies and query parameters are not inputs. */
import { isProxy } from 'node:util/types';
import { apiTokenSecretId } from './apiTokenSecret.js';

const LONE_SURROGATE_RE = /\p{Cs}/u;

// RFC 9110 HTTP token char lookup table (0..127)
const TOKEN_CHAR = new Uint8Array(128);
for (const ch of "!#$%&'*+-.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz") {
  TOKEN_CHAR[ch.charCodeAt(0)] = 1;
}

function isValidHeaderName(name: string): boolean {
  const len = name.length;
  if (len === 0) return false;
  for (let i = 0; i < len; i++) {
    const c = name.charCodeAt(i);
    if (c >= 128 || TOKEN_CHAR[c] !== 1) return false;
  }
  return true;
}

function isValidHeaderValue(value: string): boolean {
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    if (c === 13 || c === 10 || c === 0) return false;
    if (c >= 0xd800 && c <= 0xdfff) {
      return !LONE_SURROGATE_RE.test(value);
    }
  }
  return true;
}

export function readApiBearerHeader(rawHeaders: unknown): Readonly<{ tokenId: string; credential: string }> {
  try {
    if (
      !Array.isArray(rawHeaders) ||
      isProxy(rawHeaders) ||
      Object.getPrototypeOf(rawHeaders) !== Array.prototype ||
      rawHeaders.length % 2 ||
      rawHeaders.length > 512 ||
      Reflect.ownKeys(rawHeaders).length !== rawHeaders.length + 1
    )
      throw new Error();
    let authorization: string | undefined;
    let bytes = 2;
    for (let index = 0; index < rawHeaders.length; index += 2) {
      const nameDesc = Object.getOwnPropertyDescriptor(rawHeaders, index);
      const valueDesc = Object.getOwnPropertyDescriptor(rawHeaders, index + 1);
      if (!nameDesc?.enumerable || !Object.hasOwn(nameDesc, 'value') || !valueDesc?.enumerable || !Object.hasOwn(valueDesc, 'value'))
        throw new Error();
      const name = nameDesc.value;
      const value = valueDesc.value;
      if (typeof name !== 'string' || !isValidHeaderName(name) || typeof value !== 'string' || !isValidHeaderValue(value))
        throw new Error();
      bytes += name.length + value.length + 6;
      if (bytes > 65536) throw new Error();
      if (name.length === 13 && (name === 'Authorization' || name === 'authorization' || name.toLowerCase() === 'authorization')) {
        if (authorization !== undefined) throw new Error();
        authorization = value;
      }
    }
    // Scheme is case-insensitive; the supported credential spelling is exact.
    // No trimming, tab separators, comma lists or alternate token locations.
    if (authorization === undefined || authorization.length < 7) throw new Error();
    if (!authorization.startsWith('Bearer ') && !/^Bearer /i.test(authorization)) throw new Error();
    const credential = authorization.slice(7);
    return Object.freeze({ tokenId: apiTokenSecretId(credential), credential });
  } catch {
    throw new TypeError('An unambiguous API bearer credential is required.');
  }
}
