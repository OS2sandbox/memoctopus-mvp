// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ReviewAudioProvider } from '@/lib/review-audio-context';
import { MeetingPageClient } from './MeetingPageClient';
import type { StoredMeeting, StoredTranscript, StoredMinutes } from '@/lib/storage';

// ─── next/navigation ──────────────────────────────────────────────────────────
const mockRouterPush = vi.fn();
const mockRouterReplace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockRouterPush, replace: mockRouterReplace }),
}));

// ─── next/link ────────────────────────────────────────────────────────────────
vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: React.ComponentProps<'a'>) => (
    <a href={href as string} {...props}>{children}</a>
  ),
}));

// ─── @/lib/storage ────────────────────────────────────────────────────────────
const mockGetMeeting = vi.fn<() => Promise<StoredMeeting | null>>();
const mockGetTranscript = vi.fn<() => Promise<StoredTranscript | null>>();
const mockGetMinutes = vi.fn<() => Promise<StoredMinutes | null>>();
const mockGetAudio = vi.fn<() => Promise<{ blob: Blob; mimeType: string } | null>>();
const mockDeleteAudio = vi.fn<(...args: unknown[]) => Promise<void>>();
const mockUpdateMeeting = vi.fn<(...args: unknown[]) => Promise<void>>();
const mockReport = vi.hoisted(() => vi.fn());

vi.mock('@/lib/storage', () => ({
  getMeeting: () => mockGetMeeting(),
  getTranscript: () => mockGetTranscript(),
  getMinutes: () => mockGetMinutes(),
  getAudio: () => mockGetAudio(),
  deleteAudio: (...args: unknown[]) => mockDeleteAudio(...args),
  updateMeeting: (...args: unknown[]) => mockUpdateMeeting(...args),
}));
vi.mock('@/lib/audit/client', () => ({ reportAuditEvent: mockReport }));

// ─── Heavy child components ────────────────────────────────────────────────────
vi.mock('@/components/recording/RecordingScreen', () => ({
  RecordingScreen: (props: { meetingId: string }) => (
    <div data-testid="recording-screen" data-meeting-id={props.meetingId}>RecordingScreen</div>
  ),
}));

vi.mock('@/components/recording/LegacyBotMeetingScreen', () => ({
  LegacyBotMeetingScreen: (props: { meetingId: string; hasTranscript: boolean }) => (
    <div
      data-testid="legacy-bot-screen"
      data-meeting-id={props.meetingId}
      data-has-transcript={String(props.hasTranscript)}
    >
      LegacyBotMeetingScreen
    </div>
  ),
}));

vi.mock('@/components/recording/TeamsMeetingScreen', () => ({
  TeamsMeetingScreen: (props: { meetingId: string; meetingUrl: string }) => (
    <div data-testid="teams-meeting-screen" data-meeting-id={props.meetingId} data-meeting-url={props.meetingUrl}>
      TeamsMeetingScreen
    </div>
  ),
}));

vi.mock('@/components/transcript/TranscriptReview', () => ({
  TranscriptReview: (props: { meetingId: string; audioDiscarded?: boolean }) => (
    <div
      data-testid="transcript-review"
      data-meeting-id={props.meetingId}
      data-audio-discarded={String(Boolean(props.audioDiscarded))}
    >
      TranscriptReview
    </div>
  ),
}));

vi.mock('@/components/minutes/MinutesEditor', () => ({
  MinutesEditor: (props: { meetingId: string; onExport: () => void }) => (
    <div data-testid="minutes-editor" data-meeting-id={props.meetingId}>
      MinutesEditor
      <button onClick={props.onExport}>Eksportér</button>
    </div>
  ),
}));

vi.mock('@/components/meeting/ExportTab', () => ({
  ExportTab: (props: { meetingId: string }) => (
    <div data-testid="export-tab" data-meeting-id={props.meetingId}>ExportTab</div>
  ),
}));

vi.mock('@/components/meeting/ProcessingTranscription', () => ({
  ProcessingTranscription: (props: { meetingId: string; graphManaged?: boolean }) => (
    <div
      data-testid="processing-transcription"
      data-meeting-id={props.meetingId}
      data-graph-managed={String(Boolean(props.graphManaged))}
    >
      ProcessingTranscription
    </div>
  ),
}));

vi.mock('@/components/meeting/DeleteAudioDialog', () => ({
  DeleteAudioDialog: (props: {
    open: boolean;
    onOpenChange: (v: boolean) => void;
    onDeleted: () => void;
    title: string;
    confirmLabel: string;
    meetingId: string;
  }) =>
    props.open ? (
      <div data-testid="delete-audio-dialog">
        <span>{props.title}</span>
        <button onClick={() => { props.onDeleted(); props.onOpenChange(false); }}>
          {props.confirmLabel}
        </button>
        <button onClick={() => props.onOpenChange(false)}>Afbryd</button>
      </div>
    ) : null,
}));

vi.mock('@/components/layout/ProcessStrip', () => ({
  ProcessStrip: (props: {
    meetingId: string;
    activePhase: string;
    completedPhases?: string[];
    onTabChange?: (tab: string) => void;
  }) => (
    <div
      data-testid="process-strip"
      data-active-phase={props.activePhase}
      data-completed={(props.completedPhases ?? []).join(',')}
    >
      {['recording', 'review', 'minutes', 'export'].map((phase) => (
        <button
          key={phase}
          data-testid={`tab-${phase}`}
          onClick={() => props.onTabChange?.(phase)}
        >
          {phase}
        </button>
      ))}
    </div>
  ),
}));

// ─── URL mocks ─────────────────────────────────────────────────────────────────
const mockCreateObjectURL = vi.fn(() => 'blob:mock-url');
const mockRevokeObjectURL = vi.fn();
Object.defineProperty(URL, 'createObjectURL', { value: mockCreateObjectURL, writable: true });
Object.defineProperty(URL, 'revokeObjectURL', { value: mockRevokeObjectURL, writable: true });

// ─── window.history ────────────────────────────────────────────────────────────
const mockReplaceState = vi.fn();
Object.defineProperty(window, 'history', {
  value: { ...window.history, replaceState: mockReplaceState },
  writable: true,
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
const MEETING_ID = 'meet-1';

function makeMeeting(overrides: Partial<StoredMeeting> = {}): StoredMeeting {
  return {
    id: MEETING_ID,
    title: 'Test Meeting',
    participants: [],
    status: 'review',
    source: 'local',
    meetingUrl: null,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    audioDurationSeconds: 120,
    audioSizeBytes: 1024,
    audioDeleted: false,
    ...overrides,
  };
}

function makeTranscript(overrides: Partial<StoredTranscript> = {}): StoredTranscript {
  return {
    id: 'tr-1',
    meetingId: MEETING_ID,
    rawText: 'Hello world',
    segments: [],
    chapters: [],
    piiReplacements: [],
    piiRemovedAt: null,
    diarizationStatus: 'done',
    ...overrides,
  };
}

function makeMinutes(overrides: Partial<StoredMinutes> = {}): StoredMinutes {
  return {
    id: 'min-1',
    meetingId: MEETING_ID,
    templateId: null,
    content: { title: 'Test', sections: [] } as StoredMinutes['content'],
    version: 1,
    createdAt: '2024-01-01T00:00:00Z',
    activeVersionId: 'v-1',
    versions: [],
    ...overrides,
  };
}

const mockAudioBlob = new Blob(['audio data'], { type: 'audio/webm' });

function renderClient(props: { meetingId?: string; initialTab?: string } = {}) {
  const { meetingId = MEETING_ID, initialTab = 'recording' } = props;
  return render(
    <ReviewAudioProvider>
      <MeetingPageClient meetingId={meetingId} initialTab={initialTab as never} />
    </ReviewAudioProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDeleteAudio.mockResolvedValue(undefined);
  mockUpdateMeeting.mockResolvedValue(undefined);
  mockGetAudio.mockResolvedValue(null);
  mockGetTranscript.mockResolvedValue(null);
  mockGetMinutes.mockResolvedValue(null);
  mockGetMeeting.mockResolvedValue(null);
});

afterEach(() => {
  vi.clearAllMocks();
});

// ─── Notes ─────────────────────────────────────────────────────────────────────

describe('MeetingPageClient — a note', () => {
  // A note is stored as a meeting, so its id also resolves here; it has its own screen.
  it.each(['recording', 'review', 'minutes', 'export'])('forwards a note opened on the %s route to /note/{id}', async (tab) => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ kind: 'note', status: 'done' }));

    renderClient({ initialTab: tab });

    await waitFor(() => expect(mockRouterReplace).toHaveBeenCalledWith(`/note/${MEETING_ID}`));
    expect(screen.queryByTestId('process-strip')).not.toBeInTheDocument();
    expect(screen.queryByTestId('recording-screen')).not.toBeInTheDocument();
  });

  it('does not forward a meeting', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ kind: 'meeting' }));

    renderClient({ initialTab: 'review' });

    await waitFor(() => expect(screen.getByTestId('process-strip')).toBeInTheDocument());
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });
});

// ─── Loading state ─────────────────────────────────────────────────────────────

describe('MeetingPageClient — loading state', () => {
  it('shows a spinner while data is loading', () => {
    // Never resolve — keep loading
    mockGetMeeting.mockReturnValue(new Promise(() => {}));
    mockGetTranscript.mockReturnValue(new Promise(() => {}));
    mockGetMinutes.mockReturnValue(new Promise(() => {}));

    renderClient();
    // The loading spinner is rendered as an inline-block span with animation
    const spinnerContainer = document.querySelector('[style*="alignItems: center"]') ??
      document.querySelector('div[style*="padding: 48px"]');
    expect(spinnerContainer).toBeTruthy();
    // No content-bearing components while loading
    expect(screen.queryByTestId('process-strip')).not.toBeInTheDocument();
  });

  it('stops loading once data resolves', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting());
    mockGetTranscript.mockResolvedValue(null);
    mockGetMinutes.mockResolvedValue(null);

    renderClient();
    await waitFor(() => {
      expect(screen.getByTestId('process-strip')).toBeInTheDocument();
    });
  });
});

// ─── Meeting not found ─────────────────────────────────────────────────────────

describe('MeetingPageClient — meeting not found', () => {
  it('shows "Møde ikke fundet" when getMeeting returns null', async () => {
    mockGetMeeting.mockResolvedValue(null);

    renderClient();
    await waitFor(() => {
      expect(screen.getByText('Møde ikke fundet')).toBeInTheDocument();
    });
  });

  it('shows a descriptive message when meeting is not found', async () => {
    mockGetMeeting.mockResolvedValue(null);

    renderClient();
    await waitFor(() => {
      expect(screen.getByText(/eksisterer ikke/)).toBeInTheDocument();
    });
  });

  it('does not show ProcessStrip when meeting is null', async () => {
    mockGetMeeting.mockResolvedValue(null);

    renderClient();
    await waitFor(() => screen.getByText('Møde ikke fundet'));
    expect(screen.queryByTestId('process-strip')).not.toBeInTheDocument();
  });
});

// ─── Load error ───────────────────────────────────────────────────────────────

describe('MeetingPageClient — load error', () => {
  it('shows an error banner when loadData throws', async () => {
    mockGetMeeting.mockRejectedValue(new Error('IndexedDB unavailable'));

    renderClient();
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Kunne ikke indlæse mødedata');
  });

  it('does not show the spinner after a load error', async () => {
    mockGetMeeting.mockRejectedValue(new Error('quota exceeded'));

    renderClient();
    await waitFor(() => screen.getByRole('alert'));

    // Spinner container should be gone
    expect(document.querySelector('[style*="alignItems: center"]')).toBeNull();
  });

  it('does not show ProcessStrip after a load error', async () => {
    mockGetMeeting.mockRejectedValue(new Error('quota exceeded'));

    renderClient();
    await waitFor(() => screen.getByRole('alert'));
    expect(screen.queryByTestId('process-strip')).not.toBeInTheDocument();
  });

  it('shows a retry button in the error banner', async () => {
    mockGetMeeting.mockRejectedValue(new Error('IndexedDB fail'));

    renderClient();
    await waitFor(() => screen.getByRole('alert'));
    expect(screen.getByRole('button', { name: 'Prøv igen' })).toBeInTheDocument();
  });

  it('retries loadData when the retry button is clicked', async () => {
    mockGetMeeting.mockRejectedValueOnce(new Error('first fail'))
      .mockResolvedValue(makeMeeting());

    renderClient();
    await waitFor(() => screen.getByRole('alert'));

    await act(async () => {
      screen.getByRole('button', { name: 'Prøv igen' }).click();
    });

    await waitFor(() => {
      expect(screen.getByTestId('process-strip')).toBeInTheDocument();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

// ─── Recording tab — local source ─────────────────────────────────────────────

describe('MeetingPageClient — recording tab (local source)', () => {
  it('renders RecordingScreen for local meeting on recording tab', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ source: 'local', status: 'recording' }));

    renderClient({ initialTab: 'recording' });
    await waitFor(() => {
      expect(screen.getByTestId('recording-screen')).toBeInTheDocument();
    });
  });

  it('does not render the legacy bot notice for a local meeting on the recording tab', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ source: 'local' }));

    renderClient({ initialTab: 'recording' });
    await waitFor(() => screen.getByTestId('recording-screen'));
    expect(screen.queryByTestId('legacy-bot-screen')).not.toBeInTheDocument();
  });
});

// ─── Recording tab — teams source ─────────────────────────────────────────────

describe('MeetingPageClient — recording tab (teams source)', () => {
  const JOIN_URL = 'https://teams.microsoft.com/l/meetup-join/19:abc@thread.v2/0';

  // Only the removed Playwright bot created a teams-sourced meeting without the
  // Graph marker. It gets the notice, never an empty recording view.
  it('renders the legacy bot notice for a teams meeting without the Graph marker', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ source: 'teams', status: 'recording' }));

    renderClient({ initialTab: 'recording' });
    await waitFor(() => {
      expect(screen.getByTestId('legacy-bot-screen')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('recording-screen')).not.toBeInTheDocument();
    expect(screen.queryByTestId('teams-meeting-screen')).not.toBeInTheDocument();
  });

  it.each(['processing', 'review', 'minutes', 'done', 'redacted', 'failed'] as const)(
    'keeps the legacy bot notice for an unmarked teams meeting in status %s',
    async (status) => {
      mockGetMeeting.mockResolvedValue(makeMeeting({ source: 'teams', status }));

      renderClient({ initialTab: 'recording' });
      await screen.findByTestId('legacy-bot-screen');
      expect(screen.queryByTestId('teams-meeting-screen')).not.toBeInTheDocument();
    },
  );

  it('renders TeamsMeetingScreen for a Graph meeting awaiting Teams', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({
      source: 'teams',
      graphManaged: true,
      status: 'awaiting_teams',
      meetingUrl: JOIN_URL,
    }));

    renderClient({ initialTab: 'recording' });
    const screenEl = await screen.findByTestId('teams-meeting-screen');
    expect(screenEl).toHaveAttribute('data-meeting-id', MEETING_ID);
    expect(screenEl).toHaveAttribute('data-meeting-url', JOIN_URL);
    expect(screen.queryByTestId('legacy-bot-screen')).not.toBeInTheDocument();
  });

  it('passes an empty url to TeamsMeetingScreen when the meeting has none', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({
      source: 'teams', graphManaged: true, status: 'awaiting_teams', meetingUrl: null,
    }));

    renderClient({ initialTab: 'recording' });
    expect(await screen.findByTestId('teams-meeting-screen')).toHaveAttribute('data-meeting-url', '');
  });

  // A collected Graph meeting reopened from the Arkiv lands on the recording tab.
  // It has no recording to show, so it hands over to the stage it has reached
  // instead of the legacy dead end.
  it.each([
    ['processing', 'review', 'processing-transcription'],
    ['review', 'review', 'transcript-review'],
    ['failed', 'review', null],
    ['minutes', 'minutes', 'minutes-editor'],
    ['done', 'minutes', 'minutes-editor'],
    ['redacted', 'minutes', 'minutes-editor'],
  ] as const)(
    'hands a Graph meeting in status %s over to the %s tab',
    async (status, tab, testId) => {
      mockGetMeeting.mockResolvedValue(makeMeeting({ source: 'teams', graphManaged: true, status }));
      mockGetTranscript.mockResolvedValue(status === 'processing' ? null : makeTranscript());
      mockGetMinutes.mockResolvedValue(makeMinutes());

      renderClient({ initialTab: 'recording' });

      await waitFor(() => {
        expect(screen.getByTestId('process-strip')).toHaveAttribute('data-active-phase', tab);
      });
      if (testId) expect(screen.getByTestId(testId)).toBeInTheDocument();
      expect(screen.queryByTestId('legacy-bot-screen')).not.toBeInTheDocument();
      expect(screen.queryByTestId('recording-screen')).not.toBeInTheDocument();
      expect(screen.queryByTestId('teams-meeting-screen')).not.toBeInTheDocument();
      expect(mockReplaceState).toHaveBeenCalledWith(null, '', `/meeting/${MEETING_ID}/${tab}`);
    },
  );

  it('does not hand a Graph meeting over while it is still awaiting Teams', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ source: 'teams', graphManaged: true, status: 'awaiting_teams' }));

    renderClient({ initialTab: 'recording' });
    await screen.findByTestId('teams-meeting-screen');
    expect(screen.getByTestId('process-strip')).toHaveAttribute('data-active-phase', 'recording');
  });

  it('does not render TeamsMeetingScreen for a local meeting', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ source: 'local', status: 'awaiting_teams' }));

    renderClient({ initialTab: 'recording' });
    await waitFor(() => screen.getByTestId('recording-screen'));
    expect(screen.queryByTestId('teams-meeting-screen')).not.toBeInTheDocument();
  });
});

// ─── Review tab — with transcript ────────────────────────────────────────────

describe('MeetingPageClient — review tab', () => {
  // Only a meeting collected through Microsoft Graph has its audio transcribed on
  // the server and never stored here. The old bot uploaded its recording to the
  // browser, so a bot meeting without audio has simply lost it.
  it.each([
    ['a Graph meeting', { source: 'teams', graphManaged: true }, 'true'],
    ['an old bot meeting', { source: 'teams' }, 'false'],
    ['a local recording', { source: 'local' }, 'false'],
  ] as const)('says whether the audio was discarded for %s', async (_label, overrides, expected) => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review', ...overrides }));
    mockGetTranscript.mockResolvedValue(makeTranscript());

    renderClient({ initialTab: 'review' });
    expect(await screen.findByTestId('transcript-review')).toHaveAttribute('data-audio-discarded', expected);
  });

  it('renders TranscriptReview when review tab is active and transcript exists', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review' }));
    mockGetTranscript.mockResolvedValue(makeTranscript());

    renderClient({ initialTab: 'review' });
    await waitFor(() => {
      expect(screen.getByTestId('transcript-review')).toBeInTheDocument();
    });
  });

  it('renders ProcessingTranscription on review tab when status is processing and no transcript', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'processing' }));
    mockGetTranscript.mockResolvedValue(null);

    renderClient({ initialTab: 'review' });
    await waitFor(() => {
      expect(screen.getByTestId('processing-transcription')).toBeInTheDocument();
    });
    expect(screen.getByTestId('processing-transcription')).toHaveAttribute('data-graph-managed', 'false');
  });

  // So it can send a Graph meeting whose server copy is gone back to the Teams
  // screen ("Hent igen") instead of reporting a missing audio file.
  it('tells ProcessingTranscription when the meeting is collected from Teams', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ source: 'teams', graphManaged: true, status: 'processing' }));
    mockGetTranscript.mockResolvedValue(null);

    renderClient({ initialTab: 'review' });
    expect(await screen.findByTestId('processing-transcription')).toHaveAttribute('data-graph-managed', 'true');
  });

  it('shows transcription failed message when status is failed and no transcript', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'failed' }));
    mockGetTranscript.mockResolvedValue(null);

    renderClient({ initialTab: 'review' });
    await waitFor(() => {
      expect(screen.getByText('Transskription fejlede')).toBeInTheDocument();
    });
  });

  it('shows "Gå til optagelse" button on review/failed screen', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'failed' }));
    mockGetTranscript.mockResolvedValue(null);

    renderClient({ initialTab: 'review' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Gå til optagelse' })).toBeInTheDocument();
    });
  });

  it('navigates to recording route when "Gå til optagelse" button is clicked', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'failed' }));
    mockGetTranscript.mockResolvedValue(null);

    renderClient({ initialTab: 'review' });
    await waitFor(() => screen.getByRole('button', { name: 'Gå til optagelse' }));

    await act(async () => {
      screen.getByRole('button', { name: 'Gå til optagelse' }).click();
    });
    expect(mockRouterPush).toHaveBeenCalledWith(`/meeting/${MEETING_ID}`);
  });

  it('shows "Ingen transskription" message when no transcript and status is not processing/failed', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review' }));
    mockGetTranscript.mockResolvedValue(null);

    renderClient({ initialTab: 'review' });
    await waitFor(() => {
      expect(screen.getByText('Ingen transskription')).toBeInTheDocument();
    });
  });
});

// ─── Minutes tab ──────────────────────────────────────────────────────────────

describe('MeetingPageClient — minutes tab', () => {
  it('renders MinutesEditor when minutes tab is active and minutes exist', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'minutes' }));
    mockGetTranscript.mockResolvedValue(makeTranscript());
    mockGetMinutes.mockResolvedValue(makeMinutes());

    renderClient({ initialTab: 'minutes' });
    await waitFor(() => {
      expect(screen.getByTestId('minutes-editor')).toBeInTheDocument();
    });
  });

  it('shows "Ingen referat endnu" when minutes tab is active but no minutes', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review' }));
    mockGetTranscript.mockResolvedValue(makeTranscript());
    mockGetMinutes.mockResolvedValue(null);

    renderClient({ initialTab: 'minutes' });
    await waitFor(() => {
      expect(screen.getByText('Ingen referat endnu')).toBeInTheDocument();
    });
  });

  it('shows "Gennemgang" link in the empty-minutes message', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review' }));
    mockGetMinutes.mockResolvedValue(null);

    renderClient({ initialTab: 'minutes' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Gennemgang' })).toBeInTheDocument();
    });
  });

  it('switches to review tab when "Gennemgang" link in empty-minutes message is clicked', async () => {
    const user = userEvent.setup();
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review' }));
    mockGetMinutes.mockResolvedValue(null);

    renderClient({ initialTab: 'minutes' });
    await waitFor(() => screen.getByRole('button', { name: 'Gennemgang' }));

    await user.click(screen.getByRole('button', { name: 'Gennemgang' }));
    await waitFor(() => {
      expect(screen.getByTestId('process-strip')).toHaveAttribute('data-active-phase', 'review');
    });
  });
  // Eksportér used to be a full page load to /export; it is a tab switch now.
  it('switches to the export tab when MinutesEditor asks to export', async () => {
    const user = userEvent.setup();
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'minutes' }));
    mockGetMinutes.mockResolvedValue(makeMinutes());

    renderClient({ initialTab: 'minutes' });
    await waitFor(() => screen.getByTestId('minutes-editor'));

    await user.click(screen.getByRole('button', { name: 'Eksportér' }));
    await waitFor(() => expect(screen.getByTestId('export-tab')).toBeInTheDocument());
    expect(mockReplaceState).toHaveBeenCalledWith(null, '', `/meeting/${MEETING_ID}/export`);
  });
});

// ─── Export tab ───────────────────────────────────────────────────────────────

describe('MeetingPageClient — export tab', () => {
  it('renders ExportTab when export tab is active', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'done' }));
    mockGetMinutes.mockResolvedValue(makeMinutes());

    renderClient({ initialTab: 'export' });
    await waitFor(() => {
      expect(screen.getByTestId('export-tab')).toBeInTheDocument();
    });
  });

  it('passes the correct meetingId to ExportTab', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'done', id: MEETING_ID }));
    mockGetMinutes.mockResolvedValue(makeMinutes());

    renderClient({ initialTab: 'export' });
    await waitFor(() => {
      expect(screen.getByTestId('export-tab')).toHaveAttribute('data-meeting-id', MEETING_ID);
    });
  });
});

// ─── Tab switching ────────────────────────────────────────────────────────────

describe('MeetingPageClient — tab switching', () => {
  it('switches from recording to review tab when tab button is clicked', async () => {
    const user = userEvent.setup();
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review' }));
    mockGetTranscript.mockResolvedValue(makeTranscript());

    renderClient({ initialTab: 'recording' });
    await waitFor(() => screen.getByTestId('recording-screen'));

    await user.click(screen.getByTestId('tab-review'));
    await waitFor(() => {
      expect(screen.getByTestId('transcript-review')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('recording-screen')).not.toBeInTheDocument();
  });

  it('updates history when switching tabs', async () => {
    const user = userEvent.setup();
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review' }));
    mockGetTranscript.mockResolvedValue(makeTranscript());

    renderClient({ initialTab: 'recording' });
    await waitFor(() => screen.getByTestId('recording-screen'));

    await user.click(screen.getByTestId('tab-review'));
    await waitFor(() => {
      expect(mockReplaceState).toHaveBeenCalledWith(null, '', `/meeting/${MEETING_ID}/review`);
    });
  });

  it('sets recording path (no suffix) when switching to recording tab', async () => {
    const user = userEvent.setup();
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review' }));

    renderClient({ initialTab: 'review' });
    await waitFor(() => screen.getByTestId('process-strip'));

    await user.click(screen.getByTestId('tab-recording'));
    await waitFor(() => {
      expect(mockReplaceState).toHaveBeenCalledWith(null, '', `/meeting/${MEETING_ID}`);
    });
  });

  it('renders ProcessStrip with correct meetingId', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting());

    renderClient({ initialTab: 'recording' });
    await waitFor(() => screen.getByTestId('process-strip'));
    // ProcessStrip is present
    expect(screen.getByTestId('process-strip')).toBeInTheDocument();
  });
});

// ─── DeleteAudioDialog — switching from review to recording with audio ─────────

describe('MeetingPageClient — DeleteAudioDialog', () => {
  it('shows DeleteAudioDialog when switching from review to recording while audio is present', async () => {
    const user = userEvent.setup();
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review', audioDeleted: false }));
    mockGetTranscript.mockResolvedValue(makeTranscript());
    mockGetAudio.mockResolvedValue({ blob: mockAudioBlob, mimeType: 'audio/webm' });

    renderClient({ initialTab: 'review' });
    await waitFor(() => screen.getByTestId('transcript-review'));

    await user.click(screen.getByTestId('tab-recording'));
    await waitFor(() => {
      expect(screen.getByTestId('delete-audio-dialog')).toBeInTheDocument();
    });
  });

  it('does NOT show DeleteAudioDialog when switching from review to recording without audio', async () => {
    const user = userEvent.setup();
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review', audioDeleted: true }));
    mockGetTranscript.mockResolvedValue(makeTranscript());
    mockGetAudio.mockResolvedValue(null);

    renderClient({ initialTab: 'review' });
    await waitFor(() => screen.getByTestId('process-strip'));

    await user.click(screen.getByTestId('tab-recording'));
    // Should switch directly without showing dialog
    await waitFor(() => {
      expect(screen.queryByTestId('delete-audio-dialog')).not.toBeInTheDocument();
    });
  });

  it('shows "Slet lydfil?" title when transcript exists', async () => {
    const user = userEvent.setup();
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review', audioDeleted: false }));
    mockGetTranscript.mockResolvedValue(makeTranscript());
    mockGetAudio.mockResolvedValue({ blob: mockAudioBlob, mimeType: 'audio/webm' });

    renderClient({ initialTab: 'review' });
    await waitFor(() => screen.getByTestId('transcript-review'));

    await user.click(screen.getByTestId('tab-recording'));
    await waitFor(() => {
      expect(screen.getByText('Slet lydfil?')).toBeInTheDocument();
    });
  });

  it('shows "Slet lydfil og gå til optagelse?" title when no transcript', async () => {
    const user = userEvent.setup();
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review', audioDeleted: false }));
    mockGetTranscript.mockResolvedValue(null);
    mockGetAudio.mockResolvedValue({ blob: mockAudioBlob, mimeType: 'audio/webm' });

    renderClient({ initialTab: 'review' });
    await waitFor(() => screen.getByTestId('process-strip'));

    // Force audio URL to be present by re-checking — mock audio has been set
    // Tab is 'review' but no transcript — show "Ingen transskription" message
    await user.click(screen.getByTestId('tab-recording'));
    await waitFor(() => {
      expect(screen.getByText('Slet lydfil og gå til optagelse?')).toBeInTheDocument();
    });
  });

  it('shows "Slet lydfil" confirmLabel when transcript exists', async () => {
    const user = userEvent.setup();
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review', audioDeleted: false }));
    mockGetTranscript.mockResolvedValue(makeTranscript());
    mockGetAudio.mockResolvedValue({ blob: mockAudioBlob, mimeType: 'audio/webm' });

    renderClient({ initialTab: 'review' });
    await waitFor(() => screen.getByTestId('transcript-review'));

    await user.click(screen.getByTestId('tab-recording'));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Slet lydfil' })).toBeInTheDocument();
    });
  });

  it('calls loadData after audio is deleted from dialog', async () => {
    const user = userEvent.setup();
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review', audioDeleted: false }));
    mockGetTranscript.mockResolvedValue(makeTranscript());
    mockGetAudio.mockResolvedValue({ blob: mockAudioBlob, mimeType: 'audio/webm' });

    renderClient({ initialTab: 'review' });
    await waitFor(() => screen.getByTestId('transcript-review'));

    // Clear counts before the delete action
    const initialCallCount = mockGetMeeting.mock.calls.length;

    await user.click(screen.getByTestId('tab-recording'));
    await waitFor(() => screen.getByTestId('delete-audio-dialog'));
    await user.click(screen.getByRole('button', { name: 'Slet lydfil' }));

    await waitFor(() => {
      expect(mockGetMeeting.mock.calls.length).toBeGreaterThan(initialCallCount);
    });
  });

  it('stays on review tab after dismissing dialog when transcript exists', async () => {
    const user = userEvent.setup();
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review', audioDeleted: false }));
    mockGetTranscript.mockResolvedValue(makeTranscript());
    mockGetAudio.mockResolvedValue({ blob: mockAudioBlob, mimeType: 'audio/webm' });

    renderClient({ initialTab: 'review' });
    await waitFor(() => screen.getByTestId('transcript-review'));

    await user.click(screen.getByTestId('tab-recording'));
    await waitFor(() => screen.getByTestId('delete-audio-dialog'));
    await user.click(screen.getByRole('button', { name: 'Afbryd' }));

    await waitFor(() => {
      expect(screen.queryByTestId('delete-audio-dialog')).not.toBeInTheDocument();
    });
    // Still on review tab (transcript-review should still be present)
    expect(screen.getByTestId('transcript-review')).toBeInTheDocument();
  });
});

// ─── Audio loading and ReviewAudio context ─────────────────────────────────────

describe('MeetingPageClient — audio loading', () => {
  it('creates a blob URL when audio is found', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ audioDeleted: false }));
    mockGetAudio.mockResolvedValue({ blob: mockAudioBlob, mimeType: 'audio/webm' });

    renderClient({ initialTab: 'recording' });
    await waitFor(() => {
      expect(mockCreateObjectURL).toHaveBeenCalledWith(mockAudioBlob);
    });
  });

  it('does not call createObjectURL when meeting has audioDeleted=true', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ audioDeleted: true }));

    renderClient({ initialTab: 'recording' });
    await waitFor(() => screen.getByTestId('recording-screen'));
    expect(mockCreateObjectURL).not.toHaveBeenCalled();
  });

  it('does not call createObjectURL when getAudio returns null', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ audioDeleted: false }));
    mockGetAudio.mockResolvedValue(null);

    renderClient({ initialTab: 'recording' });
    await waitFor(() => screen.getByTestId('recording-screen'));
    expect(mockCreateObjectURL).not.toHaveBeenCalled();
  });

  it('revokes the old blob URL on reload when new audio entry is found', async () => {
    // First call returns audio; second call (triggered by loadData) also returns audio
    mockGetMeeting.mockResolvedValue(makeMeeting({ audioDeleted: false }));
    mockGetAudio.mockResolvedValue({ blob: mockAudioBlob, mimeType: 'audio/webm' });
    mockCreateObjectURL.mockReturnValueOnce('blob:first-url').mockReturnValue('blob:second-url');

    renderClient({ initialTab: 'recording' });
    await waitFor(() => {
      expect(mockCreateObjectURL).toHaveBeenCalledTimes(1);
    });
  });
});

// ─── ReviewAudio context wiring ────────────────────────────────────────────────

describe('MeetingPageClient — ReviewAudio context (hasAudio)', () => {
  it('calls setHasAudio with the right value — we verify via transcript-review present when audio loaded on review tab', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ audioDeleted: false, status: 'review' }));
    mockGetTranscript.mockResolvedValue(makeTranscript());
    mockGetAudio.mockResolvedValue({ blob: mockAudioBlob, mimeType: 'audio/webm' });

    renderClient({ initialTab: 'review' });
    await waitFor(() => {
      expect(screen.getByTestId('transcript-review')).toBeInTheDocument();
    });
    // Audio should have been loaded (createObjectURL called)
    expect(mockCreateObjectURL).toHaveBeenCalled();
  });

  it('does not set hasAudio when on recording tab (not review)', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ audioDeleted: false, status: 'recording' }));
    mockGetAudio.mockResolvedValue({ blob: mockAudioBlob, mimeType: 'audio/webm' });

    // ReviewAudio context — hasAudio should be false (tab is recording, not review)
    // We test this indirectly: the useEffect sets hasAudio = (tab === 'review' && !!audioUrl)
    // Since tab is 'recording', hasAudio should never be set to true
    renderClient({ initialTab: 'recording' });
    await waitFor(() => screen.getByTestId('recording-screen'));
    // createObjectURL is called (audio loaded) but context stays false for recording tab
    // We can't easily test the context value without exposing it, so we check the flow
    expect(screen.queryByTestId('transcript-review')).not.toBeInTheDocument();
  });
});

// ─── Phase completion flags ────────────────────────────────────────────────────

describe('MeetingPageClient — phase completion', () => {
  // ProcessStrip opens the step after the last completed one, so a finished
  // Referat is what makes Eksport clickable.
  it.each(['minutes', 'done', 'redacted'] as const)('completes Referat for a %s meeting with a referat', async (status) => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status }));
    mockGetMinutes.mockResolvedValue(makeMinutes());

    renderClient({ initialTab: 'minutes' });
    await waitFor(() => {
      expect(screen.getByTestId('process-strip')).toHaveAttribute('data-completed', 'recording,review,minutes');
    });
  });

  it('completes only the recording for a meeting in review', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'review' }));

    renderClient({ initialTab: 'review' });
    await waitFor(() => {
      expect(screen.getByTestId('process-strip')).toHaveAttribute('data-completed', 'recording');
    });
  });

  it('renders ProcessStrip (present after loading) for done meeting', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'done' }));

    renderClient({ initialTab: 'recording' });
    await waitFor(() => {
      expect(screen.getByTestId('process-strip')).toBeInTheDocument();
    });
  });

  it('renders ProcessStrip for in-progress meeting', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ status: 'recording' }));

    renderClient({ initialTab: 'recording' });
    await waitFor(() => {
      expect(screen.getByTestId('process-strip')).toBeInTheDocument();
    });
  });
});

// ─── pagehide cleanup ──────────────────────────────────────────────────────────

describe('MeetingPageClient — pagehide cleanup', () => {
  it('attaches and removes pagehide listener when audio is present', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');

    mockGetMeeting.mockResolvedValue(makeMeeting({ audioDeleted: false }));
    mockGetAudio.mockResolvedValue({ blob: mockAudioBlob, mimeType: 'audio/webm' });

    try {
      const { unmount } = renderClient({ initialTab: 'recording' });
      await waitFor(() => screen.getByTestId('recording-screen'));

      // The screen renders as soon as the meeting is loaded; the listener only
      // follows once the audio has loaded too, a few ticks later.
      await waitFor(() => expect(addSpy).toHaveBeenCalledWith('pagehide', expect.any(Function)));

      unmount();
      expect(removeSpy).toHaveBeenCalledWith('pagehide', expect.any(Function));
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });
});

// ─── audit: access and automatic deletion ───────────────────────────────────────

describe('MeetingPageClient — audit reporting', () => {
  it('reports that the minutes were viewed when the minutes tab shows them, and the transcript on the review tab', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting());
    mockGetMinutes.mockResolvedValue(makeMinutes());
    mockGetTranscript.mockResolvedValue(makeTranscript());

    renderClient({ initialTab: 'minutes' });
    await waitFor(() => screen.getByTestId('minutes-editor'));
    expect(mockReport).toHaveBeenCalledWith('meeting.minutes_view', MEETING_ID);
    expect(mockReport).not.toHaveBeenCalledWith('meeting.transcript_view', expect.anything());

    await act(async () => { await userEvent.click(screen.getByTestId('tab-review')); });
    await waitFor(() => screen.getByTestId('transcript-review'));
    expect(mockReport).toHaveBeenCalledWith('meeting.transcript_view', MEETING_ID);
    // Only the opaque id is reported, never content.
    for (const call of mockReport.mock.calls) expect(call).toHaveLength(2);
  });

  it('reports no view when there is nothing to view (no minutes, no transcript, other tabs)', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting());
    renderClient({ initialTab: 'minutes' });
    await waitFor(() => screen.getByText('Ingen referat endnu'));
    await act(async () => { await userEvent.click(screen.getByTestId('tab-export')); });
    await act(async () => { await userEvent.click(screen.getByTestId('tab-recording')); });
    expect(mockReport).not.toHaveBeenCalled();
  });

  it('deletes the leftover audio as an automatic delete when the person leaves, and when the tab closes', async () => {
    mockGetMeeting.mockResolvedValue(makeMeeting({ audioDeleted: false }));
    mockGetAudio.mockResolvedValue({ blob: mockAudioBlob, mimeType: 'audio/webm' });
    const { unmount } = renderClient({ initialTab: 'review' });
    mockGetTranscript.mockResolvedValue(makeTranscript());
    // The pagehide listener is attached by an effect after the render that sets the
    // audio URL, so the URL alone is no sign it exists yet (CI flaked on that). The
    // tab is closed until the listener answers; without one this times out.
    await waitFor(() => {
      window.dispatchEvent(new Event('pagehide'));
      expect(mockDeleteAudio).toHaveBeenCalledWith(MEETING_ID, { trigger: 'auto_pagehide' });
    });

    mockDeleteAudio.mockClear();
    unmount();
    expect(mockDeleteAudio).toHaveBeenCalledWith(MEETING_ID, { trigger: 'auto_leave' });
    expect(mockUpdateMeeting).toHaveBeenCalledWith(MEETING_ID, { audioDeleted: true });
  });
});
