import { REPOSITORY_URL } from '../../repository.mjs';

const repo = REPOSITORY_URL + '/blob/main/examples/apps/';

export interface Tour {
  name: 'Commands' | 'Workflows' | 'Email';
  pattern: number;
  lead: string;
  heading: string;
  accent: string;
  file: string;
  source: string;
  code: string[];
  text: string;
  intro: string;
  props: [string, string][];
}

// Short, reflowed excerpts. The full, runnable examples stay in the guides below.
export const tours: Record<string, Tour | undefined> = {
  'docs/commands': {
    pattern: 0,
    name: 'Commands',
    heading: 'Two buyers,',
    accent: 'one lamp.',
    lead: 'A command runs on the server. It checks the current record and commits all its changes together, or rolls them back.',
    file: 'foundry/commands.ts',
    source: repo + 'foundry/commands.ts',
    code: [
      'const claimed = await db.listing.claim(record, {',
      "  where: { status: 'live' },",
      '  set: {',
      "    status: 'reserved',",
      '    buyer_name: buyerName,',
      '    buyer_email: input.buyer_email,',
      '  },',
      '})',
      'if (!claimed) {',
      "  refuse('This piece was just reserved by another buyer.')",
      '}',
    ],
    text: 'Two buyers can open the same listing while it’s available. Inside the command handler, `claim()` checks the listing and updates it in one operation. If another buyer got there first, `refuse()` explains why the second hold failed.',
    intro: 'Use defineCommand() in a server module. These options control which records the handler can touch and how it accepts input.',
    props: [
      ['source', 'The data source that runs the transaction. Required.'],
      ['target', 'The table the command acts on. Required.'],
      ['targets', 'Choose one record, many selected records, or none for a creation form. The default is one.'],
      ['read, write', 'Other tables the handler can access. Mistri checks this declaration at type-check time and at runtime.'],
      ['when', 'A condition that controls button visibility and is checked again inside the transaction.'],
      ['input, output', 'Declare the form fields and the shape of the result returned by the handler.'],
      ['track', 'Choose what to keep for a retry. The default depends on the caller.'],
    ],
  },
  'docs/workflows': {
    pattern: 1,
    name: 'Workflows',
    heading: 'Wait a few days,',
    accent: 'not a few seconds.',
    lead: 'A workflow saves the result of each completed step. It can wait for a deadline or an event and resume after a restart.',
    file: 'lintel/late-fees.ts',
    source: repo + 'lintel/late-fees.ts',
    code: [
      'export const lateFees = defineWorkflow({',
      '  start: {',
      '    event: rentPosted,',
      '    key: (event) => event.period,',
      '  },',
      "  runAs: 'rent-poster',",
      '  async run(w, start) {',
      "    await w.until('grace', graceEnds(start.dueOn))",
      "    await w.run('assess', 'assessLateFees', {",
      '      input: { period: start.period },',
      '    })',
      '  },',
      '})',
    ],
    text: 'Lintel starts one workflow per rent period. The `grace` timer waits until the deadline. The `assess` step then asks a command to check which leases owe a late fee.',
    intro: 'Inside defineWorkflow(), give each step a name. Run one step at a time so the stored results can be replayed in order.',
    props: [
      ['w.run()', 'Execute an app command under the workflow’s identity. Completed steps return their stored result.'],
      ['w.call()', 'Call a webhook with an idempotency key. The destination can receive the request more than once.'],
      ['w.waitFor()', 'Wait for a matching event. Returns null when the timeout expires.'],
      ['w.sleep()', 'Pause for a duration, such as two days.'],
      ['w.until()', 'Wait until a specific date or time.'],
      ['w.now()', 'Read the current time as a recorded step.'],
    ],
  },
  'docs/email': {
    pattern: 2,
    name: 'Email',
    heading: 'One action,',
    accent: 'three orders.',
    lead: 'Queue a notification when a record changes. Mistri sends it after the write commits and checks who can receive it.',
    file: 'app.ts · notify rule',
    source: '#mail-to-an-address-a-record-holds',
    code: [
      'orders: {',
      '  notify: [{',
      "    on: { changes: 'status' },",
      "    when: 'status = shipped',",
      "    title: 'Order {id} has shipped.',",
      '    send: {',
      "      channel: 'email',",
      "      to: 'customer_email',",
      "      consent: 'mail_ok',",
      '    },',
      '  }],',
      '}',
    ],
    text: 'A bulk command marks the selected orders as shipped. The `notify` rule above applies to each changed order. Before sending, Mistri checks consent, unsubscribes and rate limits. An opted-out buyer’s order can still ship.',
    intro: 'Add an email connection to mistri.json. Use a resource’s notify rule to specify what changes should produce a message.',
    props: [
      ['on', 'Choose the event that triggers the notice, such as a change to the status column.'],
      ['when', 'Limit notices to records that match the condition.'],
      ['title', 'Use the notice title as the subject. Reference row values with braces.'],
      ['send.to', 'Name the column that contains the recipient’s email address.'],
      ['send.consent', 'Name the column that records the recipient’s permission.'],
      ['links.secret', 'Set a secret on the email connection to sign unsubscribe links for record addresses.'],
      [
        'mistri mail preview',
        'Check up to 32 due notices in one tenant without sending. Run mistri docs mail-preview for the decision codes.',
      ],
      ['log:', 'Development transport that writes messages to the log without sending them.'],
    ],
  },
};
