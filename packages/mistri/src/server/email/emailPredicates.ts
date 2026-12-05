/**
 * Pure App-level email capability predicates.
 *
 * Kept separate from `outbox.ts` and `contactMail.ts` so startup checks and
 * `serve-core` do not eagerly pull the job host, row-policy, tenant, or
 * integration-channel graphs for Apps that send no email.
 */
import type { AppDef, AppFormView } from '../../shared/app.js';
import { appKeepsInbox } from '../../shared/appNotify.js';

const EMAIL_CHANNEL = 'email';

/** Whether an App's rules email anyone: then its server needs an email service. */
export function appSendsEmail(app: AppDef): boolean {
  return appKeepsInbox(app) && Object.values(app.resources ?? {}).some((resource) => resource.notify?.some((rule) => rule.email));
}

/** What of an App mails someone: its notify rules, a status check's step-up by email, a form's address proof. */
function mailingParts(app: AppDef): string[] {
  const parts = appSendsEmail(app) ? ['a notify rule says email: true'] : [];
  for (const [key, view] of Object.entries(app.views)) {
    const form = view as AppFormView;
    // A step-up on an integration's channel (`{ sms: 'mobile', show }`) sends no mail.
    if (form.statusCheck?.stepUp && !form.statusCheck.stepUp.channel) parts.push(`form "${key}" declares a status check stepUp`);
    if (form.link?.email?.verified) parts.push(`form "${key}" proves the applicant's email with a code`);
  }
  return parts;
}

/** Refuse at startup what cannot be served: mail with no email service. */
export function emailProblems(app: AppDef, hasTransport: boolean): string | undefined {
  const parts = mailingParts(app);
  if (parts.length && !hasTransport)
    return `${app.name}: ${parts[0]}, and this server has no email service. Add one to the config file: { "name": "mail", "kind": "email", "url": "smtps://…" or "log:", "from": "…" }.`;
  return undefined;
}

/** Whether an App emails an address a record holds. */
export function appEmailsContacts(app: AppDef): boolean {
  return Object.values(app.resources ?? {}).some((resource) => resource.notify?.some((rule) => rule.send?.channel === EMAIL_CHANNEL));
}
