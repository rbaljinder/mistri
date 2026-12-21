---
title: What Mistri includes
description: Check which features Mistri already provides before you design tables, install packages or add routes.
keywords: [builtins, built-in, capabilities, agent, authentication, login, permissions, jobs, notifications]
---

Start with the request in the user's words. Check the App's existing configuration and open the matching guide from the installed package. In your plan, name what you'll reuse and what the App still needs to do.

## Plan a feature

Run the planner from the project to find guides in the installed version. Try one request or omit it to list the catalog.

```sh
npx @mistriwork/mistri plan "staff login and password resets"
npx @mistriwork/mistri plan --json
```

The first request suggests `auth` and `email`. Mistri handles sessions and reset links. You choose who can sign in, connect a mail service and test which records each person can read.

In a **trusted project**, `npx @mistriwork/mistri plan "login and permissions" --app . --json` loads the App and its commands. It can execute project code. Without `--app`, the planner only consults the offline catalog.

- `schemaVersion` identifies the response format and `mistriVersion` identifies the package. Each item in `matches` names a guide, what to reuse and what to decide.
- `declared` names a relevant declaration when the planner detects one. A null value means it found no evidence or cannot inspect that feature. The planner does not verify running services, permissions or delivery.
- The planner matches words and phrases, including suggestions for common requests like a support portal. It splits requests at commas, semicolons, line breaks and “and”. Check `unmatched` with `mistri docs --search <words>`. Review even matched clauses for additional requirements and exclusions.

## Accounts and permissions

Use `mistri add auth --dry-run --json` to [inspect sign-in](/docs/sign-in/#preview-the-change) without running App code. Keep existing providers. Review the grants and test in the diff before applying a change.

Start with `auth` for sign-in, roles for allowed operations and row policies for individual records.

| Request | Start here |
| --- | --- |
| "Add login and forgot password" | Configure [sign-in](/docs/sign-in/) in `auth`. Mistri supplies the sign-in screen, accounts and sessions. Connect [email](/docs/email/) for reset links. |
| "Use passkeys or an authenticator app" | Check [auth options](/docs/dsl-auth/) for `auth.passkey` and `auth.twoFactor`. Review [production identity](/docs/identity-in-production/) for provider policies. |
| "Use our company login" | Connect the existing [identity provider](/docs/identity-providers/) with OIDC or SAML. If the host app already signed the person in, check [embedded sign-in](/docs/embed-sign-in/). |
| "Only a manager can approve" | Grant the command to the manager in [roles](/docs/roles/). The server enforces grants even on direct requests. |
| "Show only my tickets" | Use a [row policy](/docs/row-access/). For separate organizations with memberships, check [tenant Apps](/docs/tenant-apps/). |

## Business logic and delivery

For a pending request, [preview an approval](/docs/actions/#preview-an-approval) with `mistri add approvals --resource claim --role manager --to requester --dry-run`. Use `add notifications` alone when the approval already exists.

Use commands for transactions, jobs for scheduled work, workflows for durable waits and `notify` for email after a change.

| Request | Start here |
| --- | --- |
| "Mark this done" | Use an [action](/docs/actions/) for a fixed change. For business rules or writes across tables, use a [command](/docs/commands/) with a transaction and retry receipt. |
| "Run this overnight or after a sale" | Use [jobs and events](/docs/events-and-jobs/) for schedules and committed changes. A [workflow](/docs/workflows/) can wait days for an event or deadline and resume after restart. |
| "Email customers when orders ship" | Configure a [notification rule and email service](/docs/email/). Use [`mistri mail preview`](/docs/mail-preview/) to check consent, repeat recipients and send limits before delivery. |
| "Connect a payment provider" | Check [integrations](/docs/integrations/) for credentials, signed webhooks and retries. |

## Interfaces and data

Reuse declared reads and commands across views, forms and the App API.

| Request | Start here |
| --- | --- |
| "Build an editorial storefront, catalog SRP, or PDP/VDP" | Use `ui.shell.layout: 'storefront'` + `preset: 'storefront'` with `cards(..., { was })`, faceted rail filters, and orientation-aware galleries in [Storefront & commerce](/docs/storefront/). |
| "Build a 3-pane workstation, collaborative docs, live deck, inbox, or comparison matrix" | Pick a whole-app shell in [App shells & layouts](/docs/layouts/) or [Workstation layout](/docs/workstation/) (`workstation`, `docs`, `inbox`, `compare()`, `deck()`). |
| "Build a spreadsheet, board, calendar, or dashboard" | Add `editable` to any [list](/docs/lists/) for **Table \| Sheet** (`SheetGrid`), or [choose a building block](/docs/choose/) by task. |
| "Edit together in real time with presence or shared rich text" | Enable [Live sync](/docs/live-sync/) (soft field locks & remote merges) or `CollaborativeRichText` in [UI Kit, Views & Components](/docs/mistri-ui/#edit-a-shared-draft). |
| "Add AI assistants, multi-agent DAGs, or hybrid vector search" | Configure [Assistant](/docs/assistant/), [Agents & ACP](/docs/agents/), or [Hybrid lexical + vector search](/docs/search/). |
| "Collect an application or approve a selection" | Use [forms](/docs/forms/) for record edits and [command forms and bulk actions](/docs/command-forms/) for a business operation. |
| "Expose these operations to another app or agent" | The [App API](/docs/app-api/) exposes declared reads and commands through HTTP and MCP with scoped tokens. |
| "Store attachments in a bucket" | Configure [file storage](/docs/file-storage/) for an S3-compatible bucket with access checks. |

## Example plan for resident login

Use Mistri's `auth` for sessions and keep household details in the existing resident table. Write a row policy that uses the verified account email to find exactly one resident. Test that a resident can read their lease and gets no data for another household's lease.

See `examples/apps/lintel/app.ts:59` and `examples/apps/lintel/policy.ts:91` in the [sample Apps](/docs/examples/). For a requirement the guides don't cover, search the installed docs with `npx @mistriwork/mistri docs --search <words>`. Describe the remaining gap before adding custom code.
