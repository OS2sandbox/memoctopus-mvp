import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { auth } from '@/lib/auth';
import { recordAuthzDenied } from '@/lib/audit/authz-denied';
import { safeLogError } from '@/lib/audit/safe-log';
import { loginRefusal, type AuthSession } from './guard';
import { resolvePrincipal } from './principal';
import type { Principal } from './types';

interface AppAccess {
  session: AuthSession;
  principal: Principal;
}

/**
 * Access gate for the /api routes without a capability of their own, with the same
 * refusal as the (app) layout: no session -> 401; lookup fails -> 503 (fail closed);
 * refused principal -> 403 (+ denial event); else the session and live principal.
 * Call it before reading the body.
 */
export async function requireAppAccess(): Promise<AppAccess | NextResponse> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const access = await appAccessForUser(session.user.id);
  if (access === 'unavailable') {
    return NextResponse.json({ error: 'Adgangskontrol er midlertidigt utilgængelig' }, { status: 503 });
  }
  if (access === 'forbidden') return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  return { session, principal: access };
}

/** The same check for a caller identified otherwise (the Outlook add-in's Entra token); `forbidden` already wrote the denial. */
export async function appAccessForUser(userId: string): Promise<Principal | 'unavailable' | 'forbidden'> {
  let principal: Principal;
  try {
    principal = await resolvePrincipal(userId);
  } catch (err) {
    safeLogError('app-access principal', err);
    return 'unavailable';
  }

  const refusal = loginRefusal(principal);
  if (refusal) {
    recordAuthzDenied({ actorUserId: principal.userId, required: 'login', reason: refusal });
    return 'forbidden';
  }
  return principal;
}
