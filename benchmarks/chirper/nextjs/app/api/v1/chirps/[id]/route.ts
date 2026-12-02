import { NextResponse } from 'next/server';
import { queryDetail } from '../../../../../lib/db';

export const dynamic = 'force-dynamic';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id: rawId } = await context.params;
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return NextResponse.json({ error: 'Invalid chirp id' }, { status: 400 });
  }
  const chirp = await queryDetail(id);
  if (!chirp) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  return NextResponse.json(chirp);
}
