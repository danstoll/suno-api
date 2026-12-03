import { NextRequest, NextResponse } from 'next/server';
import { finishAuth } from '@/lib/SunoOfficial';

export const dynamic = 'force-dynamic';

/** GET /api/official/auth/callback?code=...&state=... (Suno redirects here after consent). */
export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get('code');
  const state = req.nextUrl.searchParams.get('state');
  const err = req.nextUrl.searchParams.get('error');
  if (err) return NextResponse.json({ error: err, detail: req.nextUrl.searchParams.get('error_description') }, { status: 400 });
  if (!code || !state) return NextResponse.json({ error: 'missing code or state' }, { status: 400 });
  try {
    const r = await finishAuth(code, state);
    return new NextResponse(`Signed in to Suno's official API. Scopes: ${r.scope ?? '(not reported)'}. You can close this tab.`,
      { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  } catch (e: any) {
    return NextResponse.json({ error: String(e?.message ?? e) }, { status: 500 });
  }
}
