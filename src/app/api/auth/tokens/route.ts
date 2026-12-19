import { NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { currentSession, newToken } from '@/server/auth';
import { hashToken, storedScope } from '@/server/automation';
import { query } from '@/server/db';
import { syncConfigured } from '@/server/env';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Scoped, revocable automation credentials (R30). The token itself is shown once. */
export async function GET() {
  if (!syncConfigured()) return NextResponse.json({ tokens: [] });
  const session = await currentSession();
  if (!session) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });

  const tokens = await query<{ id: string; name: string; token_hash: string; created_at: Date; last_used: Date | null }>(
    'select id, name, token_hash, created_at, last_used from automation_tokens where owner_id = $1 and revoked_at is null order by created_at desc',
    [session.ownerId],
  );
  return NextResponse.json({
    tokens: tokens.map(({ id, name, created_at, last_used, token_hash }) =>
      ({ id, name, created_at, last_used, scope: storedScope(token_hash) })),
  }, { headers: { 'Cache-Control': 'private, no-store' } });
}

export async function POST(request: Request) {
  if (!syncConfigured()) return NextResponse.json({ error: 'Not configured.' }, { status: 501 });
  const session = await currentSession();
  if (!session) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });

  let body: { name?: unknown; scope?: unknown };
  try {
    const raw = await request.text();
    body = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return NextResponse.json({ error: 'Invalid token request.' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some((key) => key !== 'name' && key !== 'scope')) {
    return NextResponse.json({ error: 'Use name and a single scope field.' }, { status: 400 });
  }
  // Name-only requests retain the original API contract.
  const scope = body.scope === undefined ? 'full' : body.scope;
  if (scope !== 'tasks:read' && scope !== 'full') {
    return NextResponse.json({ error: 'Choose tasks:read or full.' }, { status: 422 });
  }
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : 'Automation token';
  const token = (scope === 'tasks:read' ? 'td_read_' : '') + newToken(32);
  const id = randomUUID();
  await query('insert into automation_tokens (id, owner_id, name, token_hash) values ($1, $2, $3, $4)', [
    id, session.ownerId, name, hashToken(token, scope),
  ]);
  // Returned once and never stored in plain text.
  return NextResponse.json({ id, name, token, scope }, { headers: { 'Cache-Control': 'private, no-store' } });
}

export async function DELETE(request: Request) {
  if (!syncConfigured()) return NextResponse.json({ error: 'Not configured.' }, { status: 501 });
  const session = await currentSession();
  if (!session) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });

  const id = new URL(request.url).searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'A token id is required.' }, { status: 400 });
  await query('update automation_tokens set revoked_at = now() where id = $1 and owner_id = $2', [id, session.ownerId]);
  return NextResponse.json({ ok: true });
}
