// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { PAUSED_RECORDING_TTL_MS } from '@/lib/storage/recording';
import { renderWithOnboarding } from '@/test/onboarding';

// "Rediger arkiv" is wrapped in an OnboardingHint, whose useOnboarding() throws
// outside a provider — the real page mounts under the app-level one. Marking the
// tour finished keeps the popover closed so queries hit the button itself.
const render = (ui: React.ReactElement) =>
  renderWithOnboarding(ui, { tourSkipped: true, tourCompleted: true, seen: [] });

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));
vi.mock('@/components/skabeloner/SkabelonerList', () => ({ SkabelonerList: () => null }));

const mockGetAllMeetings = vi.fn();
const mockGetMeeting = vi.fn();
const mockCreateMeeting = vi.fn();
const mockListNotes = vi.fn();
const mockListRecordingIds = vi.fn();
const mockPausedAt = new Map<string, number>();
vi.mock('@/lib/storage', () => ({
  getAllMeetings: (...args: unknown[]) => mockGetAllMeetings(...args),
  listNotes: (...args: unknown[]) => mockListNotes(...args),
  listMeetingIdsWithRecordingState: (...args: unknown[]) => mockListRecordingIds(...args),
  // Ledgers as ids, each paused just now unless a test sets mockPausedAt.
  listRecordingLedgers: async (...args: unknown[]) =>
    new Map(((await mockListRecordingIds(...args)) as string[]).map((id) => [id, mockPausedAt.get(id) ?? Date.now()])),
  getMeeting: (...args: unknown[]) => mockGetMeeting(...args),
  createMeeting: (...args: unknown[]) => mockCreateMeeting(...args),
}));

// Bulk delete goes through the shared helper; @/lib/storage has no deleteMeeting
// here, so a page that called it directly would fail.
const mockDelete = vi.fn();
vi.mock('@/lib/teams/client-delete', () => ({
  deleteMeetingAndUnregister: (...args: unknown[]) => mockDelete(...args),
}));

import ArkivPage from './page';
import { InterruptedRecordingBanner } from '@/components/recording/InterruptedRecordingBanner';

function stored(id: string, title: string) {
  return {
    id,
    title,
    participants: [],
    status: 'done',
    createdAt: '2026-09-08T09:00:00.000Z',
    updatedAt: '2026-09-08T09:00:00.000Z',
    audioDurationSeconds: 60,
    audioSizeBytes: 10,
  };
}

async function selectAllAndDelete() {
  fireEvent.click(await screen.findByText('Rediger arkiv'));
  fireEvent.click(screen.getByText('Vælg alle'));
  fireEvent.click(screen.getByText(/Slet valgte/));
  fireEvent.click(await screen.findByRole('button', { name: /^Slet 2 møder$/ }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAllMeetings.mockResolvedValue([stored('a', 'Teams-møde A'), stored('b', 'Lokalt møde B')]);
  mockDelete.mockResolvedValue(undefined);
  mockListNotes.mockResolvedValue([]);
  mockListRecordingIds.mockResolvedValue([]);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('ArkivPage — bulk delete', () => {
  it('deletes every selected meeting through the shared helper', async () => {
    render(<ArkivPage />);
    await selectAllAndDelete();

    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(2));
    expect(mockDelete).toHaveBeenCalledWith('a');
    expect(mockDelete).toHaveBeenCalledWith('b');
    await waitFor(() => expect(screen.queryByText('Teams-møde A')).toBeNull());
  });

  it('names the meetings that failed, keeps them in the list and selected', async () => {
    mockDelete.mockImplementation(async (id: string) => {
      if (id === 'a') throw new Error('offline');
    });
    render(<ArkivPage />);
    await selectAllAndDelete();

    const message = await screen.findByText(/Kunne ikke slette 1 møde/);
    expect(message).toHaveTextContent('Teams-møde A');
    expect(message).not.toHaveTextContent('Lokalt møde B');
    expect(screen.getByText('Teams-møde A')).toBeInTheDocument();
    expect(screen.queryByText('Lokalt møde B')).toBeNull();
    // Still selected, so "Slet valgte" can retry exactly the failed ones.
    expect(screen.getByText('Slet valgte (1)')).toBeInTheDocument();
  });
});

describe('ArkivPage — notes', () => {
  const aNote = { ...stored('n1', 'Note · 8. september'), kind: 'note' };

  it('keeps notes out of the meeting list and its count', async () => {
    mockGetAllMeetings.mockResolvedValue([stored('a', 'Teams-møde A'), aNote]);

    render(<ArkivPage />);

    expect(await screen.findByText('Teams-møde A')).toBeInTheDocument();
    expect(screen.queryByText('Note · 8. september')).toBeNull();
    expect(screen.getByText('1 møder')).toBeInTheDocument();
  });

  it('lists notes under the Noter tab, each opening the note', async () => {
    mockGetAllMeetings.mockResolvedValue([stored('a', 'Teams-møde A'), aNote]);
    mockListNotes.mockResolvedValue([aNote]);
    const replaceState = vi.spyOn(window.history, 'replaceState');

    render(<ArkivPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Noter' }));

    expect(await screen.findByRole('link', { name: /Note · 8\. september/ })).toHaveAttribute('href', '/note/n1');
    expect(screen.queryByText('Teams-møde A')).toBeNull();
    expect(replaceState).toHaveBeenCalledWith(null, '', '/arkiv?tab=noter');
  });

  it('opens on the Noter tab from its link', async () => {
    window.history.pushState(null, '', '/arkiv?tab=noter');
    mockListNotes.mockResolvedValue([aNote]);

    render(<ArkivPage />);

    expect(await screen.findByRole('link', { name: /Note · 8\. september/ })).toBeInTheDocument();
    window.history.pushState(null, '', '/');
  });
});

describe('ArkivPage — interrupted recordings', () => {
  // A recording left mid-meeting has saved no audio, only its ledger rows.
  function leftRecording(id: string, title: string) {
    return { ...stored(id, title), status: 'recording', audioSizeBytes: 0 };
  }

  it('keeps a recording that has ledger rows, badged På pause and opening the meeting', async () => {
    mockGetAllMeetings.mockResolvedValue([leftRecording('r1', 'Budgetmøde'), leftRecording('r2', 'Opgivet møde')]);
    mockListRecordingIds.mockResolvedValue(['r1']);

    render(<ArkivPage />);

    const link = await screen.findByRole('link', { name: /Budgetmøde/ });
    expect(link).toHaveAttribute('href', '/meeting/r1');
    expect(within(link).getByText('På pause')).toBeInTheDocument();
    expect(screen.queryByText('Opgivet møde')).toBeNull();
    expect(screen.getByText('1 møder')).toBeInTheDocument();
  });

  it('badges one past its time limit Udløbet, not På pause', async () => {
    mockGetAllMeetings.mockResolvedValue([leftRecording('r1', 'Budgetmøde'), leftRecording('r2', 'Gammelt møde')]);
    mockListRecordingIds.mockResolvedValue(['r1', 'r2']);
    mockPausedAt.set('r2', Date.now() - PAUSED_RECORDING_TTL_MS);
    try {
      render(<ArkivPage />);

      expect(within(await screen.findByRole('link', { name: /Gammelt møde/ })).getByText('Udløbet')).toBeInTheDocument();
      expect(within(screen.getByRole('link', { name: /Budgetmøde/ })).getByText('På pause')).toBeInTheDocument();
    } finally {
      mockPausedAt.clear();
    }
  });

  // The Arkiv and the dashboard banner each decide which meetings are interrupted.
  // These cases pin the two to one answer, so neither can drift on its own.
  it.each([
    ['recording', true, true],
    ['recording', false, false],
    ['processing', true, false],
    ['done', true, false],
  ] as const)('a %s meeting, ledger rows %s: interrupted is %s in the Arkiv and the banner', async (status, hasRows, interrupted) => {
    const meeting = { ...stored('m1', 'Budgetmøde'), status, audioSizeBytes: status === 'recording' ? 0 : 10 };
    mockGetAllMeetings.mockResolvedValue([meeting]);
    mockGetMeeting.mockResolvedValue(meeting);
    mockListRecordingIds.mockResolvedValue(hasRows ? ['m1'] : []);

    const arkiv = render(<ArkivPage />);
    await waitFor(() => expect(mockGetAllMeetings).toHaveBeenCalled());
    await act(async () => {});
    expect(!!within(arkiv.container).queryByText('På pause')).toBe(interrupted);
    arkiv.unmount();

    const banner = render(<InterruptedRecordingBanner />);
    await waitFor(() => expect(mockListRecordingIds).toHaveBeenCalledTimes(2));
    await act(async () => {});
    const link = within(banner.container).queryByText('fortsæt optagelse →');
    expect(!!link).toBe(interrupted);
    if (link) expect(link).toHaveAttribute('href', '/meeting/m1');
  });
});

describe('ArkivPage — Teams status', () => {
  function awaiting(id: string, title: string) {
    return { ...stored(id, title), status: 'awaiting_teams' };
  }

  it('shows "Intet referat" for a Teams meeting the server has given up on', async () => {
    mockGetAllMeetings.mockResolvedValue([awaiting('a', 'Teams-møde A'), awaiting('b', 'Teams-møde B')]);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        meetings: [{ id: 'a', state: 'failed' }, { id: 'b', state: 'awaiting_teams' }],
      })),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<ArkivPage />);

    expect(await screen.findByText('Intet referat')).toBeInTheDocument();
    expect(screen.getByText('Afventer Teams')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/teams/meetings');
    vi.unstubAllGlobals();
  });

  it('keeps the local status when the server cannot be asked', async () => {
    mockGetAllMeetings.mockResolvedValue([awaiting('a', 'Teams-møde A')]);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    render(<ArkivPage />);

    expect(await screen.findByText('Afventer Teams')).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('says "Åbn for at hente" for an Outlook meeting that is over but never opened', async () => {
    mockGetAllMeetings.mockResolvedValue([awaiting('ol-1', 'Styregruppe')]);
    mockGetMeeting.mockResolvedValue({ id: 'ol-1' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        meetings: [{
          id: 'ol-1', state: 'awaiting_teams', origin: 'outlook', deferred: true,
          subject: 'Styregruppe', joinUrl: 'https://teams.microsoft.com/l/meetup-join/x',
          scheduledStart: '2026-01-01T09:00:00.000Z', createdAt: '2025-12-31T09:00:00.000Z',
        }],
      })),
    ));

    render(<ArkivPage />);

    expect(await screen.findByText('Åbn for at hente')).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('imports an Outlook meeting this browser has not seen, under the server id', async () => {
    mockGetMeeting.mockResolvedValue(null);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        meetings: [
          {
            id: 'ol-2', state: 'awaiting_teams', origin: 'outlook', deferred: true,
            subject: 'Budgetmøde', joinUrl: 'https://teams.microsoft.com/l/meetup-join/y',
            scheduledStart: '2026-11-03T09:00:00.000Z', createdAt: '2026-10-26T09:00:00.000Z',
          },
          // Collected in another browser: nothing left to show here.
          { id: 'ol-3', state: 'ready', origin: 'outlook', joinUrl: 'https://teams.microsoft.com/l/meetup-join/z' },
          // A dashboard meeting lives in its own browser already.
          { id: 'd-1', state: 'awaiting_teams' },
        ],
      })),
    ));

    render(<ArkivPage />);

    await waitFor(() => expect(mockCreateMeeting).toHaveBeenCalledTimes(1));
    expect(mockCreateMeeting).toHaveBeenCalledWith(expect.objectContaining({
      id: 'ol-2',
      title: 'Budgetmøde',
      source: 'teams',
      graphManaged: true,
      meetingUrl: 'https://teams.microsoft.com/l/meetup-join/y',
      status: 'awaiting_teams',
    }));
    // Listed after the import, so the new meeting is on the page.
    await waitFor(() => expect(mockGetAllMeetings).toHaveBeenCalled());
    vi.unstubAllGlobals();
  });
});
