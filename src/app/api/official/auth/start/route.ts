import { NextRequest, NextResponse } from 'next/server';
import { startAuth, authStatus } from '@/lib/SunoOfficial';

export const dynamic = 'force-dynamic';

/**
 * GET /api/official/auth/start
 * Registers this app with Suno's OAuth server (first time only) and redirects to
 * Suno's sign-in and consent page. Open it in a browser on this PC. After you
 * approve, Suno sends you back to /api/official/auth/callback.
 * Add ?json=1 to get the URL instead of a redirect.
 */
export async function GET(req: NextRequest) {
  try {
    const origin = req.nextUrl.origin.replace('127.0.0.1', 'localhost');
    const url = await startAuth(`${origin}/api/official/auth/callback`);
    if (req.nextUrl.searchParams.get('json')) return NextResponse.json({ authorize_url: url, status: authStatus() });
    return NextResponse.redirect(url);
  } catch (e: any) {
    return NextResponse.json({ error: String(e?.message ?? e) }, { status: 500 });
  }
}
