/**
 * An App's moved addresses (`ui.redirects: { '/old/:id': '/new/:id' | { to, status } }`)
 * and internal path aliases (`ui.rewrites: { '/blog/*': '/posts/*' }`).
 *
 * One pattern grammar for the three who read it: the parser (shape), the server (matching,
 * in serveShell) and `mistri check --routes` (what each one means against the App's routes),
 * so a rule the check passes is one the server follows.
 *
 * A pattern is an in-App path of literal segments, `:name` segments (matching one segment),
 * and an optional trailing `*` segment (matching one or more remaining segments). Redirects
 * also support explicit status codes (`301 | 302 | 307 | 308`, default `308`) and vetted
 * external `https://` destinations (attested in `authority.lock`). Rewrites stay strictly
 * inside the App.
 */
import { readAppSegments, RESERVED_PATHS, type AddressBook } from './appAddress.js';

export type RedirectStatus = 301 | 302 | 307 | 308;
type AppRedirectTarget = string | { readonly to: string; readonly status?: RedirectStatus };
export type AppRedirects = Readonly<Record<string, AppRedirectTarget>>;
export type AppRewrites = Readonly<Record<string, string>>;

interface MatchedRedirect {
  readonly to: string;
  readonly status: RedirectStatus;
  readonly external: boolean;
}

const MAX_REDIRECTS = 100;
const REDIRECT_STATUSES = new Set<number>([301, 302, 307, 308]);
const SEGMENT = /^(?:[A-Za-z0-9._~%-]+|:[A-Za-z_][A-Za-z0-9_]*|\*)$/;

const segmentsOf = (path: string): string[] => path.split('/').filter(Boolean);
const isParam = (segment: string): boolean => segment.startsWith(':');
const isWildcard = (segment: string): boolean => segment === '*';

const targetOf = (entry: AppRedirectTarget): string => (typeof entry === 'string' ? entry : entry.to);
const statusOf = (entry: AppRedirectTarget): RedirectStatus => (typeof entry === 'string' ? 308 : (entry.status ?? 308));
const isExternalUrl = (text: string): boolean => /^https:\/\//i.test(text);

/** Parse a vetted external `https://` redirect destination, preserving `:name` / `*` tokens in its pathname. */
function externalUrlProblem(text: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^https:\/\//i.test(text)) return 'must use "https://" for an external redirect';
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return 'is not a valid https:// URL';
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) return 'must be a valid https:// URL with a host';
  if (parsed.username || parsed.password) return 'must not include embedded credentials';
  const parts = segmentsOf(parsed.pathname);
  const starAt = parts.findIndex(isWildcard);
  if (starAt >= 0 && starAt !== parts.length - 1) return 'places "*" before the end of the path';
  return undefined;
}

/** Whether `text` is an in-App path pattern: a leading `/`, no query, fragment, empty or odd segment, no trailing `/`, `*` only last. */
function patternProblem(text: unknown): string | undefined {
  if (typeof text !== 'string' || !text.startsWith('/')) return 'is not a path starting with "/"';
  if (text === '/') return undefined;
  if (text.endsWith('/')) return 'ends with "/"';
  const parts = text.slice(1).split('/');
  if (!parts.every((segment) => SEGMENT.test(segment)))
    return 'has a segment that is not a word, an id, a ":name" or a trailing "*" (no "?", "#", empty segment or spaces)';
  const starAt = parts.findIndex(isWildcard);
  if (starAt >= 0 && starAt !== parts.length - 1) return 'places "*" before the end of the path (only a trailing "/*" is allowed)';
  return undefined;
}

function targetSegments(target: string): string[] {
  if (isExternalUrl(target)) return segmentsOf(new URL(target).pathname);
  return segmentsOf(target);
}

/** `ui.redirects`, read: each source an in-App path pattern, each target an in-App path or `https://` URL (string or `{ to, status }`). */
export function parseRedirects(raw: unknown, where: string): AppRedirects {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Error(`${where}: "ui.redirects" is not an object of old path → new path: { '/old/:id': '/new/:id' }.`);
  const entries = Object.entries(raw as Record<string, unknown>);
  if (!entries.length || entries.length > MAX_REDIRECTS)
    throw new Error(
      `${where}: "ui.redirects" holds ${entries.length ? `more than ${MAX_REDIRECTS}` : 'none'}; say one to ${MAX_REDIRECTS} moved addresses.`,
    );
  const out: Record<string, AppRedirectTarget> = {};
  for (const [source, entry] of entries) {
    const bad = patternProblem(source);
    if (bad || source === '/') throw new Error(`${where}: ui.redirects "${source}" ${bad ?? 'is the home, which cannot be moved'}.`);
    let target: string;
    let status: RedirectStatus | undefined;
    if (typeof entry === 'string') {
      target = entry;
    } else if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      const badKey = Object.keys(rec).find((key) => key !== 'to' && key !== 'status');
      if (badKey) throw new Error(`${where}: ui.redirects "${source}" has unknown key "${badKey}"; it takes "to" and optional "status".`);
      if (typeof rec.to !== 'string') throw new Error(`${where}: ui.redirects "${source}" must provide a string "to" destination.`);
      target = rec.to;
      if (rec.status !== undefined) {
        if (typeof rec.status !== 'number' || !REDIRECT_STATUSES.has(rec.status))
          throw new Error(`${where}: ui.redirects "${source}" status must be 301, 302, 307, or 308.`);
        status = rec.status as RedirectStatus;
      }
    } else {
      throw new Error(`${where}: ui.redirects "${source}" goes to ${JSON.stringify(entry)}, which is not a path or { to, status }.`);
    }
    const wrong = isExternalUrl(target) || /^[a-z][a-z0-9+.-]*:/i.test(target) ? externalUrlProblem(target) : patternProblem(target);
    if (wrong) throw new Error(`${where}: ui.redirects "${source}" goes to ${JSON.stringify(target)}, which ${wrong}.`);
    const sourceParts = segmentsOf(source);
    const names = new Set(sourceParts.filter(isParam));
    const hasWildcard = sourceParts.some(isWildcard);
    const destParts = targetSegments(target);
    const stray = destParts.find((segment) => isParam(segment) && !names.has(segment));
    if (stray) throw new Error(`${where}: ui.redirects "${source}" goes to "${target}", which names ${stray} the source does not hold.`);
    if (destParts.some(isWildcard) && !hasWildcard)
      throw new Error(`${where}: ui.redirects "${source}" goes to "${target}", which uses "*" without a trailing "/*" in the source.`);
    out[source] = typeof entry === 'string' ? target : Object.freeze({ to: target, ...(status !== undefined ? { status } : {}) });
  }
  return Object.freeze(out);
}

/** `ui.rewrites`, read: internal path aliases `{ '/blog/*': '/posts/*' }`, staying strictly within the App. */
export function parseRewrites(raw: unknown, where: string): AppRewrites {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Error(`${where}: "ui.rewrites" is not an object of public path → internal path: { '/blog/*': '/posts/*' }.`);
  const entries = Object.entries(raw as Record<string, unknown>);
  if (!entries.length || entries.length > MAX_REDIRECTS)
    throw new Error(
      `${where}: "ui.rewrites" holds ${entries.length ? `more than ${MAX_REDIRECTS}` : 'none'}; say one to ${MAX_REDIRECTS} internal rewrites.`,
    );
  const out: Record<string, string> = {};
  for (const [source, target] of entries) {
    const bad = patternProblem(source);
    if (bad || source === '/') throw new Error(`${where}: ui.rewrites "${source}" ${bad ?? 'is the home, which cannot be rewritten'}.`);
    const wrong = patternProblem(target);
    if (wrong) throw new Error(`${where}: ui.rewrites "${source}" goes to ${JSON.stringify(target)}, which ${wrong}.`);
    const sourceParts = segmentsOf(source);
    const names = new Set(sourceParts.filter(isParam));
    const hasWildcard = sourceParts.some(isWildcard);
    const destParts = segmentsOf(target as string);
    const stray = destParts.find((segment) => isParam(segment) && !names.has(segment));
    if (stray) throw new Error(`${where}: ui.rewrites "${source}" goes to "${target}", which names ${stray} the source does not hold.`);
    if (destParts.some(isWildcard) && !hasWildcard)
      throw new Error(`${where}: ui.rewrites "${source}" goes to "${target}", which uses "*" without a trailing "/*" in the source.`);
    out[source] = target as string;
  }
  return Object.freeze(out);
}

/** The values a pattern's `:name` and trailing `*` segments capture, or undefined when the address does not match. */
function matchPattern(pattern: string, segments: readonly string[]): Map<string, string> | undefined {
  const parts = segmentsOf(pattern);
  const hasStar = parts.length > 0 && isWildcard(parts[parts.length - 1]!);
  if (hasStar) {
    if (segments.length < parts.length) return undefined;
  } else if (parts.length !== segments.length) {
    return undefined;
  }
  const taken = new Map<string, string>();
  for (let at = 0; at < parts.length; at++) {
    const part = parts[at]!;
    if (isWildcard(part)) {
      taken.set('*', segments.slice(at).join('/'));
      break;
    }
    if (isParam(part)) taken.set(part, segments[at]!);
    else if (part !== segments[at]) return undefined;
  }
  return taken;
}

function substitutePath(target: string, taken: ReadonlyMap<string, string>): string {
  const joined = segmentsOf(target)
    .map((part) => (isParam(part) || isWildcard(part) ? taken.get(part)! : part))
    .join('/');
  return joined ? `/${joined}` : '';
}

function substituteTarget(target: string, taken: ReadonlyMap<string, string>): { to: string; external: boolean } {
  if (!isExternalUrl(target)) return { to: substitutePath(target, taken), external: false };
  const url = new URL(target);
  const path = substitutePath(url.pathname, taken);
  url.pathname = path || '/';
  return { to: url.toString(), external: true };
}

/**
 * Where an address (the segments after the App's id, still escaped) has moved to, including status code and whether
 * the target is an external `https://` URL.
 */
export function matchedRedirect(redirects: AppRedirects | undefined, segments: readonly string[]): MatchedRedirect | undefined {
  if (!redirects) return undefined;
  for (const [source, entry] of Object.entries(redirects)) {
    const taken = matchPattern(source, segments);
    if (taken) {
      const { to, external } = substituteTarget(targetOf(entry), taken);
      return { to, status: statusOf(entry), external };
    }
  }
  return undefined;
}

/**
 * Where an address (the segments after the App's id, still escaped) has moved to: the first redirect whose source it
 * matches, said as an in-App path (or `https://` URL), or undefined where none does. The caller adds the App's id and the query.
 */
export function redirectedTo(redirects: AppRedirects | undefined, segments: readonly string[]): string | undefined {
  return matchedRedirect(redirects, segments)?.to;
}

/** Internal rewrite destination for an address (the segments after the App's id), or undefined if no rewrite matches. */
export function rewrittenTo(rewrites: AppRewrites | undefined, segments: readonly string[]): string | undefined {
  if (!rewrites) return undefined;
  for (const [source, target] of Object.entries(rewrites)) {
    const taken = matchPattern(source, segments);
    if (taken) return substitutePath(target, taken);
  }
  return undefined;
}

/** External `https://` redirect origins declared in `ui.redirects`, sorted for `authority.lock` attestation. */
export function externalRedirectFacts(redirects: AppRedirects | undefined): Array<{ source: string; origin: string }> {
  if (!redirects) return [];
  const out: Array<{ source: string; origin: string }> = [];
  for (const [source, entry] of Object.entries(redirects)) {
    const target = targetOf(entry);
    if (isExternalUrl(target)) {
      out.push({ source, origin: new URL(target).origin });
    }
  }
  return out.sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
}

/** A pattern as an address that would match it, each `:name` or `*` standing as `1`: what the check asks the routes about. */
const sample = (pattern: string): string[] => segmentsOf(pattern).map((part) => (isParam(part) || isWildcard(part) ? '1' : part));

/**
 * What `mistri check --routes` refuses in `ui.redirects`, one sentence each: a target that is not a route the App
 * answers to, a redirect to a redirect (a chain, or a cycle), and a source that is a live route's address, which the
 * redirect would shadow.
 */
export function redirectProblems(redirects: AppRedirects | undefined, book: AddressBook): string[] {
  if (!redirects) return [];
  const problems: string[] = [];
  const sources = Object.keys(redirects);
  const live = new Set<string>([...book.routes.keys(), ...book.tables.keys(), ...book.pageBase.keys(), ...RESERVED_PATHS]);
  for (const [source, entry] of Object.entries(redirects)) {
    const target = targetOf(entry);
    const first = segmentsOf(source)[0]!;
    if (isParam(first) || isWildcard(first))
      problems.push(
        `ui.redirects "${source}": its first segment is a "${first}", which would move every address of the App. Start it with the word that moved.`,
      );
    else if (live.has(first))
      problems.push(
        `ui.redirects "${source}": "/${first}" is an address the App answers to (${describe(book, first)}), so the redirect would hide it. Remove the redirect, or move the page first.`,
      );
    if (isExternalUrl(target)) continue;
    const there = sample(target);
    const onward = sources.find((other) => matchPattern(other, there));
    if (onward)
      problems.push(
        onward === source || chainReaches(redirects, source, onward)
          ? `ui.redirects "${source}" goes round in a circle through "${onward}". A moved address goes to where it ends up, once.`
          : `ui.redirects "${source}" goes to "${target}", which is itself moved on by "${onward}": a redirect of a redirect. Point it at the final address.`,
      );
    else if (there.length && !book.routes.has(there[0]) && !readAppSegments(book, there))
      problems.push(
        `ui.redirects "${source}" goes to "${target}", which is not an address the App answers to. Point it at a route listed by "mistri check --routes".`,
      );
  }
  return problems;
}

/** What `mistri check --routes` refuses in `ui.rewrites`: shadowing a live route, chaining/cycling, or missing target. */
export function rewriteProblems(rewrites: AppRewrites | undefined, book: AddressBook): string[] {
  if (!rewrites) return [];
  const problems: string[] = [];
  const sources = Object.keys(rewrites);
  const live = new Set<string>([...book.routes.keys(), ...book.tables.keys(), ...book.pageBase.keys(), ...RESERVED_PATHS]);
  for (const [source, target] of Object.entries(rewrites)) {
    const first = segmentsOf(source)[0]!;
    if (isParam(first) || isWildcard(first))
      problems.push(
        `ui.rewrites "${source}": its first segment is "${first}", which would shadow every address of the App. Start it with a literal prefix.`,
      );
    else if (live.has(first))
      problems.push(
        `ui.rewrites "${source}": "/${first}" is an address the App answers to (${describe(book, first)}), so the rewrite would hide it.`,
      );
    const there = sample(target);
    const onward = sources.find((other) => matchPattern(other, there));
    if (onward)
      problems.push(
        `ui.rewrites "${source}" rewrites to "${target}", which matches "${onward}". Point it directly at the final internal route.`,
      );
    else if (there.length && !book.routes.has(there[0]) && !readAppSegments(book, there))
      problems.push(
        `ui.rewrites "${source}" goes to "${target}", which is not an address the App answers to. Point it at a route listed by "mistri check --routes".`,
      );
  }
  return problems;
}

const describe = (book: AddressBook, segment: string): string =>
  book.routes.has(segment)
    ? 'a view or page'
    : book.tables.has(segment) || book.pageBase.has(segment)
      ? 'a resource or page of that name'
      : 'reserved';

/** Whether following `from`'s target and then each next redirect comes back to `from`. */
function chainReaches(redirects: AppRedirects, from: string, through: string): boolean {
  const seen = new Set<string>();
  for (let at: string | undefined = through; at && !seen.has(at);) {
    if (at === from) return true;
    seen.add(at);
    const target = targetOf(redirects[at]!);
    if (isExternalUrl(target)) break;
    at = Object.keys(redirects).find((other) => matchPattern(other, sample(target)));
  }
  return false;
}
