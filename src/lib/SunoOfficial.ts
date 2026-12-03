/**
 * Client for Suno's official public API (https://api.suno.com/v0/...).
 *
 * This is the same API that Suno's official MCP server (https://api.suno.com/mcp)
 * calls. Found 2026-11-22 by reading the MCP's 401 responses:
 *   - https://api.suno.com/.well-known/oauth-protected-resource names the
 *     authorization server https://studio-api-prod.suno.com/api/v2/external/oauth
 *   - that server supports dynamic client registration, PKCE (S256), public
 *     clients (token_endpoint_auth_method "none") and refresh tokens.
 *   - /v0/* without a token answers 401 "missing API key"; with an OAuth bearer
 *     it acts as the signed-in suno.com user, exactly as the MCP does.
 *
 * Why both clients exist: the official API is stable and documented by its own
 * MCP tool descriptions, but it does not expose everything the web client can do
 * (custom-mode Inspo, style summaries, song cover images, pins, playlist edits).
 * Those stay on the internal API in SunoApi.ts. See OFFICIAL-API.md.
 *
 * Tokens live in .suno-profile/official-oauth.json (gitignored), never in .env.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const OFFICIAL_API = 'https://api.suno.com';
const AUTH_BASE = 'https://studio-api-prod.suno.com/api/v2/external/oauth';
const STORE = path.join(process.cwd(), '.suno-profile', 'official-oauth.json');

// The scopes the API advertises in its protected-resource metadata. Visuals
// tools exist in the MCP but no visuals scope is advertised; add it here if a
// /v0 visuals call answers 403 for a missing scope.
export const OFFICIAL_SCOPES = [
  'api:v0', 'offline_access', 'profile:read', 'credits:spend',
  'library:read', 'library:search', 'library:write', 'download'
].join(' ');

type Store = {
  client_id?: string;
  redirect_uri?: string;
  pending?: { state: string; verifier: string; created: number };
  access_token?: string;
  refresh_token?: string;
  expires_at?: number; // epoch ms
  scope?: string;
};

function load(): Store {
  try { return JSON.parse(fs.readFileSync(STORE, 'utf8')); } catch { return {}; }
}
function save(s: Store) {
  fs.mkdirSync(path.dirname(STORE), { recursive: true });
  fs.writeFileSync(STORE, JSON.stringify(s, null, 2), { mode: 0o600 });
}
const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Register this app as an OAuth client once (dynamic client registration). */
async function ensureClient(redirect_uri: string): Promise<Store> {
  const s = load();
  if (s.client_id && s.redirect_uri === redirect_uri) return s;
  const r = await fetch(`${AUTH_BASE}/register/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Daddy Wombat suno-api (homelab)',
      redirect_uris: [redirect_uri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: OFFICIAL_SCOPES
    })
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.client_id) throw new Error(`client registration failed: ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
  const next = { ...s, client_id: j.client_id, redirect_uri };
  save(next);
  return next;
}

/** Step 1: build the URL the user opens to sign in to Suno and approve access. */
export async function startAuth(redirect_uri: string): Promise<string> {
  const s = await ensureClient(redirect_uri);
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));
  save({ ...s, pending: { state, verifier, created: Date.now() } });
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: s.client_id!,
    redirect_uri,
    scope: OFFICIAL_SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: OFFICIAL_API
  });
  return `${AUTH_BASE}/authorize/?${q}`;
}

async function tokenRequest(params: Record<string, string>): Promise<Store> {
  const s = load();
  const r = await fetch(`${AUTH_BASE}/token/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: s.client_id!, resource: OFFICIAL_API, ...params })
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`token request failed: ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
  const next: Store = {
    ...load(),
    pending: undefined,
    access_token: j.access_token,
    refresh_token: j.refresh_token ?? s.refresh_token,
    expires_at: Date.now() + (Number(j.expires_in ?? 3600) - 60) * 1000,
    scope: j.scope ?? s.scope
  };
  save(next);
  return next;
}

/** Step 2: the redirect lands here with ?code=&state=. */
export async function finishAuth(code: string, state: string): Promise<{ scope?: string }> {
  const s = load();
  if (!s.pending || s.pending.state !== state) throw new Error('state mismatch: start the sign-in again');
  if (Date.now() - s.pending.created > 15 * 60 * 1000) throw new Error('sign-in took too long: start again');
  const t = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: s.redirect_uri!,
    code_verifier: s.pending.verifier
  });
  return { scope: t.scope };
}

async function accessToken(): Promise<string> {
  let s = load();
  if (!s.access_token) throw new Error('not signed in: open /api/official/auth/start first');
  if (s.expires_at && Date.now() > s.expires_at) {
    if (!s.refresh_token) throw new Error('token expired and no refresh token: sign in again');
    s = await tokenRequest({ grant_type: 'refresh_token', refresh_token: s.refresh_token });
  }
  return s.access_token!;
}

export function authStatus() {
  const s = load();
  return {
    registered: Boolean(s.client_id),
    signed_in: Boolean(s.access_token),
    expires_at: s.expires_at ? new Date(s.expires_at).toISOString() : null,
    has_refresh_token: Boolean(s.refresh_token),
    scope: s.scope ?? null
  };
}

/**
 * Call any /v0 endpoint as the signed-in user. Returns Suno's status and body
 * as-is (no throwing on 4xx), so callers see Suno's own error reasons.
 */
export async function v0(method: string, p: string, body?: unknown, headers: Record<string, string> = {}) {
  if (!p.startsWith('/v0/') || p.includes('://') || p.includes('..')) throw new Error(`bad path '${p}'`);
  const doCall = async (tok: string) => fetch(`${OFFICIAL_API}${p}`, {
    method,
    headers: {
      Authorization: `Bearer ${tok}`,
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  let r = await doCall(await accessToken());
  if (r.status === 401 && load().refresh_token) {
    const s = await tokenRequest({ grant_type: 'refresh_token', refresh_token: load().refresh_token! });
    r = await doCall(s.access_token!);
  }
  const text = await r.text();
  let data: unknown = text;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, data };
}
