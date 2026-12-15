import { action, commandForm, dashboard, defineApp, integrationsForm, listView } from '@mistriwork/mistri/app';
import type { App } from './mistri-schema.d.ts';

export default defineApp<App>({
  id: 'booking',
  name: 'Clay Studio',
  connection: 'booking',
  auth: {
    providers: ['email'],
    public: { read: ['slot'] },
    roles: {
      admin: { label: 'Studio manager', read: true, commands: ['admit'] },
      processor: { label: 'Payment processor', service: true, read: ['slot', 'reservation'], commands: ['settle', 'refund', 'cancel'] },
    },
  },
  resources: {
    slot: { access: 'write', recordLabel: '{session}', display: { cents: { format: 'money', minor: true } }, labels: { cents: 'Price' } },
    reservation: {
      access: 'write',
      recordLabel: '{reference}',
      actions: { admit: action('Check in', { command: 'admit' }) },
      display: { cents: { format: 'money', minor: true } },
      labels: { cents: 'Price' },
    },
  },
  views: {
    availability: listView('Upcoming workshops', 'slot', {
      query: 'status = open and starts_at > now',
      show: ['session', 'cents'],
      sort: 'starts_at',
    }),
    reserve: commandForm('Reserve a workshop', 'reserve', {
      public: true,
      description: 'Each workshop is a private lesson for one person. Reserve a time for $45, then pay the studio using your reference.',
      submitLabel: 'Hold my place',
      done: { title: 'Place held', description: 'Keep this reference. Your pass becomes valid after payment.' },
    }),
    bookings: listView('Reservations', 'reservation', {
      show: ['reference', 'slot_id.session', 'email', 'cents', 'status', 'admitted_at'],
      filters: ['status'],
    }),
    passes: listView('Valid passes', 'reservation', {
      query: 'status = paid and admitted_at is empty',
      show: ['slot_id.session', 'email', 'reference'],
    }),
    settings: dashboard('Settings', [integrationsForm('Sandbox payments')]),
  },
  home: [{ view: 'availability', signedOut: true }, { view: 'bookings' }],
  nav: ['bookings', 'passes', 'availability', 'settings'],
  ui: {
    timezone: 'UTC',
    theme: { preset: 'gallery', accent: '#994323' },
    site: {
      links: [
        { label: 'Workshops', view: 'availability' },
        { label: 'Reserve a place', href: '/form/reserve' },
      ],
      signIn: 'footer',
    },
  },
});
