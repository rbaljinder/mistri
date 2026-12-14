---
title: What Mistri includes
description: Check which features Mistri already provides before you design tables, install packages or add routes.
keywords: [builtins, built-in, capabilities, agent, authentication, login, permissions, jobs, notifications]
---

Start with the request in the user's words. Check the App's existing configuration and open the matching guide from the installed package. In your plan, name what you'll reuse and what the App still needs to do.

## Accounts and permissions

Start with `auth` for sign-in, roles for allowed operations and row policies for individual records.

| Request | Start here |
| --- | --- |
| "Add login and forgot password" | Configure [sign-in](/docs/sign-in/) in `auth`. Mistri supplies the sign-in screen, accounts and sessions. Connect [email](/docs/email/) for reset links. |
| "Use our company login" | Connect the existing [identity provider](/docs/identity-providers/) with OIDC or SAML. If the host app already signed the person in, check [embedded sign-in](/docs/embed-sign-in/). |
| "Only a manager can approve" | Grant the command to the manager in [roles](/docs/roles/). The server enforces grants even on direct requests. |
| "Show only my tickets" | Use a [row policy](/docs/row-access/). For separate organizations with memberships, check [tenant Apps](/docs/tenant-apps/). |

## Business logic and delivery

Use commands for transactions, jobs for scheduled work, workflows for durable waits and `notify` for email after a change.

| Request | Start here |
| --- | --- |
| "Mark this done" | Use an [action](/docs/actions/) for a fixed change. For business rules or writes across tables, use a [command](/docs/commands/) with a transaction and retry receipt. |
| "Run this overnight or after a sale" | Use [jobs and events](/docs/events-and-jobs/) for schedules and committed changes. A [workflow](/docs/workflows/) can wait days for an event or deadline and resume after restart. |
| "Email customers when orders ship" | Configure a [notification rule and email service](/docs/email/). Check recipient consent, unsubscribe links and send limits for mail to an address on a record. |
| "Connect a payment provider" | Check [integrations](/docs/integrations/) for credentials, signed webhooks and retries. |

## Interfaces and data

Reuse declared reads and commands across views, forms and the App API.

| Request | Start here |
| --- | --- |
| "Build a board, calendar or dashboard" | [Choose a building block](/docs/choose/) by the task. For a custom layout, compose a [page](/docs/pages/). |
| "Collect an application or approve a selection" | Use [forms](/docs/forms/) for record edits and [command forms and bulk actions](/docs/command-forms/) for a business operation. |
| "Expose these operations to another app or agent" | The [App API](/docs/app-api/) exposes declared reads and commands through HTTP and MCP with scoped tokens. |
| "Store attachments in a bucket" | Configure [file storage](/docs/file-storage/) for an S3-compatible bucket with access checks. |

## Example plan for resident login

Use Mistri's `auth` for sessions and keep household details in the existing resident table. Write a row policy that uses the verified account email to find exactly one resident. Test that a resident can read their lease and gets no data for another household's lease.

See `examples/apps/lintel/app.ts:59` and `examples/apps/lintel/policy.ts:91` in the [sample Apps](/docs/examples/). For a requirement the guides don't cover, search the installed docs with `npx @mistriwork/mistri docs --search <words>`. Describe the remaining gap before adding custom code.
