import { commandForm, defineApp, listView } from '@mistriwork/mistri/app';
import type { App } from './mistri-schema.d.ts';

export default defineApp<App>({
  id: 'booking',
  name: 'Clay Studio',
  connection: 'booking',
  auth: {
    providers: ['email'],
    public: { read: ['slot'] },
    roles: {
      admin: { label: 'Studio manager', read: true },
    },
  },
  resources: {
    slot: { access: 'write', recordLabel: '{session}', display: { cents: { format: 'money', minor: true } }, labels: { cents: 'Price' } },
    reservation: {
      access: 'write',
      recordLabel: '{reference}',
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
      description: 'Each workshop is a private lesson for one person. Reserve a time for $45, then keep your booking reference.',
      submitLabel: 'Hold my place',
      done: { title: 'Place held', description: 'Bring your booking reference to the studio.' },
    }),
    bookings: listView('Reservations', 'reservation', {
      show: ['reference', 'slot_id.session', 'email', 'cents'],
    }),
  },
  home: [{ view: 'availability', signedOut: true }, { view: 'bookings' }],
  nav: ['bookings', 'availability'],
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
