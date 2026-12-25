---
title: Sign-in
description: Use Mistri’s built-in authentication for login, sessions, password resets and account management with email, GitHub, Google or your identity provider.
---

Use Mistri’s built-in authentication for login, sessions, password resets and account management with email, GitHub, Google or your identity provider.

```ts title="examples/apps/lintel/app.ts"
auth: {
  // …
  providers: ['email'],
  // …
  roles: {
    leasing,
    manager,
    // …
    admin: { label: 'Admin', extends: 'manager', operations: ['workflows'] },
    // …
  },
},
```

See it in the sample (`examples/apps/lintel/app.ts:59`): the `admin` role is the account a first start bootstraps (`MISTRI_AUTH_ADMIN_EMAIL`).

![Lintel's sign-in card: Lintel's name, an email and a password field, a Sign in button and Forgot password?.](../../../assets/guide/sign-in.webp)

## What you'll see

- A sign-in card at every address of the App until a session exists; the server reads a signed-out visitor nothing but what `auth.public` names.
- An account menu in the bar: who is signed in, **Your profile** (name, password and, when the App sends [email](/docs/email/), address: a link goes to the new address and a notice to the old one), preferences, dark mode and **Sign out**, which locks and clears the App at once.
- For an account holding `admin`, **Manage accounts** in that menu.

## Adding login to an existing App

### Preview the change

Run this from the App directory before choosing a sign-in provider.

```sh
npx @mistriwork/mistri add auth --dry-run --json
```

The command reads a single `app.ts`, `app.mjs` or `app.json` without loading the App, its commands or its configuration. Use `--app <dir>` for a different directory. Omit `--json` to see the insertion, test file and review digest as text.

| Status | What to do |
| --- | --- |
| `proposed` | Review the email provider and grants. For declared resources, the preview grants only `admin` reads and writes within their limits. Confirm the resources are nonempty and choose who else needs access. The preview leaves the file alone. |
| `existing` | Keep the current declaration. Check `found` for hints about SSO, roles and row rules. Inspect local mode separately because it skips login on loopback. |
| `manual` | Read the declaration yourself. A computed key or spread could already provide sign-in. The command returns exit code 1 with no edits. |

An edit gives the file, a zero-based UTF-16 offset, one-based line and column, and the text to insert. In schema version 2, `creates` holds the new files, including their content. The `review` digest covers the source, edits and files to create. The preview checks structure only.

### Apply a reviewed change

Review the exact grants and the generated test. Once you approve them, replace `<review>` with the digest from this preview. Use the same directory for both runs.

```sh
npx @mistriwork/mistri add auth --apply <review>
npx @mistriwork/mistri check --app .
node --test tests/auth.test.ts
```

Only `--apply` writes files. It recomputes the plan, refuses stale edits and leaves an existing `tests/auth.test.ts` alone. Running it again on the same App finds the existing sign-in declaration and makes no changes. Commit the App and test together after checking the diff.

Run the checks in a trusted project. The [test kit](/docs/testing-apps/) starts the App on copies of local SQLite files from `mistri.json`. Set `MISTRI_TEST_CONFIG` to use a different fixture config. Adapt the test for other stores or roles. The accounts endpoint should return 401 when signed out, 200 for the administrator and 403 for a signed-in user without account administration. The test also checks that the ordinary account cannot promote itself. An administrator grants and revokes the role while the user stays signed in. The same session must immediately lose both account listing and role editing. When a resource declares read or write access inline, seed a readable record. The generated test checks that a signed-out visitor and ordinary account cannot read it and that the existing session gains and loses access with the role. Add your own checks for row rules and other resources.

### Choose access and configure email

Check `auth` in `app.ts` first and keep its existing providers, grants and row policies. For an App without writable resources, `auth: { providers: ['email'] }` gives all signed-in users the same access. If any resource declares `access: 'write'`, add `auth.roles` to grant reads and writes within those limits. Review the commands each role may run separately.

1. Use Mistri's account and session store. Skip a separate auth library, password columns, session tables and login routes. If the organization already uses single sign-on, connect its [identity provider](/docs/identity-providers/). A host app can also [share its sign-in](/docs/embed-sign-in/).
2. Keep staff or customer details in business tables. For a single organization, link a verified account to its profile with `auth.me` as in Lintel's `me: { from: 'staff', column: 'email' }`. Use [roles](/docs/roles/) for permissions and a [row policy](/docs/row-access/) for assigned records.
3. Set `BETTER_AUTH_SECRET` in the server environment, arrange a first account and [configure email](/docs/email/) for resets. Follow [the server setup](#what-the-server-needs) and restart.
4. Run `npx @mistriwork/mistri check --app .`. [Test over HTTP](/docs/testing-apps/) that a signed-out request cannot read private data, a permitted account succeeds and a restricted account cannot read another person's private record.

## When to use it, and when not

- Use `auth` whenever the App is reached beyond your own machine: without it, every column of every declared resource goes to anyone who reaches the port.
- Use [roles](/docs/roles/) beside it when people differ in what they read and write; writable resources require role grants.
- Use an [identity provider](/docs/identity-providers/) instead of passwords when your organization already signs people in.

## Options

| Key | What it does | Default | Status |
| --- | --- | --- | --- |
| `providers` | `'email'` (password), `'github'`, `'google'`, `oidc('<name>')`, `saml('<name>')` | `['email']` | Stable |
| `twoFactor` | Authenticator app (TOTP) and backup codes | off | Stable |
| `passkey` | WebAuthn passkeys with the optional `@better-auth/passkey` package | off | Stable |
| `magicLink`, `emailOtp` | Passwordless links or one-time codes through the [email service](/docs/email/). They sign in an account that is there; only `signUp: 'open'` lets them make one | off | Stable |
| `signUp` | `'invite'` (an administrator adds accounts), `'open'`, or `{ providers, domains }` | `'invite'` | Stable |
| `defaultRole` | The role a new account gets | `'user'` | Stable |
| `roles` | What each role reads, writes and runs ([roles](/docs/roles/)) | none: all alike | Stable |
| `public` | What a signed-out visitor reads ([roles](/docs/roles/#signed-out-visitors)) | nothing | Stable |
| `me` | The table and email column that are the signed-in person (`{ from: 'member', column: 'email' }`); in a [tenant App](/docs/tenant-apps/#who-me-is) the column holds the account's id, and `me` is the row in the tenant the person is working in | none | Stable |
| `me.create` | `{ name: 'full_name' }`: the server makes a new account's row on its first signed-in request (sign-up, invitation, first single sign-on), once; the email column must be unique | none | Stable |
| `store` | Where accounts and sessions live: a SQLite file or a `postgres://` URL, apart from the business data | `auth/<id>.db` in the config directory | Stable |
| `session` | Session timeout policy: `{ idle, absolute }` in duration grammar (for example `{ idle: '8 hours', absolute: '7 days' }`) | 7-day sliding window | Stable |

All keys: [the generated reference](/docs/dsl-auth/). Changing `auth` needs a restart.

### What the server needs

- `BETTER_AUTH_SECRET` in its environment, at least 32 characters; without it the App does not start.
- The address people reach it at, when that is not loopback: `--allowed-host` ([build and deploy](/docs/build-and-deploy/)).
- A first account: `MISTRI_AUTH_ADMIN_EMAIL` and `MISTRI_AUTH_ADMIN_PASSWORD` make it, with `admin`, at the first start; or `signUp: 'open'`. Each example's README shows its seed step.
- Sessions are read from the store once a minute rather than on every request ([the sign-in store](/docs/performance/#the-sign-in-store)). With a `postgres://` store, another instance may honor a revoked session for up to 60 seconds, while a removed member or a changed role takes effect on the next request everywhere. A sign-out made through this server, or any change to a file store, takes effect at once. `MISTRI_AUTH_SESSION_CACHE` shortens the minute (`0` reads the store on every check).
- For password resets and verified addresses, an [email service](/docs/email/). Without one, `MISTRI_AUTH_RESET=log` writes each reset link to the log under `mistri dev` only; a served App logs one line, with no link, saying a reset was requested and nothing was sent, and warns at startup.
- With `signUp: 'open'`, an [email service](/docs/email/) too. A self-made account is matched to `me` (and to the rows a row policy finds by its email) and given notifications only once its address is verified; until then it is signed in as nobody in particular. An account made on the accounts screen, or with `POST /api/accounts`, is verified when made. `mistri check` fails on open sign-up with no email service ([`open-sign-up-unproven`](/docs/check-codes/#open-sign-up-unproven)).

### Who verifies an address

Only a verified address is matched to `me` and to the rows a row policy finds
by email. What makes an account depends on how it was made:

| Created by | Verified when made | How it becomes verified |
| --- | --- | --- |
| `MISTRI_AUTH_ADMIN_EMAIL` at the first start | Yes | The operator named the address. |
| The accounts screen, or `POST /api/accounts` `create` | Yes | An administrator made it. |
| `mistri dev`, and `shot` / `grade --as` | Yes | Throwaway accounts; the tool asserts the address. |
| `createAppAccounts` (the maintenance step) | No | Pass `{ verified: true }` to assert the address; the account trail's row records `verified: true`. |
| `mistri tenant grant` | No | The person verifies it through the [email service](/docs/email/). |
| An accepted invitation | No | The invitation's token vouched for the holder, not for the address; the person verifies it. |
| Public sign-up (`signUp: 'open'`) | No | The person follows the link in the verification email, signed in to that account or giving its password. Until then a line over the App says so and sends the link again. A password reset by mail verifies it too, and ends whatever sign-in was set up before. |
| SSO (an identity provider) | When the provider says the address is verified | The provider's `email_verified` claim, or `verifiedEmails` on the [provider](/docs/identity-providers/). |

### Managing accounts

An account holding `admin` adds accounts (name, email, roles and, with
passwords, a first password), sets roles, deactivates and reactivates them,
and sets a new password. Deactivating or a new password ends the account's
other sessions and revokes its API tokens and OAuth grants, as a reset by
link does; a reactivation brings none of them back. An administrator cannot remove their own `admin` or deactivate
themself. What `admin` reads and writes in the App comes from its entry in
`roles`, as for any role.

A script makes the same changes, signed in as an administrator, with
`POST /api/accounts` and `{ app, operation, … }`: `create` (`email`, `name`,
`roles`, `password`), `setRoles` (`accountId`, `roles`), `deactivate`,
`reactivate` and `setPassword` (`accountId`, `password`). `mistri dev` makes
its accounts verified. Better Auth's own admin endpoints that make or change an
account (`create-user`, `update-user`, `set-role`, `set-user-password`,
`ban-user`, `unban-user`, `remove-user`, `impersonate-user`) answer 404 and say
so.

Every change is recorded in the sign-in store in the same transaction (who,
when, the account, the fields before and after, never a password or a token);
a change that cannot be recorded is not made. **History** on the accounts
screen reads it. A tenant App manages members through its own
[administration](/docs/tenant-apps/).

### Settings records

A one-row resource such as a company profile opens from **Settings** in the
account menu, on its own page and under its own grants:
`company: { access: 'write', settings: 'Company profile' }`.

### What a session protects

- The shell sends a Content-Security-Policy: scripts from the server only, `connect-src 'self'`, no framing by other sites.
- A signed-in reader's pictures are `private, no-cache` with `Vary: Cookie`, so a withdrawn grant or a sign-out takes effect at once.
- History, the activity feed and notices name people, never their email.
- What a browser already fetched is not erased from it; there is no policy polling.
- A session check that gets no answer (a timeout, a dropped connection, a gateway's 502, 503 or 504) is asked once more after a short pause before the App says the session is unavailable. A session that has ended (401) or now belongs to another person locks the App at once.

## Common mistakes

- `"auth" needs BETTER_AUTH_SECRET in the environment` → set a random value of 32 characters or more, kept like a password.
- Nobody can sign in to a new App → set `MISTRI_AUTH_ADMIN_EMAIL` and `MISTRI_AUTH_ADMIN_PASSWORD` for the first start, or open sign-up.
- A new account sees an empty App → `defaultRole` names a role `roles` does not declare (the default is `user`); declare it or name one that is. `[role-label]` → give each role a `label`, the name people read on the accounts screen.
- "Sign-in failed (500)" and nothing else → the server's stderr has one line for it, `mistri: auth POST /api/auth/sign-in/email answered 500 for App "<id>": <error>`, never the email, password, token or cookie. A wrong password is a 401 and is not logged.

## Related

- [Identity in production](/docs/identity-in-production/): step-up, linking and when a removal ends a session.
- [Roles and field access](/docs/roles/): what each signed-in person reads, writes and runs.
- [Sign in with your identity provider](/docs/identity-providers/): OpenID Connect or SAML, roles from claims.
- [Email](/docs/email/): resets and verified addresses.
- [Tenant Apps](/docs/tenant-apps/): one App, several organizations, members per tenant.
