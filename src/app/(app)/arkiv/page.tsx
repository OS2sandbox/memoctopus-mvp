'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { getAllMeetings, listRecordingLedgers, StoredMeeting } from '@/lib/storage';
import { isPausedRecordingExpired } from '@/lib/recording/paused-expiry';
import { deleteMeetingAndUnregister } from '@/lib/teams/client-delete';
import { importOutlookMeetings, type ServerTeamsMeeting } from '@/lib/outlook/import-meetings';
import { ArchiveMeetingRow } from '@/components/archive-meeting-row';
import { SkabelonerList } from '@/components/skabeloner/SkabelonerList';
import { NoteList } from '@/components/note/NoteList';
import { Button } from '@/components/ui/button';
import { ErrorBanner } from '@/components/ui/error-banner';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Meeting } from '@/types';
import { OnboardingHint } from '@/components/onboarding/OnboardingHint';

type Tab = 'meetings' | 'notes' | 'skabeloner';

// The ?tab= value for each tab other than the default one.
const TAB_PARAMS = { notes: 'noter', skabeloner: 'skabeloner' } as const;

/**
 * What the row badge should say about a Teams meeting, from the server's view.
 * A Teams meeting reads "Afventer Teams" locally until it is collected, also once
 * the server has given up on it. And an Outlook-armed meeting that has begun but
 * was never opened is waiting for the user, not for Teams: `deferred`.
 */
function serverBadgeState(m: ServerTeamsMeeting): string {
  const started = m.scheduledStart ? Date.parse(m.scheduledStart) <= Date.now() : true;
  return m.deferred && started ? 'deferred' : m.state;
}

export default function ArkivPage() {
  const [meetings, setMeetings] = useState<(Meeting & { durationSeconds: number | null; interrupted: boolean; pauseExpired: boolean })[]>([]);
  const [teamsStates, setTeamsStates] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<Tab>('meetings');
  const [editMode, setEditMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Allow deep-linking to the Skabeloner tab.
  useEffect(() => {
    const param = new URLSearchParams(window.location.search).get('tab');
    const linked = (Object.keys(TAB_PARAMS) as (keyof typeof TAB_PARAMS)[]).find((t) => TAB_PARAMS[t] === param);
    if (linked) setTab(linked);
  }, []);

  useEffect(() => {
    // Meetings armed from Outlook exist only on the server until a browser has
    // seen them, so they are brought in first. The same answer carries the
    // server's state of every Teams meeting (see serverBadgeState). Best effort:
    // without it the page shows what this browser has, with its local status.
    importOutlookMeetings()
      .catch(() => null)
      .then((server) => {
        if (server) setTeamsStates(Object.fromEntries(server.map((m) => [m.id, serverBadgeState(m)])));
        return Promise.all([getAllMeetings(), listRecordingLedgers()] as const);
      })
      .then(([rows, ledgers]) => {
        // InterruptedRecordingBanner applies the same rule; page.test.tsx pins the two together.
        const isInterrupted = (r: StoredMeeting) => r.status === 'recording' && ledgers.has(r.id);
        // Past its time limit it can no longer be continued; RecordingRecovery or
        // opening it finishes it without audio.
        const pauseExpired = (r: StoredMeeting) => isInterrupted(r) && isPausedRecordingExpired(ledgers.get(r.id)!);
        const mapped = rows
          // Notes have their own tab (NoteList).
          .filter((r) => r.kind !== 'note')
          // Hide meetings that never got off the ground: an abandoned local recording, or an
          // abandoned recording that produced nothing (still 'recording', no saved
          // audio). RecordingScreen deletes these on unmount; this also covers the
          // navigation race and orphans left by a crash or closed tab. A recording with
          // ledger rows was interrupted, not abandoned: its meeting page offers to resume it.
          .filter((r) => isInterrupted(r) || !(r.status === 'recording' && r.audioSizeBytes === 0))
          .map((r: StoredMeeting) => ({
            id: r.id,
            title: r.title,
            participants: r.participants,
            status: r.status,
            createdAt: new Date(r.createdAt),
            updatedAt: new Date(r.updatedAt),
            durationSeconds: r.audioDurationSeconds,
            interrupted: isInterrupted(r),
            pauseExpired: pauseExpired(r),
          }));
        setMeetings(mapped);
      })
      .catch((err) => {
        console.error('[arkiv] Kunne ikke indlæse møder fra lokalt lager:', err);
        setLoadError('Kunne ikke indlæse dine møder. Prøv at genindlæse siden.');
      })
      .finally(() => setLoading(false));
  }, []);

  function selectTab(next: Tab) {
    setTab(next);
    if (next !== 'meetings') exitEditMode();
    const url = next === 'meetings' ? '/arkiv' : `/arkiv?tab=${TAB_PARAMS[next]}`;
    window.history.replaceState(null, '', url);
  }

  function exitEditMode() {
    setEditMode(false);
    setSelected(new Set());
    setBulkError(null);
  }

  function toggleSelect(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const allSelected = meetings.length > 0 && selected.size === meetings.length;

  function toggleSelectAll() {
    setSelected(allSelected ? new Set() : new Set(meetings.map((m) => m.id)));
  }

  async function handleBulkDelete() {
    setIsBulkDeleting(true);
    setBulkError(null);
    const ids = [...selected];
    // Each delete removes the meeting plus its transcript, referat and audio.
    // Only drop rows that actually deleted, so a failure can't make data silently
    // vanish from the list while it survives in storage. A Teams meeting is also
    // unregistered server-side first, which can fail on its own (offline).
    const results = await Promise.allSettled(ids.map((id) => deleteMeetingAndUnregister(id)));
    const deleted = new Set(ids.filter((_, i) => results[i].status === 'fulfilled'));
    setMeetings((prev) => prev.filter((m) => !deleted.has(m.id)));
    setBulkDeleteOpen(false);
    setIsBulkDeleting(false);

    const failedIds = ids.filter((id) => !deleted.has(id));
    const failed = failedIds.length;
    if (failed > 0) {
      // Keep the failed ones selected and stay in edit mode so the user can retry.
      setSelected(new Set(failedIds));
      // Name them, so the user can see which ones are still there.
      const titles = failedIds.map((id) => meetings.find((m) => m.id === id)?.title ?? id).join(', ');
      setBulkError(`Kunne ikke slette ${failed} ${failed === 1 ? 'møde' : 'møder'}: ${titles}. Prøv igen.`);
    } else {
      exitEditMode();
    }
  }

  const tabs: { key: Tab; label: string }[] = [
    { key: 'meetings', label: 'Møder' },
    { key: 'notes', label: 'Noter' },
    { key: 'skabeloner', label: 'Skabeloner' },
  ];

  return (
    <div className="mx-auto max-w-[1040px] px-6 py-12">
      <div className="flex items-start justify-between mb-6">
        <div>
          <h1
            style={{
              fontSize: 'var(--t-h1)',
              fontWeight: 300,
              color: 'var(--ink)',
              margin: 0,
              lineHeight: 1.2,
            }}
          >
            Arkiv
          </h1>
          {tab === 'meetings' && !loading && (
            <p className="mt-1 text-[var(--muted)]" style={{ fontSize: 'var(--t-small)' }}>
              {meetings.length} møder
            </p>
          )}
        </div>

        {tab === 'meetings' && !loading && meetings.length > 0 && !editMode && (
          <OnboardingHint stepId="arkiv.bulk-edit-button">
            <Button variant="outline" size="sm" onClick={() => setEditMode(true)}>
              Rediger arkiv
            </Button>
          </OnboardingHint>
        )}
      </div>

      {/* Tab bar */}
      <div className="flex gap-6 border-b border-[var(--line)] mb-8">
        {tabs.map((t) => {
          const active = tab === t.key;
          return (
            <button
              key={t.key}
              onClick={() => selectTab(t.key)}
              style={{
                position: 'relative',
                padding: '8px 0',
                background: 'none',
                border: 'none',
                cursor: 'pointer',
                fontSize: 14,
                fontWeight: active ? 500 : 400,
                color: active ? 'var(--ink)' : 'var(--muted)',
                borderBottom: '2px solid ' + (active ? 'var(--accent)' : 'transparent'),
                marginBottom: -1,
                transition: 'color 120ms',
              }}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {tab === 'meetings' ? (
        loading ? (
          <div className="py-8">
            {[...Array(3)].map((_, i) => (
              <div key={i} className="h-14 bg-[var(--fill)] rounded mb-2 animate-pulse" />
            ))}
          </div>
        ) : loadError ? (
          <ErrorBanner
            message={loadError}
            onRetry={() => window.location.reload()}
            className="mt-4"
          />
        ) : meetings.length === 0 ? (
          <div className="py-16 text-center">
            <p className="text-[var(--muted)]" style={{ fontSize: 'var(--t-body)' }}>
              Du har ikke optaget noget endnu.
            </p>
            <Link
              href="/dashboard"
              className="mt-4 inline-block text-sm text-[var(--accent)] hover:underline"
            >
              Start dit første møde →
            </Link>
          </div>
        ) : (
          <>
            {editMode && (
              <div className="flex items-center justify-between mb-3">
                <button
                  onClick={toggleSelectAll}
                  className="text-sm text-[var(--accent)] hover:underline"
                >
                  {allSelected ? 'Fravælg alle' : 'Vælg alle'}
                </button>
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="sm" onClick={exitEditMode}>
                    Færdig
                  </Button>
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={selected.size === 0}
                    onClick={() => setBulkDeleteOpen(true)}
                  >
                    Slet valgte ({selected.size})
                  </Button>
                </div>
              </div>
            )}
            {editMode && bulkError && (
              <p className="mb-3 text-sm text-[var(--kill)]">{bulkError}</p>
            )}
            <div className="border border-[var(--line)] rounded-[var(--radius)] bg-[var(--surface)] divide-y divide-[var(--line)]">
              {meetings.map((m) => (
                <ArchiveMeetingRow
                  key={m.id}
                  meeting={{ ...m, teamsState: teamsStates[m.id] }}
                  selectionMode={editMode}
                  selected={selected.has(m.id)}
                  onToggleSelect={() => toggleSelect(m.id)}
                  onDeleted={() => setMeetings((prev) => prev.filter((x) => x.id !== m.id))}
                />
              ))}
            </div>
          </>
        )
      ) : tab === 'notes' ? (
        <NoteList />
      ) : (
        <SkabelonerList />
      )}

      <Dialog open={bulkDeleteOpen} onOpenChange={(o) => !isBulkDeleting && setBulkDeleteOpen(o)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Slet {selected.size} {selected.size === 1 ? 'møde' : 'møder'}?
            </DialogTitle>
            <DialogDescription>
              Alt indhold slettes permanent — lyd, transskription og referat.
              Denne handling kan ikke fortrydes.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setBulkDeleteOpen(false)} disabled={isBulkDeleting}>
              Annullér
            </Button>
            <Button variant="destructive" size="sm" onClick={handleBulkDelete} disabled={isBulkDeleting}>
              {isBulkDeleting
                ? 'Sletter…'
                : `Slet ${selected.size} ${selected.size === 1 ? 'møde' : 'møder'}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
