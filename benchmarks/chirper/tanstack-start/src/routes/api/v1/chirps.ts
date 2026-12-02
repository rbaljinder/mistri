import { createFileRoute } from '@tanstack/react-router';
import { queryFeed } from '../../../lib/db';

export const Route = createFileRoute('/api/v1/chirps')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const url = new URL(request.url);
        const payload = await queryFeed(
          url.searchParams.get('before'),
          url.searchParams.get('after'),
        );
        return Response.json(payload);
      },
    },
  },
});
