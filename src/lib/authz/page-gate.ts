// Server-side gates for the admin pages. The layout does not re-render on client-side
// navigation, so each page repeats the check for its own section.
import { notFound, redirect } from 'next/navigation';
import { canAccessSection, visibleSections, type AdminSectionKey, type AdminSection } from './admin-sections';
import { safeLogError } from '@/lib/audit/safe-log';
import { getPrincipalForServerComponent } from './guard';
import type { Principal } from './types';

/** The access check itself failed (e.g. the database is down), not "not allowed": fail closed to the retry screen. */
export class AccessCheckUnavailableError extends Error {
  constructor() {
    super('access check unavailable');
    this.name = 'AccessCheckUnavailableError';
  }
}

async function lookupPrincipal(label: string): Promise<Principal | null> {
  try {
    return await getPrincipalForServerComponent();
  } catch (err) {
    safeLogError(label, err);
    throw new AccessCheckUnavailableError();
  }
}

/** Where a request without a valid session goes; the marker makes the middleware drop the dead cookie. */
export const SESSION_EXPIRED_URL = '/?expired=1';

/** Not signed in -> '/'. No capability for any admin section -> 404 (hides that the area exists). */
export async function requireAnyAdminSection(): Promise<{ principal: Principal; sections: AdminSection[] }> {
  const principal = await lookupPrincipal('admin layout principal');
  if (!principal) redirect(SESSION_EXPIRED_URL);
  const sections = visibleSections(principal);
  if (principal.disabled || sections.length === 0) notFound();
  return { principal, sections };
}

export async function requireAdminSection(key: AdminSectionKey): Promise<Principal> {
  const principal = await lookupPrincipal('admin page principal');
  if (!principal) redirect(SESSION_EXPIRED_URL);
  if (principal.disabled || !canAccessSection(principal, key)) notFound();
  return principal;
}
