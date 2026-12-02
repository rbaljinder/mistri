import { NextRequest, NextResponse } from 'next/server';
import { queryFeed } from '../../../../lib/db';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const payload = await queryFeed(sp.get('before'), sp.get('after'));
  return NextResponse.json(payload);
}
