/** Private transport extraction only, never credential verification. Consume
 * Node rawHeaders so duplicate Authorization fields cannot disappear in its
 * normalized header map. Cookies and query parameters are not inputs. */
import { isProxy } from 'node:util/types';
import { apiTokenSecretId } from './apiTokenSecret.js';

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9a-z-]+(?![\s\S])/i;
const HEADER_BAD_VALUE_RE = /[\r\n\0]/;
const LONE_SURROGATE_RE = /\p{Cs}/u;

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
      if (
        typeof name !== 'string' ||
        !HEADER_NAME_RE.test(name) ||
        typeof value !== 'string' ||
        HEADER_BAD_VALUE_RE.test(value) ||
        LONE_SURROGATE_RE.test(value)
      )
        throw new Error();
      bytes += name.length + value.length + 6;
      if (bytes > 65536) throw new Error();
      if (name.length === 13 && name.toLowerCase() === 'authorization') {
        if (authorization !== undefined) throw new Error();
        authorization = value;
      }
    }
    // Scheme is case-insensitive; the supported credential spelling is exact.
    // No trimming, tab separators, comma lists or alternate token locations.
    if (authorization === undefined || !/^Bearer /i.test(authorization)) throw new Error();
    const credential = authorization.slice(7);
    return Object.freeze({ tokenId: apiTokenSecretId(credential), credential });
  } catch {
    throw new TypeError('An unambiguous API bearer credential is required.');
  }
}
