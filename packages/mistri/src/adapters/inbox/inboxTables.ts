/* The inbox store's table names, on their own so the outbox (inboxMail.ts)
   and the store (inbox.ts) can both name them without importing each other. */
export const INBOX_STORE_ID = 'inbox';
export const INBOX_PREFIX = '__mistri_inbox_';
export const INBOX_OPTOUT_NAMESPACE = 'inbox_optout';
/* `notice` holds every notice along with its nullable email-outbox columns
   (`mail_state`, `mail_attempts`, `mail_due_at`, `mail_last_error`, `mail_words`).
   Email opt-outs live in the shared `app_setting` table under `INBOX_OPTOUT_NAMESPACE`. */
export const INBOX_TABLES = Object.freeze({
  notice: `${INBOX_PREFIX}notice`,
});
