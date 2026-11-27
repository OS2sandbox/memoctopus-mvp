import { NextResponse } from 'next/server';
import { withAuthz } from '@/lib/authz/guard';
import { accessSource, localAdminEnabled, requireRoleToLogin } from '@/lib/authz/config';

// Advisory only (the server re-checks every capability on every request). Whitelisted fields only.
export const GET = withAuthz('me/GET', null, async (_req, { session, principal }) => {
  const source = accessSource();
  return NextResponse.json({
    user: { id: session.user.id, name: session.user.name, email: session.user.email },
    roles: principal.roles,
    capabilities: principal.capabilities,
    source,
    readOnly: !localAdminEnabled(),
    requireRoleToLogin: requireRoleToLogin(),
  });
});
