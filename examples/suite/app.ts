import { assistant, deck, defineApp, listView } from '@mistriwork/mistri/app';

export default defineApp({
  id: 'northstar-suite',
  name: 'Northstar Workspace',
  shortName: 'Northstar',
  ui: { theme: { preset: 'porcelain' }, shell: { layout: 'rail' } },
  resources: {
    doc: {
      access: 'write',
      display: {
        status: { tone: { published: 'good', in_review: 'warn', draft: 'neutral' } },
        body: { format: 'richText' },
      },
    },
    slide: {
      access: 'write',
      display: {
        arr: { format: 'money', whole: true },
        nrr: { format: 'percent' },
        gross_margin: { format: 'percent' },
      },
    },
    thread: {
      access: 'write',
      display: {
        priority: { tone: { urgent: 'bad', high: 'warn', normal: 'neutral' } },
        status: { tone: { open: 'info', waiting: 'warn', closed: 'good' } },
      },
    },
    budget_line: {
      access: 'write',
      display: {
        q1_actual: { format: 'money', whole: true },
        q2_forecast: { format: 'money', whole: true },
        annual_budget: { format: 'money', whole: true },
        status: { tone: { approved: 'good', review: 'warn', draft: 'neutral' } },
      },
    },
  },
  views: {
    docs: listView('Docs', 'doc', {
      icon: 'file-text',
      show: ['title', 'status', 'owner', 'updated_at'],
      docs: {
        row: { primary: 'title', badge: 'status' },
        parent: 'parent_id',
        body: 'body',
        status: 'status',
        owner: 'owner',
        updatedAt: 'updated_at',
        drawer: ['outline', 'comments', 'assistant'],
      },
    }),
    sheets: listView('Planning Sheet', 'budget_line', {
      icon: 'table',
      show: ['department', 'category', 'owner', 'status', 'q1_actual', 'q2_forecast', 'annual_budget', 'notes'],
      editable: ['status', 'q2_forecast', 'annual_budget', 'notes'],
      filters: ['department', 'status'],
      totals: ['q1_actual', 'q2_forecast', 'annual_budget'],
    }),
    slides: listView('Board Deck', 'slide', {
      icon: 'monitor',
      presentation: deck('heading', {
        subtitle: 'eyebrow',
        body: 'body',
        layout: 'layout',
        notes: 'notes',
        order: 'position',
        metrics: ['arr', 'nrr', 'gross_margin'],
        present: true,
      }),
    }),
    inbox: listView('Inbox', 'thread', {
      icon: 'tray',
      show: ['subject', 'sender', 'priority', 'sla', 'status'],
      inbox: {
        row: { primary: 'subject' },
        sender: 'sender',
        preview: 'preview',
        unread: 'unread',
        sla: 'sla',
        priority: 'priority',
        askAi: true,
        contextFields: ['status', 'owner', 'sla', 'priority'],
        detail: ['body'],
      },
    }),
  },
  assistant: assistant({
    instructions: 'Collaborative workspace assistant. Draft documents, summarize inbox threads, and synthesize board deck KPIs.',
    starters: ['Summarize Q4 Product Strategy', 'Which inbox threads are urgent?'],
    placement: ['panel', 'record'],
  }),
  home: 'docs',
  nav: ['docs', 'sheets', 'slides', 'inbox'],
});
