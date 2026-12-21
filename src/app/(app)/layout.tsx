import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { TopBar } from '@/components/layout/TopBar';
import { ReviewAudioProvider } from '@/lib/review-audio-context';
import { StorageScope } from '@/components/providers/StorageScope';
import { RecordingRecovery } from '@/components/providers/RecordingRecovery';
import { NoAccess } from '@/components/layout/NoAccess';
import { AccessUnavailable } from '@/components/layout/AccessUnavailable';
import { safeLogError } from '@/lib/audit/safe-log';
import { auth } from '@/lib/auth';
import { OnboardingProvider } from '@/lib/onboarding/context';
import { WelcomeTour } from '@/components/onboarding/WelcomeTour';
import { loginRefusal } from '@/lib/authz/guard';
import { recordAuthzDenied } from '@/lib/audit/authz-denied';
import { resolvePrincipal } from '@/lib/authz/principal';
import { SESSION_EXPIRED_URL } from '@/lib/authz/page-gate';

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // Authoritative auth gate for EVERY route under (app). The middleware only
  // checks that a session cookie is present (a fast UX redirect, not a security
  // boundary), so a forged or expired cookie would otherwise render these pages.
  // Validating the actual token server-side here — before any authenticated UI
  // is sent — closes that bypass and cannot be defeated from the client.
  const session = await auth.api.getSession({ headers: await headers() });
  // The marker tells the middleware not to bounce this request straight back here on
  // the strength of the same cookie we just rejected (it would loop), see SESSION_EXPIRED_URL.
  if (!session) redirect(SESSION_EXPIRED_URL);

  // A refused principal (loginRefusal; the /api routes refuse it via requireAppAccess) gets no
  // app shell, and an unresolvable one a retry screen: fail closed.
  let principal;
  try {
    principal = await resolvePrincipal(session.user.id);
  } catch (err) {
    safeLogError('app-layout principal', err);
    return <AccessUnavailable />;
  }
  const refusal = loginRefusal(principal);
  if (refusal) {
    recordAuthzDenied({ actorUserId: principal.userId, required: 'login', reason: refusal });
    return <NoAccess reason={refusal} />;
  }

  // Bind client-side storage to this user so a different user on the same browser
  // never reads their meetings from the shared origin database.
  //
  // OnboardingProvider fetches its own state client-side (GET /api/onboarding/state)
  // rather than this server component awaiting the same DB round trip on every
  // authenticated page load, including the recording screen, for a feature that is
  // purely a client-interactive nicety.
  //
  // RecordingRecovery sits inside StorageScope because it reads this user's
  // recording ledger.
  return (
    <StorageScope userId={session.user.id}>
      <RecordingRecovery />
      <ReviewAudioProvider>
        <OnboardingProvider>
          <div className="min-h-screen bg-[var(--bg)]">
            <TopBar />
            <main>{children}</main>
            <WelcomeTour />
          </div>
        </OnboardingProvider>
      </ReviewAudioProvider>
    </StorageScope>
  );
}
