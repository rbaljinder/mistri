import { assistant, breakdown, compare, dashboard, defineApp, fields, history, listView, metric, page, rows } from '@mistriwork/mistri/app';

export default defineApp({
  id: 'meridian-desk',
  name: 'Meridian Research Desk',
  shortName: 'Meridian',
  ui: { theme: { preset: 'porcelain' }, shell: { layout: 'workstation' } },
  resources: {
    company: {
      access: 'write',
      segments: {
        focus: { label: 'Focus list', query: 'conviction = high' },
        review: { label: 'Needs review', query: 'rating = review' },
      },
      display: {
        market_cap: { format: 'money', compact: true },
        change_pct: { format: 'number', unit: '%' },
        rating: {
          tone: { outperform: 'good', hold: 'neutral', review: 'warn', underperform: 'bad' },
        },
        conviction: { tone: { high: 'good', medium: 'info', low: 'neutral' } },
      },
    },
  },
  views: {
    coverage: listView('Coverage', 'company', {
      icon: 'briefcase',
      density: 'workstation',
      tabs: ['focus', 'review', { label: 'All' }],
      filters: ['sector', 'rating', 'conviction'],
      show: ['name', 'ticker', 'sector', 'rating', 'price', 'change_pct'],
      workstation: {
        rail: true,
        askAi: true,
        metric: 'price',
        delta: 'change_pct',
        sparkline: 'price_trend',
        aiFields: ['ai_thesis', 'risk_summary'],
        row: { primary: 'name', lines: ['ticker', 'sector'], badge: 'rating' },
        detail: ['ticker', 'sector', 'rating', 'conviction', 'price', 'target_price', 'market_cap'],
        contextPane: {
          defaultTab: 'thesis',
          tabs: [
            { id: 'thesis', label: 'Thesis & Risks', kind: 'fields', fields: ['ai_thesis', 'risk_summary', 'analyst_notes'] },
            { id: 'activity', label: 'Activity', kind: 'activity' },
            { id: 'assistant', label: 'AI Assistant', kind: 'assistant' },
          ],
        },
      },
    }),
    peers: listView('Compare Peers', 'company', {
      icon: 'scales',
      presentation: compare(
        [
          {
            label: 'Valuation',
            fields: [
              { field: 'price', best: 'min' },
              { field: 'target_price', best: 'max' },
              { field: 'market_cap', best: 'max' },
              { field: 'change_pct', best: 'max' },
            ],
          },
          {
            label: 'Coverage',
            fields: ['sector', 'rating', 'conviction'],
          },
        ],
        { primary: 'name', subtitle: 'ticker', badge: 'rating', maxPinned: 4, highlightDifferences: true, aiSummary: true },
      ),
    }),
    sheet: listView('Valuation Sheet', 'company', {
      icon: 'table',
      show: ['ticker', 'name', 'sector', 'rating', 'conviction', 'price', 'target_price', 'market_cap', 'analyst_notes'],
      editable: ['rating', 'conviction', 'target_price', 'analyst_notes'],
      filters: ['sector', 'rating', 'conviction'],
      totals: ['market_cap'],
    }),
    overview: dashboard(
      'Overview',
      [
        metric('Covered companies', 'company', { to: 'coverage', icon: 'briefcase' }),
        metric('Focus list', 'company', { query: 'conviction = high', to: 'coverage', icon: 'star' }),
        metric('Combined market cap', 'company', { measure: 'sum market_cap', figure: 'compact', icon: 'chart-bar' }),
        breakdown('Coverage by rating', 'company', 'rating', { to: 'coverage' }),
        breakdown('Market cap by sector', 'company', 'sector', { measure: 'sum market_cap', to: 'coverage' }),
        rows('High-conviction focus list', 'company', {
          query: 'conviction = high',
          show: ['ticker', 'name', 'sector', 'rating', 'price', 'target_price', 'market_cap'],
          sort: 'market_cap desc',
          limit: 6,
        }),
      ],
      { icon: 'chart-bar' },
    ),
  },
  pages: {
    company: page('company', [
      fields(['ticker', 'sector', 'rating', 'conviction', 'price', 'target_price', 'market_cap', 'change_pct'], {
        title: 'Valuation & Coverage',
        presentation: 'table',
        columns: 2,
      }),
      fields(['ai_thesis', 'risk_summary', 'analyst_notes'], {
        title: 'Research Synthesis',
        presentation: 'table',
        columns: 1,
      }),
      history(),
    ]),
  },
  assistant: assistant({
    instructions: 'Equity research desk assistant. Summarize coverage theses, compare valuation targets, and flag companies for review.',
    starters: ['Which focus companies trade farthest below target?', 'Summarize semiconductor risks'],
    placement: ['panel', 'record'],
  }),
  home: 'coverage',
  nav: ['coverage', 'peers', 'sheet', 'overview'],
});
