import { NextRequest, NextResponse } from 'next/server';
import { v0 } from '@/lib/SunoOfficial';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Pass-through to Suno's official API: /api/official/v0/<path> -> https://api.suno.com/v0/<path>
 * Same endpoints the official MCP uses, e.g.
 *   GET  /api/official/v0/account/usage
 *   GET  /api/official/v0/audio/{id}
 *   GET  /api/official/v0/library
 * Query string and JSON body are forwarded; Suno's status and body come back unchanged.
 * Idempotency-Key is forwarded so retries never pay twice.
 */
// Next 16: route params arrive as a Promise.
async function handle(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  const qs = req.nextUrl.search || '';
  let body: unknown = undefined;
  if (req.method !== 'GET' && req.method !== 'DELETE') {
    const t = await req.text();
    if (t) { try { body = JSON.parse(t); } catch { return NextResponse.json({ error: 'body must be JSON' }, { status: 400 }); } }
  }
  const headers: Record<string, string> = {};
  const idem = req.headers.get('idempotency-key');
  if (idem) headers['Idempotency-Key'] = idem;
  try {
    const r = await v0(req.method, `/v0/${path.map(encodeURIComponent).join('/')}${qs}`, body, headers);
    return NextResponse.json(r.data, { status: r.status });
  } catch (e: any) {
    return NextResponse.json({ error: String(e?.message ?? e) }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const PUT = handle;
export const DELETE = handle;
