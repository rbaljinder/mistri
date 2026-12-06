import { cache } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { queryDetail } from '../../../../lib/db';

export const dynamic = 'force-dynamic';

const getChirp = cache((id: number) => queryDetail(id));

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const chirp = await getChirp(Number(id));
  if (!chirp) return { title: 'Chirp not found — Chirper', robots: { index: false } };
  return {
    title: `${chirp.text} — ${chirp.author.username}`,
    description: chirp.text,
  };
}

export default async function DynamicChirpDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const chirp = await getChirp(Number(id));
  if (!chirp) notFound();
  return (
    <main>
      <a href="/dynamic/feed">Back to feed</a>
      <h1>{chirp.text}</h1>
      <p>By {chirp.author.username}</p>
    </main>
  );
}
