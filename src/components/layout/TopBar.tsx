'use client';

import React, { useMemo, useState, useTransition } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { DeleteAudioDialog } from '@/components/meeting/DeleteAudioDialog';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useIsMobile } from '@/lib/use-is-mobile';
import { useSession } from '@/lib/auth-client';
import { signOutAfterFlush } from '@/lib/sign-out';
import { clearPendingUploads } from '@/lib/pending-upload';
import { useReviewAudio } from '@/lib/review-audio-context';
import { useLeaveGuard, pauseBeforeLeaving } from '@/lib/recording/leave-guard';
import { useOnboarding } from '@/lib/onboarding/context';
import { OnboardingHint } from '@/components/onboarding/OnboardingHint';
import { useMe } from '@/lib/hooks/use-me';
import { visibleSectionsForMe } from '@/lib/authz/me';

export function TopBar() {
  const pathname = usePathname();
  const router = useRouter();
  const isMobile = useIsMobile();
  const [showConfirm, setShowConfirm] = useState(false);
  const [pendingHref, setPendingHref] = useState<string | null>(null);
  const { data: session } = useSession();
  const { hasAudio } = useReviewAudio();
  const recording = useLeaveGuard();
  const [leaveHref, setLeaveHref] = useState<string | null>(null);
  // The recording is being paused before leaving; the dialog stays until it is stored.
  const [stoppingToLeave, setStoppingToLeave] = useState(false);
  const [isPending, startTransition] = useTransition();
  const { openWelcome } = useOnboarding();

  // Advisory: the link is only a shortcut. /admin is gated server-side, and
  // while /api/me is loading (or failed) `me` is null, so ordinary users never
  // see the link flash.
  const { data: me } = useMe();
  const showAdmin = me !== null && visibleSectionsForMe(me).length > 0;

  const nav = [
    { href: '/dashboard', label: 'Optag', exact: true },
    { href: '/arkiv', label: 'Arkiv' },
    ...(showAdmin ? [{ href: '/admin', label: 'Administration', exact: false }] : []),
  ];

  const reviewMeetingId = useMemo(
    () => pathname.match(/^\/meeting\/([^/]+)\/review$/)?.[1] ?? null,
    [pathname],
  );

  function isActive(href: string, exact?: boolean) {
    if (exact) return pathname === href;
    return pathname.startsWith(href);
  }

  function navigate(href: string) {
    startTransition(() => {
      router.push(href);
    });
  }

  // Navigates only once the recording is paused and what it recorded is stored, so it
  // can be continued or finished when the meeting is opened again.
  async function stopAndLeave() {
    if (!leaveHref) return;
    setStoppingToLeave(true);
    try {
      await pauseBeforeLeaving();
      navigate(leaveHref);
    } catch (err) {
      console.error('[TopBar] pausing the recording before leaving failed, staying on it:', err);
    } finally {
      setStoppingToLeave(false);
      setLeaveHref(null);
    }
  }

  function handleNavClick(e: React.MouseEvent, href: string) {
    e.preventDefault();
    if (recording) {
      setLeaveHref(href);
      return;
    }
    if (reviewMeetingId && hasAudio) {
      setPendingHref(href);
      setShowConfirm(true);
      return;
    }
    navigate(href);
  }

  return (
    <>
      {reviewMeetingId && hasAudio && (
        <DeleteAudioDialog
          open={showConfirm}
          onOpenChange={(open) => {
            setShowConfirm(open);
            if (!open) setPendingHref(null);
          }}
          meetingId={reviewMeetingId}
          title="Slet lydfil og forlad mødet?"
          confirmLabel="Slet og forlad"
          onDeleted={() => navigate(pendingHref ?? '/dashboard')}
        />
      )}

      <Dialog open={leaveHref !== null} onOpenChange={(open) => { if (!open && !stoppingToLeave) setLeaveHref(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Forlad optagelsen?</DialogTitle>
            <DialogDescription>
              Optagelsen sættes på pause og gemmes, før du forlader siden. Når du åbner mødet igen, kan du fortsætte optagelsen eller gå til gennemgang.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" disabled={stoppingToLeave} onClick={() => setLeaveHref(null)}>Bliv</Button>
            <Button disabled={stoppingToLeave} onClick={() => void stopAndLeave()}>
              {stoppingToLeave ? 'Sætter optagelsen på pause…' : 'Forlad og sæt på pause'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <header style={{
        position: 'sticky', top: 0, zIndex: 40,
        height: 56, borderBottom: '1px solid var(--line)',
        background: 'var(--bg)',
        display: 'flex', alignItems: 'center',
        padding: isMobile ? '0 16px' : '0 32px', gap: isMobile ? 16 : 28,
      }}>
        {/* Wordmark */}
        <Link
          href="/dashboard"
          onClick={(e) => handleNavClick(e, '/dashboard')}
          style={{
            fontFamily: 'var(--mono)', fontWeight: 500, fontSize: 14,
            letterSpacing: '-0.03em', color: 'var(--ink)',
            textDecoration: 'none', flexShrink: 0,
            display: 'flex', alignItems: 'center',
          }}
        >
          {/* The official OS2 lockup, and nothing beside it. A plain <img> rather
              than next/image: it is a static SVG in public/, and next/image would
              need dangerouslyAllowSVG to serve it at all. */}
          <img
            src="/brand/os2taletiltekst.svg"
            alt="OS2taletiltekst"
            style={{ height: 22, width: 'auto', display: 'block' }}
          />
        </Link>

        {/* Nav */}
        <nav style={{ display: 'flex', gap: isMobile ? 16 : 22, marginLeft: isMobile ? 0 : 28 }}>
          {nav.map((item) => {
            const active = isActive(item.href, item.exact);
            const link = (
              <Link
                key={item.href}
                href={item.href}
                onClick={(e) => handleNavClick(e, item.href)}
                style={{
                  fontSize: 13.5,
                  color: active ? 'var(--ink)' : 'var(--muted)',
                  fontWeight: active ? 500 : 400,
                  textDecoration: 'none',
                  transition: 'color 120ms',
                  opacity: isPending ? 0.5 : 1,
                }}
              >
                {item.label}
              </Link>
            );
            if (item.href === '/arkiv') {
              // Separate keys, so the two steps never share one hint instance.
              if (reviewMeetingId && hasAudio) {
                return (
                  <OnboardingHint key="unsaved-audio" stepId="topbar.unsaved-audio" meetingId={reviewMeetingId}>
                    {link}
                  </OnboardingHint>
                );
              }
              // Not on a review page: its audio loads from IndexedDB a moment after
              // the first render, so the explainer would open, be replaced by the
              // unsaved-audio warning, and count as seen without being read.
              return (
                <OnboardingHint key="arkiv-explainer" stepId="topbar.arkiv-explainer" condition={!reviewMeetingId}>
                  {link}
                </OnboardingHint>
              );
            }
            return link;
          })}
        </nav>

        {/* User / sign-out */}
        {session?.user && (
          <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 12 }}>
            <button
              type="button"
              onClick={openWelcome}
              title="Se en hurtig gennemgang af OS2taletiltekst"
              aria-label="Se en hurtig gennemgang af OS2taletiltekst"
              style={{
                fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--muted)',
                background: 'none', border: '1px solid var(--line)', borderRadius: 4,
                width: 24, height: 24, display: 'flex', alignItems: 'center', justifyContent: 'center',
                cursor: 'pointer', flexShrink: 0,
              }}
            >
              ?
            </button>
            {!isMobile && (
              <span style={{ fontFamily: 'var(--mono)', fontSize: 11.5, color: 'var(--muted)' }}>
                {session.user.email}
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                // Drop any in-memory upload picked by this user before the next one
                // signs in (these module singletons survive an SPA sign-out).
                clearPendingUploads();
                void signOutAfterFlush().then(() => router.push('/'));
              }}
              style={{
                fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--muted)',
                background: 'none', border: '1px solid var(--line)', borderRadius: 4,
                padding: '3px 10px', cursor: 'pointer',
              }}
            >
              log ud
            </button>
          </div>
        )}
      </header>

      {isPending && (
        <div style={{
          position: 'fixed', top: 56, left: 0, right: 0,
          height: 2, zIndex: 50, overflow: 'hidden',
          background: 'var(--line)',
        }}>
          <div style={{
            height: '100%',
            background: 'var(--accent)',
            animation: 'navBarSlide 1.2s ease-in-out infinite',
          }} />
          <style>{`
            @keyframes navBarSlide {
              0%   { margin-left: -60%; width: 60%; }
              100% { margin-left: 100%; width: 60%; }
            }
          `}</style>
        </div>
      )}
    </>
  );
}
