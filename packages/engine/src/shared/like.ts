/**
 * The pattern behind `contains`, `starts with` and `ends with`.
 *
 * A user typing `contains 50%` means a literal percent sign. Interpolated
 * straight into a LIKE pattern it becomes a wildcard, so the search matches
 * every row and the tool reports a hit on data that does not contain the
 * value — the worst shape of wrong answer, because nothing about it looks
 * like a failure. `a_c` matching `abc` is the same bug, quieter.
 *
 * So the value is escaped and the statement declares an escape character.
 * `#` rather than the conventional backslash: engines differ on backslash escapes
 * inside string literals, which would make the `ESCAPE` clause itself
 * dialect-specific text.
 *
 * Lives in shared/ because the SQL the adapters compile and the SQL the query
 * bar *shows* you have to agree — a preview that promises a wildcard the
 * compiler escapes is a lie in the one place the tool is teaching.
 */
export const LIKE_ESCAPE = '#';

/** The wildcards, plus the escape character itself, which must escape too. */
const SPECIAL = /[#%_]/g;

export function likePattern(value: unknown, op: 'contains' | 'startsWith' | 'endsWith'): string {
  const literal = String(value ?? '').replace(SPECIAL, (ch) => `${LIKE_ESCAPE}${ch}`);
  if (op === 'startsWith') return `${literal}%`;
  if (op === 'endsWith') return `%${literal}`;
  return `%${literal}%`;
}

/**
 * A pattern somebody wrote whole (`like`), with an escape at its very end read as the character itself: `50#` is
 * `50##`. An escape escapes what follows it, so a last one on its own says nothing, and the engines part over it.
 * SQLite matches no row. PostgreSQL refuses the statement (22025), and only once a value has matched everything
 * before the escape, so the refusal told of rows the read may not show.
 */
export function wholeLikePattern(value: unknown): string {
  const pattern = String(value ?? '');
  let start = pattern.length;
  while (start > 0 && pattern[start - 1] === LIKE_ESCAPE) start -= 1;
  return (pattern.length - start) % 2 ? `${pattern}${LIKE_ESCAPE}` : pattern;
}
