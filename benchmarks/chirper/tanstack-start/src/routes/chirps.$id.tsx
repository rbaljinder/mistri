import { createFileRoute } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { queryDetail } from '../lib/db';

const loadChirp = createServerFn({ method: 'GET' })
  .inputValidator((id: number) => id)
  .handler(async ({ data: id }) => {
    return queryDetail(id);
  });

export const Route = createFileRoute('/chirps/$id')({
  loader: ({ params }) => loadChirp({ data: Number(params.id) }),
  component: ChirpDetailPage,
});

function ChirpDetailPage() {
  const chirp = Route.useLoaderData();
  if (!chirp) {
    return (
      <main>
        <h1>Chirp not found</h1>
      </main>
    );
  }
  return (
    <main>
      <a href="/feed">Back to feed</a>
      <h1>{chirp.text}</h1>
      <p>By {chirp.author.username}</p>
    </main>
  );
}
