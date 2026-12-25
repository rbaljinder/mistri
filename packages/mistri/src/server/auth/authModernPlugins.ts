/**
 * Opt-in modern Better Auth plugins wired behind declarative `auth` config:
 * - `twoFactor`: TOTP + backup codes (`better-auth/plugins/two-factor`)
 * - `magicLink`: passwordless email sign-in (`better-auth/plugins/magic-link`)
 * - `emailOtp`: one-time email verification/sign-in codes (`better-auth/plugins/email-otp`)
 * - `passkey`: WebAuthn passkeys (dynamically imports `@better-auth/passkey` when installed)
 *
 * Extracted from `auth.ts` so standard password/OIDC deployments pay zero startup
 * overhead and `auth.ts` stays safely under the file-size cap.
 */
import type { AppSignIn } from '../../shared/appModel.js';
import { renderPlatformEmailHtml, type EmailTransport } from '../email/email.js';
import { causeText } from '../observe/failureCause.js';

export function hasModernAuthPlugins(spec: Pick<AppSignIn, 'twoFactor' | 'magicLink' | 'emailOtp' | 'passkey'>): boolean {
  return Boolean(spec.twoFactor || spec.magicLink || spec.emailOtp || spec.passkey);
}

interface ModernAuthPluginOptions {
  readonly spec: Pick<AppSignIn, 'twoFactor' | 'magicLink' | 'emailOtp' | 'passkey'> & Partial<Pick<AppSignIn, 'signUp'>>;
  readonly appName: string;
  readonly load: (name: string) => Promise<Record<string, unknown>>;
  readonly mail?: { readonly send: EmailTransport['send']; readonly app: string };
  readonly development?: boolean;
}

/**
 * Instantiate the Better Auth plugins enabled by `spec`.
 * Strictly opt-in: returns `[]` when no modern auth feature is declared.
 */
export async function buildModernAuthPlugins(options: ModernAuthPluginOptions): Promise<unknown[]> {
  const { spec, appName, load, mail, development = false } = options;
  const plugins: unknown[] = [];
  /* Both plugins make an account for any address that proves itself, unless told not to. Mail proves the
     address and not that its holder was let in, so a link or a code makes one only where anybody may sign up,
     as a password does (authProviders.ts): `{ providers, domains }` is about identity providers. */
  const disableSignUp = spec.signUp !== 'open';

  if (spec.twoFactor) {
    const mod = (await load('better-auth/plugins/two-factor')) as {
      twoFactor?: (opts?: Record<string, unknown>) => unknown;
    };
    if (typeof mod.twoFactor !== 'function') {
      throw new Error('auth.twoFactor requires better-auth/plugins/two-factor.');
    }
    const issuer = typeof spec.twoFactor === 'object' && spec.twoFactor.issuer ? spec.twoFactor.issuer : appName;
    plugins.push(mod.twoFactor({ issuer }));
  }

  if (spec.magicLink) {
    const mod = (await load('better-auth/plugins/magic-link')) as {
      magicLink?: (opts: Record<string, unknown>) => unknown;
    };
    if (typeof mod.magicLink !== 'function') {
      throw new Error('auth.magicLink requires better-auth/plugins/magic-link.');
    }
    const expiresIn = typeof spec.magicLink === 'object' && spec.magicLink.expiresIn ? spec.magicLink.expiresIn : 300;
    plugins.push(
      mod.magicLink({
        expiresIn,
        disableSignUp,
        sendMagicLink: async ({ email, url }: { email: string; url: string }) => {
          if (mail) {
            const subject = `Sign in to ${mail.app}`;
            const text =
              `Use this one-time link to sign in to ${mail.app}. It expires in ${Math.max(1, Math.round(expiresIn / 60))} minutes:\n\n${url}\n\n` +
              'If you did not request this link, you can safely ignore this email.';
            const html = renderPlatformEmailHtml({
              brand: mail.app,
              heading: subject,
              text: `Use the button below to sign in to your ${mail.app} account. This one-time link expires in ${Math.max(1, Math.round(expiresIn / 60))} minutes.`,
              actionLabel: `Sign in to ${mail.app}`,
              actionUrl: url,
              footer: 'If you did not request this sign-in link, ignore this email.',
            });
            try {
              await mail.send({ to: email, subject, text, html });
            } catch (cause) {
              console.error(`mistri: a magic link could not be emailed: ${causeText(cause)}`);
              throw new Error(`Magic sign-in link could not be emailed: ${causeText(cause)}`, { cause });
            }
            return;
          }
          if (development) {
            console.log(`mistri: magic sign-in link for ${email}: ${url}`);
            return;
          }
          const msg = `Magic sign-in link requested for ${appName}, but no email service is configured in mistri.json.`;
          console.warn(`mistri: ${msg}`);
          throw new Error(msg);
        },
      }),
    );
  }

  if (spec.emailOtp) {
    const mod = (await load('better-auth/plugins/email-otp')) as {
      emailOTP?: (opts?: Record<string, unknown>) => unknown;
    };
    if (typeof mod.emailOTP !== 'function') {
      throw new Error('auth.emailOtp requires better-auth/plugins/email-otp.');
    }
    const expiresIn = typeof spec.emailOtp === 'object' && spec.emailOtp.expiresIn ? spec.emailOtp.expiresIn : 300;
    const otpLength = typeof spec.emailOtp === 'object' && spec.emailOtp.otpLength ? spec.emailOtp.otpLength : 6;
    plugins.push(
      mod.emailOTP({
        expiresIn,
        otpLength,
        disableSignUp,
        sendVerificationOTP: async ({ email, otp, type }: { email: string; otp: string; type: string }) => {
          if (mail) {
            const subject = `Your ${mail.app} verification code`;
            const text =
              `Your one-time ${type} code for ${mail.app} is: ${otp}\n\n` +
              `It expires in ${Math.max(1, Math.round(expiresIn / 60))} minutes. If you did not request it, ignore this email.`;
            const html = renderPlatformEmailHtml({
              brand: mail.app,
              heading: subject,
              text: `Enter the verification code below to complete your ${type} request for ${mail.app}:\n\n${otp}`,
              footer: `This code expires in ${Math.max(1, Math.round(expiresIn / 60))} minutes. If you did not request it, ignore this email.`,
            });
            try {
              await mail.send({ to: email, subject, text, html });
            } catch (cause) {
              console.error(`mistri: an email OTP could not be emailed: ${causeText(cause)}`);
              throw new Error(`Email verification code could not be emailed: ${causeText(cause)}`, { cause });
            }
            return;
          }
          if (development) {
            console.log(`mistri: email OTP (${type}) for ${email}: ${otp}`);
            return;
          }
          const msg = `Email OTP requested for ${appName}, but no email service is configured in mistri.json.`;
          console.warn(`mistri: ${msg}`);
          throw new Error(msg);
        },
      }),
    );
  }

  if (spec.passkey) {
    let mod: { passkey?: (opts?: Record<string, unknown>) => unknown };
    try {
      mod = (await load('@better-auth/passkey')) as { passkey?: (opts?: Record<string, unknown>) => unknown };
    } catch {
      throw new Error('auth.passkey requires the optional @better-auth/passkey package. Install it with: npm install @better-auth/passkey');
    }
    if (typeof mod.passkey !== 'function') {
      throw new Error('auth.passkey could not load passkey() from @better-auth/passkey.');
    }
    const rpName = typeof spec.passkey === 'object' && spec.passkey.rpName ? spec.passkey.rpName : appName;
    const rpID = typeof spec.passkey === 'object' ? spec.passkey.rpID : undefined;
    plugins.push(mod.passkey({ rpName, ...(rpID ? { rpID } : {}) }));
  }

  return plugins;
}
