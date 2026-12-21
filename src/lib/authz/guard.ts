import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { auth } from '@/lib/auth';
import { withHandler } from '@/lib/api-handler';
import { recordAuthzDenied } from '@/lib/audit/authz-denied';
import type { HeaderSource } from '@/lib/audit/request-context';
import { requireRoleToLogin } from './config';
import { hasCapability } from './permissions';
import { resolvePrincipal } from './principal';
import type { Capability, Principal } from './types';

export type AuthSession = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

interface AuthzContext<P = Record<string, never>> {
  session: AuthSession;
  principal: Principal;
  /** The awaited Next 15 route params; an empty object for routes without any. */
  params: P;
}

// Exactly Next 15's 2nd argument (not optional): next build's route type check rejects anything else.
type RouteContext<P> = { params: Promise<P> };

const FORBIDDEN = () => NextResponse.json({ error: 'Forbidden' }, { status: 403 });

export { hasCapability };

/** null when the principal holds the capability, otherwise a 403 (and a denial event). */
export function requireCapability(
  principal: Principal,
  capability: Capability,
  entity?: { type: string; id: string },
  req?: HeaderSource,
): NextResponse | null {
  if (hasCapability(principal, capability)) return null;
  recordAuthzDenied({
    req,
    actorUserId: principal.userId,
    required: capability,
    reason: principal.disabled ? 'disabled' : 'missing_capability',
    entityType: entity?.type,
    entityId: entity?.id,
  });
  return FORBIDDEN();
}

/**
 * Route-handler wrapper: session (401) -> live principal -> loginRefusal (403) -> capability (403)
 * -> handler. Anything thrown becomes withHandler's JSON 500 (503 for a ConfigError).
 * A null capability means "any signed-in user who may use the app at all".
 */
export function withAuthz<P = Record<string, never>>(
  label: string,
  capability: Capability | null,
  handler: (req: NextRequest, ctx: AuthzContext<P>) => Response | Promise<Response>,
): (req: NextRequest, routeCtx: RouteContext<P>) => Promise<Response> {
  return withHandler(label, async (req: NextRequest, routeCtx: RouteContext<P>) => {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const principal = await resolvePrincipal(session.user.id);
    // Same refusal as requireAppAccess and the (app) layout, even for a null capability.
    const refusal = loginRefusal(principal);
    if (refusal) {
      recordAuthzDenied({ actorUserId: principal.userId, required: capability ?? 'login', reason: refusal, req });
      return FORBIDDEN();
    }
    if (capability) {
      const denied = requireCapability(principal, capability, undefined, req);
      if (denied) return denied;
    }

    const params = (routeCtx?.params ? await routeCtx.params : {}) as P;
    return handler(req, { session, principal, params });
  });
}

/** null = not signed in. A disabled principal is returned as-is; the caller must treat it as no access. */
export async function getPrincipalForServerComponent(): Promise<Principal | null> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return null;
  return resolvePrincipal(session.user.id);
}

/** Why a signed-in principal may not use the app at all (disabled; no role under REQUIRE_ROLE_TO_LOGIN), or null. */
export function loginRefusal(principal: Principal): 'disabled' | 'no_role' | null {
  if (principal.disabled) return 'disabled';
  if (requireRoleToLogin() && principal.roles.length === 0) return 'no_role';
  return null;
}
