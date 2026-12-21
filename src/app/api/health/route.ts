import { NextResponse } from 'next/server';
import { emailPasswordEnabled, enabledAuthProviders } from '@/lib/auth/providers';

export const dynamic = 'force-dynamic';

/**
 * Liveness (always 200, the compose healthcheck and nginx's depends_on rely on it)
 * plus `signIn`: whether anybody can sign in at all. `none` means no provider was
 * usable and password sign-in is off, e.g. an AUTH_CONFIG_FILE that is missing,
 * unreadable or has no valid provider (only a warning in the log otherwise).
 * A deploy checks `"signIn":"ok"` before telling anyone. No names, no counts.
 */
export function GET() {
  let signIn: 'ok' | 'none' | 'error';
  try {
    signIn = enabledAuthProviders().length > 0 || emailPasswordEnabled() ? 'ok' : 'none';
  } catch {
    signIn = 'error';
  }
  return NextResponse.json({ status: 'ok', signIn });
}
