/**
 * Rotation keyrings for `MISTRI_SECRETS_KEY` and `MISTRI_FORM_KEY`.
 *
 * New values are always sealed or signed under the primary key. Retired keys
 * listed in `*_PREVIOUS` (comma-separated, each at least 32 UTF-8 bytes) are
 * accepted when opening or verifying existing values during a rolling deploy
 * or re-encryption window, and dropped once removed from the environment.
 */

const MIN_KEY_BYTES = 32;
const MAX_PREVIOUS_KEYS = 8;

/** Parse a comma-separated `*_PREVIOUS` key list, validating minimum byte length and bounding key count. */
export function parsePreviousKeys(raw: string | undefined, varName: string): readonly string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const entries = raw.split(',').map((entry) => entry.trim());
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry || Buffer.byteLength(entry, 'utf8') < MIN_KEY_BYTES) {
      throw new Error(
        `${varName} contains an entry shorter than ${MIN_KEY_BYTES} bytes; list retired keys comma-separated, each at least ${MIN_KEY_BYTES} bytes.`,
      );
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      keys.push(entry);
    }
  }
  if (keys.length > MAX_PREVIOUS_KEYS) {
    throw new Error(`${varName} lists more than ${MAX_PREVIOUS_KEYS} retired keys; remove older keys once rotation completes.`);
  }
  return keys;
}

/** Primary key followed by any distinct retired keys from `previousRaw`; throws `missing()` if primary is absent or short. */
export function keyringSecrets(
  primary: string | undefined,
  previousRaw: string | undefined,
  previousVarName: string,
  missing: () => Error,
): readonly string[] {
  if (typeof primary !== 'string' || Buffer.byteLength(primary, 'utf8') < MIN_KEY_BYTES) throw missing();
  const previous = parsePreviousKeys(previousRaw, previousVarName).filter((key) => key !== primary);
  return previous.length ? [primary, ...previous] : [primary];
}

/** Primary key (when valid) followed by any distinct retired keys from `previousRaw`; returns empty when neither is set. */
export function optionalKeyringSecrets(
  primary: string | undefined,
  previousRaw: string | undefined,
  previousVarName: string,
): readonly string[] {
  const validPrimary = typeof primary === 'string' && Buffer.byteLength(primary, 'utf8') >= MIN_KEY_BYTES ? primary : undefined;
  const previous = parsePreviousKeys(previousRaw, previousVarName).filter((key) => key !== validPrimary);
  return validPrimary !== undefined ? (previous.length ? [validPrimary, ...previous] : [validPrimary]) : previous;
}
