/** Bounded local input for both offline OpenAPI tools. */
import { constants } from 'node:fs';
import { open, lstat } from 'node:fs/promises';

const MAX_BYTES = 16 * 1_048_576;
class ComparisonFileError extends Error {}
const fail = (which: string, reason: string): never => {
  throw new ComparisonFileError(`${which === 'input' ? 'OpenAPI client' : 'OpenAPI comparison'}: ${which} ${reason}.`);
};

export async function readDocument(path: string, which: 'previous' | 'current' | 'input'): Promise<unknown> {
  if (
    typeof path !== 'string' ||
    !path.length ||
    path.includes('\0') ||
    (/^[a-z][a-z0-9+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path))
  ) {
    return fail(which, 'must be a local regular-file path, not a URL');
  }
  const safeFlags = [constants.O_NOFOLLOW, constants.O_NONBLOCK].every(
    (flag) => typeof flag === 'number' && Number.isInteger(flag) && flag !== 0,
  );
  if (!safeFlags && which === 'input' && process.platform === 'win32') {
    if (!(await lstat(path).catch(() => null))?.isFile()) return fail(which, 'must be a regular file');
  } else if (!safeFlags) {
    return fail(which, 'file comparison is unsupported on this platform; safe no-follow and nonblocking file opens are required');
  }
  // NOFOLLOW refuses a final symlink; NONBLOCK prevents a FIFO open from
  // waiting for a writer before fstat can reject it. All reads use this fd.
  const handle = await open(path, constants.O_RDONLY | (safeFlags ? constants.O_NOFOLLOW | constants.O_NONBLOCK : 0)).catch(() =>
    fail(which, 'file could not be opened; check that it exists, is readable and is not a symlink'),
  );
  let data: Buffer;
  try {
    const before = await handle.stat();
    if (!before.isFile()) return fail(which, 'must be a regular file');
    if (before.size > MAX_BYTES) return fail(which, 'file exceeds the 16 MiB limit');
    // One extra byte detects growth beyond the cap without unbounded readFile.
    const buffer = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_BYTES) return fail(which, 'file exceeds the 16 MiB limit');
    const after = await handle.stat();
    if (after.size !== before.size || length !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      return fail(which, 'file changed while reading; retry with a stable file');
    }
    data = buffer.subarray(0, length);
  } catch (error) {
    if (error instanceof ComparisonFileError) throw error;
    return fail(which, 'file could not be read; retry with a stable readable file');
  } finally {
    await handle.close().catch(() => fail(which, 'file could not be closed'));
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    return fail(which, 'file must contain valid UTF-8 JSON');
  }
}
