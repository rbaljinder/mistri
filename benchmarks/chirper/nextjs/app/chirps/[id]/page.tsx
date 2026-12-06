import { cache } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { queryDetail } from '../../../lib/db';

export const revalidate = 30;
export const dynamicParams = true;

export async function generateStaticParams() {
  return [];
}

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

export default async function ChirpDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const chirp = await getChirp(Number(id));
  if (!chirp) notFound();
  return (
    <main>
      <a href="/feed">Back to feed</a>
      <h1>{chirp.text}</h1>
      <p>By {chirp.author.username}</p>
    </main>
  );
}
