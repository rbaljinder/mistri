import { createFileRoute } from '@tanstack/react-router';
import { queryDetail } from '../../../lib/db';

export const Route = createFileRoute('/api/v1/chirps_/$id')({
  server: {
    handlers: {
      GET: async ({ params }) => {
        const id = Number(params.id);
        if (!Number.isSafeInteger(id) || id <= 0) {
          return Response.json({ error: 'Invalid chirp id' }, { status: 400 });
        }
        const chirp = await queryDetail(id);
        if (!chirp) {
          return Response.json({ error: 'Not found' }, { status: 404 });
        }
        return Response.json(chirp);
      },
    },
  },
});
