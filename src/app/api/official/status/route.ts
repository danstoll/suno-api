import { NextResponse } from 'next/server';
import { authStatus } from '@/lib/SunoOfficial';

export const dynamic = 'force-dynamic';

/** GET /api/official/status: is this app signed in to Suno's official API (no secrets returned). */
export async function GET() {
  return NextResponse.json(authStatus());
}
