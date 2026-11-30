// Client-side view of GET /api/me (pure, bundled into client components). Advisory only:
// the server re-checks every capability on every request.
import { visibleSections, type AdminSection } from './admin-sections';
import type { AccessSource } from './config';
import type { Capability, RoleKey } from './types';

export interface MeResponse {
  user: { id: string; name: string; email: string };
  roles: RoleKey[];
  capabilities: Capability[];
  source: AccessSource;
  /** True when the in-app role/org administration is unavailable (kill switch off, or roles owned elsewhere). */
  readOnly: boolean;
  /** True when a person with no active role is refused at login; false means they hold the implicit bruger role. */
  requireRoleToLogin: boolean;
}

/** Shape check for an untrusted JSON body; false means "treat as no data". */
export function isMeResponse(value: unknown): value is MeResponse {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  const user = v.user as Record<string, unknown> | null | undefined;
  return (
    typeof user === 'object' &&
    user !== null &&
    typeof user.id === 'string' &&
    Array.isArray(v.roles) &&
    Array.isArray(v.capabilities) &&
    (v.source === 'local' || v.source === 'rollekatalog' || v.source === 'claims') &&
    typeof v.readOnly === 'boolean'
  );
}

/** /api/me answers 403 for disabled users, so a successful response is never disabled. */
export function visibleSectionsForMe(me: MeResponse): AdminSection[] {
  return visibleSections({
    userId: me.user.id,
    directoryUserUuid: null,
    roles: me.roles,
    capabilities: me.capabilities,
    disabled: false,
    source: me.source,
  });
}
