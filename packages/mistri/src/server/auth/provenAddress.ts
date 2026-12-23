/**
 * An address is proved by whoever reads its mail, and an account made before that belongs to whoever typed the
 * address. The two meet when the address is proved: a stranger may have signed up with it, chosen a password, and
 * waited for its owner to follow the genuine "Confirm your email" link, which made the stranger's password open the
 * owner's records. So what was set up before the proof does not outlive it unless the same person made both:
 *
 * - the confirmation link proves the address only in a browser signed in to that account. Anywhere else it asks for
 *   the account's password first (the sign-in screen, holding the link): the person who made the account has it, and
 *   its address's owner, who does not, chooses their own by a reset;
 * - a reset that came by mail proves the address, and ends the account's other sign-in methods with its sessions;
 * - a link or a code by mail and a verified identity provider prove it too. Better Auth and authFederation.ts end the
 *   passwords and the sessions there; the passkeys, the authenticator and the API tokens go with them here.
 */
type User = { id: string; email: string; emailVerified?: unknown };
interface Adapter {
  deleteMany(input: { model: string; where: { field: string; value: string }[] }): Promise<unknown>;
}
interface HookCtx {
  path?: string;
  query?: Record<string, unknown>;
  redirect(url: string): unknown;
  context: {
    baseURL: string;
    secret: string;
    adapter: Adapter;
    tables?: Record<string, unknown>;
    internalAdapter: {
      findUserByEmail(email: string): Promise<{ user: User } | null>;
      findAccounts(userId: string): Promise<{ id: string; providerId: string }[]>;
      deleteAccount(id: string): Promise<unknown>;
      updateUser(userId: string, data: Record<string, unknown>): Promise<unknown>;
    };
  };
}
type Verify = (token: string, key: Uint8Array, options: { algorithms: string[] }) => Promise<{ payload: Record<string, unknown> }>;

const isProven = (user: { emailVerified?: unknown }): boolean => user.emailVerified === true || user.emailVerified === 1;

/** The models a sign-in feature keeps by account, where the App has the feature. */
const KEPT = ['passkey', 'twoFactor'] as const;

/** End what an unproven account set up besides its password and its sessions. */
async function endEarlierMethods(
  context: Pick<HookCtx['context'], 'adapter'>,
  features: ReadonlySet<string>,
  userId: string,
  revokeTokens: (userId: string) => Promise<unknown>,
): Promise<void> {
  for (const model of KEPT)
    if (features.has(model)) await context.adapter.deleteMany({ model, where: [{ field: 'userId', value: userId }] });
  await revokeTokens(userId);
}

export interface ProvenAddressOptions {
  readonly createAuthMiddleware: (handler: (ctx: HookCtx) => Promise<unknown>) => unknown;
  readonly jwtVerify: Verify;
  /** The session a request carries, or null. */
  readonly session: (ctx: HookCtx) => Promise<{ user: User } | null>;
  /** Which of `KEPT` this App stores. */
  readonly features: ReadonlySet<string>;
  readonly revokeTokens: (userId: string) => Promise<unknown>;
  /** Where the sign-in screen is served, under the App's own mount. */
  readonly signIn: string;
}

export function provenAddressPlugin(options: ProvenAddressOptions) {
  /* The requests whose update is the one that proves an address: `after` is told the account and not what changed. */
  const proving = new WeakSet<object>();
  return {
    id: 'mistri-proven-address',
    init: () => ({
      options: {
        databaseHooks: {
          user: {
            update: {
              before: async (data: Record<string, unknown>, ctx: HookCtx | null) => {
                if (ctx && data.emailVerified === true && ctx.path !== '/verify-email' && !ctx.path?.startsWith('/admin/'))
                  proving.add(ctx);
              },
              after: async (user: User, ctx: HookCtx | null) => {
                if (!ctx || !proving.delete(ctx)) return;
                await endEarlierMethods(ctx.context, options.features, user.id, options.revokeTokens);
              },
            },
          },
        },
      },
    }),
    hooks: {
      before: [
        {
          matcher: (ctx: HookCtx) => ctx.path === '/verify-email',
          handler: options.createAuthMiddleware(async (ctx) => {
            const token = ctx.query?.token;
            if (typeof token !== 'string') return;
            const read = await options
              .jwtVerify(token, new TextEncoder().encode(ctx.context.secret), { algorithms: ['HS256'] })
              .catch(() => null);
            const email = read?.payload.email;
            /* A token that does not read is the route's to refuse, and a change of address was asked from a session. */
            if (typeof email !== 'string' || read!.payload.updateTo !== undefined) return;
            const found = await ctx.context.internalAdapter.findUserByEmail(email);
            if (!found || isProven(found.user)) return;
            const session = await options.session(ctx);
            if (session?.user.id === found.user.id) return;
            const to = new URL(options.signIn);
            to.searchParams.set('confirm', token);
            throw ctx.redirect(to.href);
          }),
        },
      ],
    },
  };
}

/** A reset by mail proves the address: the new password is its owner's, and nothing set up before it stays. */
export async function provenByReset(
  context: Pick<HookCtx['context'], 'adapter' | 'internalAdapter'>,
  user: User,
  features: ReadonlySet<string>,
  revokeTokens: (userId: string) => Promise<unknown>,
): Promise<void> {
  if (isProven(user)) return;
  for (const account of await context.internalAdapter.findAccounts(user.id))
    if (account.providerId !== 'credential') await context.internalAdapter.deleteAccount(account.id);
  await endEarlierMethods(context, features, user.id, revokeTokens);
  await context.internalAdapter.updateUser(user.id, { emailVerified: true });
}
