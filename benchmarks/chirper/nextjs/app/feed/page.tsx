import { queryFeed } from '../../lib/db';

export const revalidate = 30;

export const metadata = {
  title: 'Chirper — Latest Feed',
  description: 'Latest 50 chirps rendered server-side with Next.js 16 ISR.',
};

export default async function FeedPage() {
  const { data: rows } = await queryFeed(null, null);
  return (
    <main>
      <h1>Chirper Feed</h1>
      <ul>
        {rows.map((chirp) => (
          <li key={chirp.id}>
            <a href={`/chirps/${chirp.id}`}>
              <strong>{chirp.author.username}</strong>: {chirp.text}
            </a>
          </li>
        ))}
      </ul>
      <p>{rows.length} chirps</p>
    </main>
  );
}
