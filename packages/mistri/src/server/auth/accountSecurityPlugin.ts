/**
 * Gaps 836, 837, and 839: Account profile, image URL, and password policy guards
 * enforced inside Better Auth before any account mutation commits.
 *
 * - Gap 836: When `auth.profile.name === false`, `/update-user` refuses self-renaming
 *   (403 `PROFILE_NAME_LOCKED`); when allowed, successful renames write an entry to
 *   the tamper-evident `accountAudit` trail (`action: 'rename'`, `before`, `after`).
 * - Gap 839: Account `image` values must be `https://` URLs (or empty/null to clear);
 *   `javascript:`, `data:`, `http:`, and arbitrary strings are refused (400 `INVALID_IMAGE_URL`).
 *   When `auth.profile.image === false`, changing `image` is refused (403 `PROFILE_IMAGE_LOCKED`).
 * - Gap 837: Enforces `auth.password.minLength` and optional `auth.password.refuse: 'common'`
 *   (rejecting common/breached passwords, trivial sequences/repeats, and passwords containing
 *   the account's own email local-part or name) across sign-up, change-password, reset-password,
 *   and admin set-password routes.
 */
import type { AppPasswordPolicy, AppProfilePolicy } from '../../shared/appModel.js';
import type { AccountAuditStore } from './accountAudit.js';

/** Curated set of top breached/commonly guessed passwords (lowercase). */
const COMMON_PASSWORDS = new Set([
  '123456',
  '1234567',
  '12345678',
  '123456789',
  '1234567890',
  '01234567',
  '012345678',
  '0123456789',
  '98765432',
  '987654321',
  '11111111',
  '00000000',
  '12341234',
  '123123123',
  '1q2w3e4r',
  '1q2w3e4r5t',
  '1qaz2wsx',
  'q1w2e3r4',
  'qwerty12',
  'qwerty123',
  'qwertyui',
  'qwertyuiop',
  'asdfghjk',
  'asdfghjkl',
  'zxcvbnm1',
  'abcdefgh',
  'abcdef12',
  'password',
  'password1',
  'password12',
  'password123',
  'password1234',
  'password!',
  'p@ssword',
  'p@ssw0rd',
  'passw0rd',
  'pass1234',
  'admin123',
  'admin1234',
  'administrator',
  'welcome1',
  'welcome123',
  'letmein1',
  'letmein123',
  'changeme',
  'changeme1',
  'changeme123',
  'iloveyou',
  'iloveyou1',
  'sunshine',
  'princess',
  'football',
  'baseball',
  'dragon12',
  'monkey12',
  'trustno1',
  'superman',
  'qwertyui1',
  'abc12345',
  'abcd1234',
  'test1234',
  'testing1',
  'guest123',
  'default1',
  'mistri12',
  'mistri123',
]);

const SEQUENCES = [
  '01234567890123456789',
  '98765432109876543210',
  'abcdefghijklmnopqrstuvwxyz',
  'zyxwvutsrqponmlkjihgfedcba',
  'qwertyuiopasdfghjklzxcvbnm',
];

/** Validate an account `image` URL: only `https://` URLs up to 2048 chars with no control chars. */
export function isSafeAccountImageUrl(value: string): boolean {
  if (!value || value.length > 2048 || /[\p{Cc}\s]/u.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/** Check a candidate password against `auth.password` policy; returns an error reason or `undefined` if accepted. */
export function checkPasswordPolicy(
  password: string,
  policy: AppPasswordPolicy | undefined,
  account?: { email?: string; name?: string },
): { code: 'PASSWORD_TOO_SHORT' | 'PASSWORD_WEAK'; message: string } | undefined {
  const minLength = policy?.minLength ?? 8;
  if (password.length < minLength) {
    return {
      code: 'PASSWORD_TOO_SHORT',
      message: `Password must be at least ${minLength} characters.`,
    };
  }
  if (policy?.refuse !== 'common') return undefined;
  const lower = password.toLowerCase().trim();
  const compact = lower.replace(/[\s_-]+/g, '');
  if (COMMON_PASSWORDS.has(lower) || COMMON_PASSWORDS.has(compact)) {
    return {
      code: 'PASSWORD_WEAK',
      message: 'This password is too common. Choose a stronger, less predictable password.',
    };
  }
  // Reject single repeated character (e.g. "aaaaaaaaaaaa") or simple keyboard/alphabetical runs.
  if (new Set(lower).size <= 2) {
    return {
      code: 'PASSWORD_WEAK',
      message: 'This password is too simple. Use a mix of different characters.',
    };
  }
  if (SEQUENCES.some((seq) => seq.includes(lower))) {
    return {
      code: 'PASSWORD_WEAK',
      message: 'This password is a simple sequence. Choose a stronger password.',
    };
  }
  // Reject passwords containing the account's own email local-part or name (>= 3 chars).
  const fragments: string[] = [];
  if (typeof account?.email === 'string') {
    const email = account.email.trim().toLowerCase();
    const local = email.split('@')[0] ?? '';
    if (local.length >= 3) fragments.push(local);
    if (email.length >= 3) fragments.push(email);
  }
  if (typeof account?.name === 'string') {
    const name = account.name.trim().toLowerCase();
    if (name.length >= 3) fragments.push(name);
    for (const part of name.split(/\s+/)) {
      if (part.length >= 3) fragments.push(part);
    }
  }
  if (fragments.some((part) => lower.includes(part))) {
    return {
      code: 'PASSWORD_WEAK',
      message: 'Password must not contain your name or email address.',
    };
  }
  return undefined;
}

interface SecurityHookCtx {
  path?: string;
  body?: Record<string, unknown>;
  query?: Record<string, unknown>;
  context: {
    returned?: unknown;
    session?: { user?: { id?: string; email?: string; name?: string } } | null;
    newSession?: { user?: { id?: string; email?: string; name?: string } } | null;
    internalAdapter?: {
      findUserById?(id: string): Promise<{ email?: string; name?: string } | null>;
      findVerificationValue?(id: string): Promise<{ value: string; expiresAt: Date } | null>;
    };
  };
}

type ApiErrorClass = new (status: string, body: { code: string; message: string }) => Error;

const PASSWORD_ROUTES = new Set([
  '/sign-up/email',
  '/change-password',
  '/reset-password',
  '/admin/set-user-password',
  '/admin/create-user',
]);

/** Better Auth plugin enforcing profile lock/audit (836), https-only image URLs (839), and password strength (837). */
export function accountSecurityPlugin(options: {
  profile?: AppProfilePolicy;
  password?: AppPasswordPolicy;
  getAudit: () => AccountAuditStore | undefined;
  createAuthMiddleware: (handler: (ctx: SecurityHookCtx) => Promise<void>) => unknown;
  APIError: ApiErrorClass;
}) {
  const { profile, password, getAudit, createAuthMiddleware, APIError } = options;
  const previousNames = new WeakMap<object, { id: string; email: string; name: string }>();

  return {
    id: 'mistri-account-security',
    hooks: {
      before: [
        {
          matcher: (ctx: SecurityHookCtx) => ctx.path === '/update-user' || PASSWORD_ROUTES.has(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            const body = ctx.body;
            if (!body || typeof body !== 'object') return;
            const path = ctx.path ?? '';

            // Gap 836 & 839: profile name lock + https-only image URLs on /update-user.
            if (path === '/update-user') {
              if (Object.hasOwn(body, 'name') && body.name !== undefined) {
                if (profile?.name === false) {
                  throw new APIError('FORBIDDEN', {
                    code: 'PROFILE_NAME_LOCKED',
                    message: 'Account names are managed by an administrator and cannot be changed here.',
                  });
                }
                const user = ctx.context.session?.user;
                if (user && typeof user.id === 'string' && typeof user.email === 'string' && typeof user.name === 'string') {
                  previousNames.set(ctx, { id: user.id, email: user.email, name: user.name });
                }
              }
              if (Object.hasOwn(body, 'image') && body.image !== undefined) {
                if (profile?.image === false) {
                  throw new APIError('FORBIDDEN', {
                    code: 'PROFILE_IMAGE_LOCKED',
                    message: 'Account pictures cannot be changed here.',
                  });
                }
                if (body.image !== null && body.image !== '') {
                  if (typeof body.image !== 'string' || !isSafeAccountImageUrl(body.image)) {
                    throw new APIError('BAD_REQUEST', {
                      code: 'INVALID_IMAGE_URL',
                      message: 'Account picture must be a valid https:// URL.',
                    });
                  }
                }
              }
              return;
            }

            // Gap 839: also guard image on sign-up if supplied.
            if (
              path === '/sign-up/email' &&
              Object.hasOwn(body, 'image') &&
              body.image !== undefined &&
              body.image !== null &&
              body.image !== ''
            ) {
              if (typeof body.image !== 'string' || !isSafeAccountImageUrl(body.image)) {
                throw new APIError('BAD_REQUEST', {
                  code: 'INVALID_IMAGE_URL',
                  message: 'Account picture must be a valid https:// URL.',
                });
              }
            }

            // Gap 837: password policy enforcement.
            if (PASSWORD_ROUTES.has(path)) {
              const candidate =
                typeof body.newPassword === 'string' ? body.newPassword : typeof body.password === 'string' ? body.password : undefined;
              if (candidate !== undefined) {
                let account: { email?: string; name?: string };
                if (path === '/admin/create-user') {
                  account = {
                    email: typeof body.email === 'string' ? body.email : undefined,
                    name: typeof body.name === 'string' ? body.name : undefined,
                  };
                } else if (path === '/admin/set-user-password') {
                  const target =
                    typeof body.userId === 'string'
                      ? await ctx.context.internalAdapter?.findUserById?.(body.userId).catch(() => null)
                      : null;
                  account = { email: target?.email, name: target?.name };
                } else if (path === '/reset-password') {
                  const token =
                    typeof body.token === 'string' ? body.token : typeof ctx.query?.token === 'string' ? ctx.query.token : undefined;
                  const verification = token
                    ? await ctx.context.internalAdapter?.findVerificationValue?.(`reset-password:${token}`).catch(() => null)
                    : null;
                  const target =
                    verification && verification.expiresAt >= new Date()
                      ? await ctx.context.internalAdapter?.findUserById?.(verification.value).catch(() => null)
                      : null;
                  account = { email: target?.email, name: target?.name };
                } else {
                  const sessionUser = ctx.context.session?.user;
                  account = {
                    email: typeof body.email === 'string' ? body.email : sessionUser?.email,
                    name: typeof body.name === 'string' ? body.name : sessionUser?.name,
                  };
                }
                const problem = checkPasswordPolicy(candidate, password, account);
                if (problem) {
                  throw new APIError('BAD_REQUEST', problem);
                }
              }
            }
          }),
        },
      ],
      after: [
        {
          matcher: (ctx: SecurityHookCtx) => ctx.path === '/update-user',
          handler: createAuthMiddleware(async (ctx) => {
            const sessionUser = ctx.context.session?.user;
            const prev =
              previousNames.get(ctx) ??
              (sessionUser &&
              typeof sessionUser.id === 'string' &&
              typeof sessionUser.email === 'string' &&
              typeof sessionUser.name === 'string'
                ? { id: sessionUser.id, email: sessionUser.email, name: sessionUser.name }
                : undefined);
            if (!prev) return;
            previousNames.delete(ctx);
            const returned = ctx.context.returned;
            if (returned === undefined || returned instanceof Error) return;
            const nextName = typeof ctx.body?.name === 'string' ? ctx.body.name.trim() : undefined;
            if (!nextName || nextName === prev.name) return;
            const audit = getAudit();
            if (!audit) return;
            await audit
              .transaction(async () => {
                await audit.write({
                  action: 'rename',
                  actorId: prev.id,
                  actorEmail: prev.email,
                  principal: 'session',
                  targetId: prev.id,
                  targetEmail: prev.email,
                  before: { name: prev.name },
                  after: { name: nextName },
                });
              })
              .catch(() => undefined);
          }),
        },
      ],
    },
  };
}
