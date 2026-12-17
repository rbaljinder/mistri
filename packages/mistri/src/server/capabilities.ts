/** Planning is an offline guide lookup. Only the CLI may pass in an explicitly loaded App.
 * Keep request handling here so agent tools and the CLI suggest the same primitives.
 * Evidence is a fixed vocabulary of declarations, never a dump of the App or its secrets.
 */
import { runtimeVersion } from '@mistriwork/engine/server/packageVersion.js';
import type { LoadedApp } from './app/apps.js';

interface Capability {
  id: string;
  topic: string;
  terms: string[];
  reuse: string;
  decide: string;
  evidence?: (loaded: LoadedApp) => string | undefined;
}

// These requests span several primitives. Each matching guide still explains its own limits.
const bookings = ['booking', 'bookings', 'reservation', 'reservations', 'reserve a slot', 'last slot'];
const support = ['support portal', 'help desk', 'helpdesk', 'service desk'];
const mailLinks = ['magic link', 'magic links', 'email otp', 'one time email code'];
const passwordRecovery = [
  'password reset',
  'password resets',
  'reset password',
  'reset my password',
  'forgot password',
  'forgot my password',
];
const capabilities: Capability[] = [
  {
    id: 'auth',
    topic: 'sign-in',
    terms: [
      'login',
      'log in',
      'sign in',
      'signin',
      'sign up',
      'signup',
      'authentication',
      'sessions',
      'session',
      'accounts',
      'password',
      'passwords',
      'sso',
      'passkeys',
      'passkey',
      'mfa',
      'two factor',
      ...mailLinks,
      'multi tenant',
      ...support,
    ],
    reuse: 'App auth supplies accounts, sign-in, sessions and password resets.',
    decide: 'Keep existing providers. Link business profiles with auth.me and configure email for reset links.',
    evidence: ({ app }) => app.auth && (app.auth.mode === 'local' ? 'auth.mode = local (loopback only, no login)' : 'auth'),
  },
  {
    id: 'sso',
    topic: 'identity-providers',
    terms: ['oidc', 'saml', 'single sign on', 'identity provider', 'company login', 'okta', 'entra id'],
    reuse: 'Connect an OIDC or SAML provider through auth.providers.',
    decide: 'Confirm the issuer, verified addresses and role claims.',
    evidence: ({ app }) =>
      app.auth?.providers.some((p) => p.startsWith('oidc:') || p.startsWith('saml:')) ? 'auth.providers (OIDC or SAML)' : undefined,
  },
  {
    id: 'embed-sign-in',
    topic: 'embed-sign-in',
    terms: ['host login', 'embedded login', 'shared login', 'shared sign in', 'already signed in'],
    reuse: 'A host can sign a short-lived identity assertion for the embedded App.',
    decide: 'Choose the trusted issuer and allowed origins.',
  },
  {
    id: 'passkeys',
    topic: 'dsl-auth',
    terms: ['passkey', 'webauthn'],
    reuse: 'Enable WebAuthn with auth.passkey.',
    decide: 'Check the optional @better-auth/passkey dependency and relying party domain.',
    evidence: ({ app }) => (app.auth?.passkey ? 'auth.passkey' : undefined),
  },
  {
    id: 'mfa',
    topic: 'dsl-auth',
    terms: ['2fa', 'two factor', 'totp', 'multi factor', 'multifactor', 'authenticator app'],
    reuse: 'auth.twoFactor supports TOTP and backup codes.',
    decide: 'Decide whether the App or an existing provider handles enrollment and enforcement.',
    evidence: ({ app }) => (app.auth?.twoFactor ? 'auth.twoFactor' : undefined),
  },
  {
    id: 'passwordless',
    topic: 'dsl-auth',
    terms: mailLinks,
    reuse: 'Use auth.magicLink or auth.emailOtp for email sign-in.',
    decide: 'Configure delivery and choose token expiry.',
    evidence: ({ app }) =>
      [app.auth?.magicLink && 'auth.magicLink', app.auth?.emailOtp && 'auth.emailOtp'].filter(Boolean).join(', ') || undefined,
  },
  {
    id: 'roles',
    topic: 'roles',
    terms: ['role', 'rbac', 'permissions', 'permission', 'authorization', 'access control', 'only managers', 'only a manager', ...support],
    reuse: 'Role grants control reads, fields, writes and commands on the server.',
    decide: 'Define the minimum grants per role. Test permitted and denied HTTP requests.',
    evidence: ({ app }) => (app.auth?.roles ? 'auth.roles' : undefined),
  },
  {
    id: 'row-access',
    topic: 'row-access',
    terms: ['row policy', 'row policies', 'own records', 'own rows', 'own tickets', 'only my', 'row level security', 'rls', ...support],
    reuse: 'A server row policy scopes records to the signed-in person.',
    decide: 'Define ownership and test access to another person’s records.',
    evidence: ({ app }) => (app.auth?.rows === 'policy' ? 'auth.rows = policy' : undefined),
  },
  {
    id: 'tenancy',
    topic: 'tenant-apps',
    terms: ['tenant', 'tenants', 'multi tenant', 'multitenant', 'multi tenancy', 'tenant isolation', 'organizations'],
    reuse: 'Tenant Apps provide memberships and organization isolation.',
    decide: 'Choose tenant placement and test cross-tenant access.',
    evidence: ({ app }) => (app.auth?.rows === 'tenant' ? 'auth.rows = tenant' : undefined),
  },
  {
    id: 'actions',
    topic: 'actions',
    terms: ['action', 'one click', 'mark done', 'mark this done', 'status change'],
    reuse: 'A record action can make a fixed update with a condition.',
    decide: 'Specify allowed states. Use a command when business rules span records.',
    evidence: ({ app }) => (Object.values(app.resources ?? {}).some((r) => r.actions?.length) ? 'resource actions' : undefined),
  },
  {
    id: 'commands',
    topic: 'commands',
    terms: [
      'command',
      'transaction',
      'transactions',
      'business rules',
      'approve',
      'approvals',
      'approval',
      'assign',
      'assignment',
      'ticket routing',
      ...bookings,
      'collaborative publishing',
      ...support,
    ],
    reuse: 'Commands validate inputs, apply transactional writes and record retry receipts.',
    decide:
      'Write the business rules, refusal cases and allowed transitions. Use claim() when competing requests must change a row only once.',
    evidence: ({ commands }) => (commands ? 'commands registry' : undefined),
  },
  {
    id: 'workflows',
    topic: 'workflows',
    terms: ['workflow', 'wait for', 'deadline', 'escalation', 'sla', 'approval', 'approvals', ...support],
    reuse: 'Durable workflows resume after waits, approvals and restarts.',
    decide: 'Define the start event, business deadlines and who may approve.',
  },
  {
    id: 'jobs',
    topic: 'events-and-jobs',
    terms: ['job', 'cron', 'schedule', 'scheduled', 'overnight', 'nightly', 'background task', 'after commit'],
    reuse: 'Run jobs on schedules or committed events.',
    decide: 'Specify the schedule, service permissions and retry behavior.',
  },
  {
    id: 'inbox',
    topic: 'actions',
    terms: ['inbox notice', 'inbox notices', 'inbox notifications', 'in app notification', 'in app notifications'],
    reuse: 'Use resource notify rules for an in-app inbox. No email provider is needed.',
    decide:
      'Choose the recipient column and trigger. A single pending-to-approved transition can use mistri add approvals with --to. Use a workflow for a durable wait.',
    evidence: ({ app }) =>
      Object.values(app.resources ?? {}).some((r) => r.notify?.some((n) => n.to.length)) ? 'resource inbox notification' : undefined,
  },
  {
    id: 'email',
    topic: 'email',
    terms: [
      'emails',
      'mail',
      'customer notices',
      'opt-outs',
      'unsubscribe',
      'notification',
      'notifications',
      ...passwordRecovery,
      ...mailLinks,
      ...support,
    ],
    reuse: 'The email service delivers sign-in mail and queued notifications after writes.',
    decide:
      'Choose recipients and triggers. Use mistri mail preview to check consent, opt-outs and sending limits for due customer mail. See mistri docs mail-preview.',
    evidence: ({ app }) =>
      Object.values(app.resources ?? {}).some((r) => r.notify?.some((n) => n.email || n.send?.channel === 'email'))
        ? 'resource email notification'
        : undefined,
  },
  {
    id: 'integrations',
    topic: 'integrations',
    terms: [
      'integration',
      'webhooks',
      'webhook',
      'payment provider',
      'payments',
      'stripe',
      'payment callback',
      'refund',
      'refunds',
      'paid bookings',
      'paid booking',
      'payment callbacks',
    ],
    reuse: 'Integration packages can manage credentials, signed webhooks and retries.',
    decide: 'Check provider coverage and map the provider’s events to App commands.',
  },
  {
    id: 'api',
    topic: 'app-api',
    terms: ['apis', 'http endpoint', 'rest endpoints', 'mcp', 'scoped tokens'],
    reuse: 'Expose declared reads and commands over HTTP or MCP.',
    decide: 'Select operations, token scopes and network access.',
    evidence: ({ app }) => (app.api ? 'api' : undefined),
  },
  {
    id: 'forms',
    topic: 'forms',
    terms: ['form', 'edit record', 'record editor'],
    reuse: 'Resource forms handle creating and editing records.',
    decide: 'Choose editable fields and validation. Use a command form for multi-step intake.',
    evidence: ({ app }) => (Object.values(app.resources ?? {}).some((r) => r.form) ? 'resource form' : undefined),
  },
  {
    id: 'command-forms',
    topic: 'command-forms',
    terms: ['command form', 'intake', 'bulk action', 'bulk actions', ...support, 'submit a ticket', ...bookings],
    reuse: 'Use command forms for multi-step intake or bulk operations.',
    decide: 'Define inputs and validation. Check signed-out access before opening a public form.',
    evidence: ({ app }) => (Object.values(app.views).some((v) => 'command' in v) ? 'command form' : undefined),
  },
  {
    id: 'views',
    topic: 'choose',
    terms: ['list', 'lists', 'board', 'kanban', 'calendar', 'grid', 'tickets', 'queue', ...bookings, ...support],
    reuse: 'Lists support filters, boards, calendars and queues.',
    decide: 'Select the fields, states and actions people need.',
    evidence: ({ app }) => (Object.values(app.views).some((v) => 'table' in v) ? 'list view' : undefined),
  },
  {
    id: 'pages',
    topic: 'pages',
    terms: ['page', 'custom layout', 'custom screen', 'react page'],
    reuse: 'Compose a typed page with declared reads and commands.',
    decide: 'Check the built-in views first and keep custom layout code specific to this screen.',
    evidence: ({ app }) => (Object.keys(app.surfaces ?? {}).length ? 'page surfaces' : undefined),
  },
  {
    id: 'dashboards',
    topic: 'dashboards',
    terms: ['dashboard', 'kpi', 'metrics', 'charts'],
    reuse: 'Dashboard sections show metrics, charts and records.',
    decide: 'Define each measure, time window and audience.',
    evidence: ({ app }) => (Object.values(app.views).some((v) => 'sections' in v) ? 'dashboard view' : undefined),
  },
  {
    id: 'files',
    topic: 'file-storage',
    terms: ['attachments', 'attachment', 'file upload', 'file uploads', 's3', 'bucket'],
    reuse: 'File resources support S3-compatible storage and access checks.',
    decide: 'Choose storage, file limits and read permissions.',
  },
  {
    id: 'collaboration',
    topic: 'mistri-ui',
    terms: ['collaborative editing', 'shared drafts', 'rich text', 'collaborative rich text', 'collaborative publishing', 'newsroom'],
    reuse: 'Use CollaborativeRichText and createRichTextSync for shared drafts.',
    decide: 'Define draft access, persistence and the command that publishes the result.',
  },
  {
    id: 'assistant',
    topic: 'assistant',
    terms: ['chatbot', 'ai assistant', 'knowledge assistant', 'copilot'],
    reuse: 'The App assistant works within the signed-in person’s grants.',
    decide: 'Choose a model and the commands and data available to the assistant.',
    evidence: ({ app }) => (app.assistant ? 'assistant' : undefined),
  },
];

const normalized = (text: string) =>
  ' ' +
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim() +
  ' ';

/** Match whole terms. Never infer that unmatched requirements need a custom implementation. */
export function planCapabilities(request = '', loaded?: LoadedApp) {
  request = request.trim();
  const clauses = request
    .split(/[,;\n]+|\band\b/i)
    .map((s) => s.trim())
    .filter(Boolean);
  const parts = clauses.map(normalized);
  const covered = new Set<number>();
  const matches = capabilities.flatMap(({ id, topic, terms, reuse, decide, evidence }) => {
    const keywords = [id, ...terms];
    const matched = keywords.filter((term) => {
      const token = normalized(term);
      let found = false;
      parts.forEach((part, i) => {
        // A bare notification is ambiguous. Explicit inbox intent should
        // not recommend configuring outbound mail as a prerequisite.
        if (id === 'email' && (term === 'notification' || term === 'notifications') && / (?:inbox|in app) /.test(part)) return;
        if (part.includes(token)) {
          covered.add(i);
          found = true;
        }
      });
      return found;
    });
    if (request && !matched.length) return [];
    return [
      {
        id,
        topic,
        reuse,
        decide,
        ...(request ? { matched } : { terms: keywords }),
        ...(loaded ? { declared: evidence?.(loaded) ?? null } : {}),
      },
    ];
  });
  // Emit fixed argument lists. Never interpolate request text, paths or App declarations into commands.
  const nextSteps: { purpose: string; argv: string[] }[] = [];
  if (request && matches.length) {
    if (matches.some((item) => item.id === 'auth') && !loaded?.app.auth) {
      nextSteps.push({
        purpose: 'Preview staff sign-in changes without applying them',
        argv: ['mistri', 'add', 'auth', '--dry-run', '--app', '.'],
      });
    }
    if (matches.some((item) => item.id === 'inbox')) {
      nextSteps.push({
        purpose: 'Review inbox and approval options before choosing a resource, role and recipient',
        argv: ['mistri', 'add', '--help'],
      });
    }
    if (matches.some((item) => item.id === 'workflows')) {
      nextSteps.push({ purpose: 'Review the inputs for a workflow rehearsal', argv: ['mistri', 'simulate', '--help'] });
    }
    nextSteps.push({ purpose: 'Check the App and its declarations', argv: ['mistri', 'check', '--app', '.', '--brief'] });
  }
  return {
    schemaVersion: 1,
    mistriVersion: runtimeVersion(),
    mode: request ? 'plan' : 'catalog',
    inspected: Boolean(loaded),
    matches,
    ...(nextSteps.length ? { nextSteps } : {}),
    unmatched: clauses.filter((_, i) => !covered.has(i)),
  };
}

export function renderPlan(plan: ReturnType<typeof planCapabilities>): string {
  const lines = [
    `Mistri ${plan.mistriVersion} · ${plan.mode === 'catalog' ? 'Built-in capabilities' : 'Suggested building blocks'} (Preview)`,
  ];
  if (plan.inspected) lines.push('Declarations are hints. Verify behavior and access with tests.');
  for (const item of plan.matches) {
    lines.push(
      '',
      `${item.id} · mistri docs ${item.topic}`,
      ...(item.declared ? [`  Found in App: ${item.declared}`] : []),
      `  ${item.reuse}`,
      `  ${item.decide}`,
    );
  }
  if (!plan.matches.length) lines.push('', 'No matching built-ins found.');
  if (plan.unmatched.length)
    lines.push('', 'Check separately with mistri docs --search <words>:', ...plan.unmatched.map((s) => '  ' + JSON.stringify(s)));
  if (plan.nextSteps?.length) {
    lines.push('', 'Next steps from the trusted App directory');
    for (const step of plan.nextSteps) lines.push('  ' + step.purpose, '    ' + step.argv.join(' '));
  }
  return lines.join('\n') + '\n';
}
