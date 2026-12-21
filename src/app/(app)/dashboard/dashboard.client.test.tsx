// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { tabTo } from '@/test/keyboard';
import { getStep } from '@/lib/onboarding/steps';
import OptaqPage from './dashboard.client';
import { renderWithOnboarding } from '@/test/onboarding';

// Onboarding hints wrap several dashboard controls; mark them already-seen so
// the popovers don't render and DOM queries keep targeting the underlying
// controls (mirrors the real app, which mounts this page under the app-level
// OnboardingProvider).
function render(ui: React.ReactElement) {
  return renderWithOnboarding(ui, {
    tourSkipped: true,
    tourCompleted: true,
    seen: [
      { stepId: 'dashboard.record-button', meetingId: null },
      { stepId: 'dashboard.teams-link', meetingId: null },
      { stepId: 'dashboard.participant-chip', meetingId: null },
    ],
  });
}

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockPush = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.ComponentProps<'a'>) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

const mockGetAllMeetings = vi.fn();
const mockCreateMeeting = vi.fn();
const mockUpdateMeeting = vi.fn();
const mockDeleteMeeting = vi.fn();
const mockCreateNote = vi.fn();
const mockListRecordingIds = vi.fn();
const mockPausedAt = new Map<string, number>();
const mockGetMeeting = vi.fn();

vi.mock('@/lib/storage', () => ({
  getAllMeetings: (...args: unknown[]) => mockGetAllMeetings(...args),
  listMeetingIdsWithRecordingState: (...args: unknown[]) => mockListRecordingIds(...args),
  // Ledgers as ids, each paused just now unless a test sets mockPausedAt.
  listRecordingLedgers: async (...args: unknown[]) =>
    new Map(((await mockListRecordingIds(...args)) as string[]).map((id) => [id, mockPausedAt.get(id) ?? Date.now()])),
  getMeeting: (...args: unknown[]) => mockGetMeeting(...args),
  createMeeting: (...args: unknown[]) => mockCreateMeeting(...args),
  updateMeeting: (...args: unknown[]) => mockUpdateMeeting(...args),
  createNote: (...args: unknown[]) => mockCreateNote(...args),
}));

// The orphan cleanup goes through the shared helper, which also unregisters the
// meeting server-side in case the POST registered it before failing.
vi.mock('@/lib/teams/client-delete', () => ({
  deleteMeetingAndUnregister: (...args: unknown[]) => mockDeleteMeeting(...args),
}));

const mockSignInSocial = vi.fn();
vi.mock('@/lib/auth-client', () => ({
  signIn: { social: (...args: unknown[]) => mockSignInSocial(...args) },
}));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

/** Default routing: no Microsoft account linked, and the arm POST succeeds. */
function routeFetch(opts: { status?: () => unknown; arm?: () => unknown } = {}) {
  mockFetch.mockImplementation(async (url: string) => {
    if (url === '/api/teams/status') {
      return opts.status?.() ?? { ok: true, status: 200, json: async () => ({ microsoftLinked: false, scopesOk: false, missing: [] }) };
    }
    return opts.arm?.() ?? { ok: true, status: 200, json: async () => ({ armed: true, armResult: 'armed', isOrganizer: true }) };
  });
}

const mockSetPendingUploadFiles = vi.fn();

vi.mock('@/lib/pending-upload', () => ({
  setPendingUploadFiles: (...args: unknown[]) => mockSetPendingUploadFiles(...args),
}));

vi.mock('@/lib/use-is-mobile', () => ({
  useIsMobile: () => false,
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function renderPage() {
  return render(<OptaqPage />);
}

beforeEach(() => {
  mockPush.mockReset();
  mockGetAllMeetings.mockReset();
  mockCreateMeeting.mockReset();
  mockUpdateMeeting.mockReset();
  mockUpdateMeeting.mockResolvedValue(undefined);
  mockSetPendingUploadFiles.mockReset();
  mockDeleteMeeting.mockReset();
  mockDeleteMeeting.mockResolvedValue(undefined);
  mockSignInSocial.mockReset();
  mockFetch.mockReset();
  routeFetch();

  // Default: zero meetings (no prior meetings link shown)
  mockGetAllMeetings.mockResolvedValue([]);
  // Default: createMeeting returns a meeting with id 'meeting-abc'
  mockCreateMeeting.mockResolvedValue({ id: 'meeting-abc' });
  mockCreateNote.mockReset();
  mockCreateNote.mockResolvedValue({ id: 'note-1' });
  // Default: no recording was left mid-meeting.
  mockListRecordingIds.mockReset();
  mockListRecordingIds.mockResolvedValue([]);
  mockGetMeeting.mockReset();
});

// ---------------------------------------------------------------------------
// Initial render
// ---------------------------------------------------------------------------

describe('OptaqPage — initial render', () => {
  it('renders the main heading', () => {
    renderPage();
    // The h1 text is split across text nodes and an <em> child element
    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1).toBeInTheDocument();
    expect(h1.textContent).toMatch(/Møde til/);
  });

  it('renders the "optag" record button', () => {
    renderPage();
    expect(screen.getByText('optag')).toBeInTheDocument();
  });

  it('renders the meeting title input', () => {
    renderPage();
    expect(screen.getByPlaceholderText('Navngiv mødet…')).toBeInTheDocument();
  });

  it('renders the participants input', () => {
    renderPage();
    expect(screen.getByPlaceholderText('+ tilføj')).toBeInTheDocument();
  });

  it('renders the Teams meeting link input', () => {
    renderPage();
    expect(screen.getByPlaceholderText('Indsæt mødelink…')).toBeInTheDocument();
  });

  it('renders the upload file label', () => {
    renderPage();
    expect(screen.getByText('upload lydfil →')).toBeInTheDocument();
  });

  it('shows "ingen tidligere møder" when meetingCount is 0', async () => {
    mockGetAllMeetings.mockResolvedValue([]);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('ingen tidligere møder')).toBeInTheDocument();
    });
  });

  it('calls getAllMeetings on mount', async () => {
    renderPage();
    await waitFor(() => {
      expect(mockGetAllMeetings).toHaveBeenCalledTimes(1);
    });
  });
});

// ---------------------------------------------------------------------------
// Meeting count / footer link
// ---------------------------------------------------------------------------

describe('OptaqPage — meeting count footer', () => {
  it('shows archive link with count when meetingCount > 0', async () => {
    mockGetAllMeetings.mockResolvedValue([{ id: '1' }, { id: '2' }, { id: '3' }]);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/se 3 tidligere møder i arkivet/)).toBeInTheDocument();
    });
  });

  it('archive link points to /arkiv', async () => {
    mockGetAllMeetings.mockResolvedValue([{ id: '1' }]);
    renderPage();
    await waitFor(() => {
      const link = screen.getByRole('link', { name: /se 1 tidligere møder i arkivet/ });
      expect(link).toHaveAttribute('href', '/arkiv');
    });
  });

  // Notes are listed under Noter in the Arkiv, not among the meetings.
  it('leaves notes out of the count', async () => {
    mockGetAllMeetings.mockResolvedValue([{ id: '1' }, { id: '2', kind: 'note' }, { id: '3', kind: 'meeting' }]);
    renderPage();
    expect(await screen.findByText(/se 2 tidligere møder i arkivet/)).toBeInTheDocument();
  });

  it('shows "ingen tidligere møder" when there are only notes', async () => {
    mockGetAllMeetings.mockResolvedValue([{ id: '1', kind: 'note' }]);
    renderPage();
    await waitFor(() => expect(mockGetAllMeetings).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.getByText('ingen tidligere møder')).toBeInTheDocument();
  });

  it('shows "ingen tidligere møder" when getAllMeetings returns empty', async () => {
    mockGetAllMeetings.mockResolvedValue([]);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('ingen tidligere møder')).toBeInTheDocument();
    });
  });

  it('shows "ingen tidligere møder" if getAllMeetings rejects', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockGetAllMeetings.mockRejectedValue(new Error('db error'));
    renderPage();
    // After rejection, meetingCount stays null so the footer shows null check text
    // The component catches the error and shows nothing (meetingCount stays null)
    // which means neither the link nor the "ingen" text is shown — check null stays
    await act(async () => {});
    // meetingCount remains null so neither branch renders in the footer
    expect(screen.queryByText(/arkivet/)).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      '[dashboard] getAllMeetings failed:',
      expect.any(Error),
    );
    warnSpy.mockRestore();
  });

  it('shows "ingen tidligere møder" while meetingCount is null (before fetch resolves)', () => {
    // When meetingCount is null the condition `meetingCount != null && meetingCount > 0` is false,
    // so the else branch ("ingen tidligere møder") is rendered immediately.
    let resolve!: (v: unknown) => void;
    mockGetAllMeetings.mockReturnValue(new Promise((r) => { resolve = r; }));
    renderPage();
    // The archive link should NOT be visible yet
    expect(screen.queryByText(/arkivet/)).toBeNull();
    // "ingen tidligere møder" IS shown while loading (meetingCount is null → else branch)
    expect(screen.getByText('ingen tidligere møder')).toBeInTheDocument();
    // cleanup — resolve the promise
    act(() => { resolve([]); });
  });
});

describe('OptaqPage — interrupted recording', () => {
  it('offers to continue a recording that was left mid-meeting', async () => {
    mockListRecordingIds.mockResolvedValue(['r1']);
    mockGetMeeting.mockResolvedValue({ id: 'r1', title: 'Budgetmøde', status: 'recording' });

    renderPage();

    expect(await screen.findByRole('link', { name: 'Fortsæt optagelsen af Budgetmøde' })).toHaveAttribute('href', '/meeting/r1');
  });
});

// ---------------------------------------------------------------------------
// Participant chips
// ---------------------------------------------------------------------------

describe('OptaqPage — participant chips', () => {
  it('adds a participant chip when Enter is pressed in the adding input', async () => {
    renderPage();
    const input = screen.getByPlaceholderText('+ tilføj');
    fireEvent.change(input, { target: { value: 'Alice' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByText('Alice')).toBeInTheDocument();
    });
  });

  it('clears the adding input after adding a participant', async () => {
    renderPage();
    const input = screen.getByPlaceholderText('+ tilføj');
    fireEvent.change(input, { target: { value: 'Alice' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(input).toHaveValue('');
    });
  });

  it('does not add an empty string as a participant', () => {
    renderPage();
    const input = screen.getByPlaceholderText('+ tilføj');
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    // No chip button for "Fjern" should exist for whitespace-only entries
    expect(screen.queryByRole('button', { name: /Fjern/ })).toBeNull();
  });

  it('adds multiple participants', async () => {
    renderPage();
    const input = screen.getByPlaceholderText('+ tilføj');

    fireEvent.change(input, { target: { value: 'Alice' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => screen.getByText('Alice'));

    fireEvent.change(input, { target: { value: 'Bob' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => screen.getByText('Bob'));

    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('Bob')).toBeInTheDocument();
  });

  it('removes a participant chip when the × button is clicked', async () => {
    renderPage();
    const input = screen.getByPlaceholderText('+ tilføj');
    fireEvent.change(input, { target: { value: 'Alice' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => screen.getByText('Alice'));

    const removeBtn = screen.getByRole('button', { name: 'Fjern Alice' });
    fireEvent.click(removeBtn);

    await waitFor(() => {
      expect(screen.queryByText('Alice')).toBeNull();
    });
  });

  it('renders remove button with aria-label "Fjern <name>"', async () => {
    renderPage();
    const input = screen.getByPlaceholderText('+ tilføj');
    fireEvent.change(input, { target: { value: 'Charlie' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Fjern Charlie' })).toBeInTheDocument();
    });
  });

  it('removes only the correct participant when multiple exist', async () => {
    renderPage();
    const input = screen.getByPlaceholderText('+ tilføj');

    fireEvent.change(input, { target: { value: 'Alice' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => screen.getByText('Alice'));

    fireEvent.change(input, { target: { value: 'Bob' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => screen.getByText('Bob'));

    fireEvent.click(screen.getByRole('button', { name: 'Fjern Alice' }));

    await waitFor(() => {
      expect(screen.queryByText('Alice')).toBeNull();
      expect(screen.getByText('Bob')).toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// Record flow
// ---------------------------------------------------------------------------

describe('OptaqPage — record flow', () => {
  it('calls createMeeting and navigates to /meeting/:id?autostart=1 on record button click', async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'mtg-1' });
    renderPage();

    await act(async () => {
      fireEvent.click(screen.getByText('optag').closest('button')!);
    });

    await waitFor(() => {
      expect(mockCreateMeeting).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledWith('/meeting/mtg-1?autostart=1');
    });
  });

  it('createMeeting is called with source=local and status=recording', async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'mtg-2' });
    renderPage();

    await act(async () => {
      fireEvent.click(screen.getByText('optag').closest('button')!);
    });

    await waitFor(() => {
      expect(mockCreateMeeting).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'local', status: 'recording' }),
      );
    });
  });

  it('uses the typed title when one is provided', async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'mtg-3' });
    renderPage();

    fireEvent.change(screen.getByPlaceholderText('Navngiv mødet…'), {
      target: { value: 'Quarterly Review' },
    });

    await act(async () => {
      fireEvent.click(screen.getByText('optag').closest('button')!);
    });

    await waitFor(() => {
      expect(mockCreateMeeting).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Quarterly Review' }),
      );
    });
  });

  it('generates a default title when no title is entered', async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'mtg-4' });
    renderPage();

    await act(async () => {
      fireEvent.click(screen.getByText('optag').closest('button')!);
    });

    await waitFor(() => {
      expect(mockCreateMeeting).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringMatching(/^Møde ·/) }),
      );
    });
  });

  it('passes participants to createMeeting when participants are present', async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'mtg-5' });
    renderPage();

    const input = screen.getByPlaceholderText('+ tilføj');
    fireEvent.change(input, { target: { value: 'Alice' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => screen.getByText('Alice'));

    await act(async () => {
      fireEvent.click(screen.getByText('optag').closest('button')!);
    });

    await waitFor(() => {
      expect(mockCreateMeeting).toHaveBeenCalledWith(
        expect.objectContaining({ participants: ['Alice'] }),
      );
    });
  });

  it('passes undefined participants when no participants are added', async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'mtg-6' });
    renderPage();

    await act(async () => {
      fireEvent.click(screen.getByText('optag').closest('button')!);
    });

    await waitFor(() => {
      expect(mockCreateMeeting).toHaveBeenCalledWith(
        expect.objectContaining({ participants: undefined }),
      );
    });
  });

  it('does not navigate when createMeeting throws', async () => {
    mockCreateMeeting.mockRejectedValue(new Error('storage error'));
    renderPage();

    await act(async () => {
      fireEvent.click(screen.getByText('optag').closest('button')!);
    });

    await waitFor(() => {
      expect(mockPush).not.toHaveBeenCalled();
    });
  });

  it('shows Danish error message when startRecording fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockCreateMeeting.mockRejectedValue(new Error('storage error'));
    renderPage();

    await act(async () => {
      fireEvent.click(screen.getByText('optag').closest('button')!);
    });

    await waitFor(() => {
      expect(screen.getByText('Noget gik galt. Prøv igen.')).toBeInTheDocument();
    });
    expect(errorSpy).toHaveBeenCalledWith(
      '[dashboard] startRecording failed:',
      expect.any(Error),
    );
    errorSpy.mockRestore();
  });

  it('re-enables the record button after startRecording fails', async () => {
    mockCreateMeeting.mockRejectedValue(new Error('storage error'));
    renderPage();

    const btn = screen.getByText('optag').closest('button')!;

    await act(async () => {
      fireEvent.click(btn);
    });

    await waitFor(() => {
      expect(btn).not.toBeDisabled();
    });
  });

  it('clears recordError on the next startRecording attempt', async () => {
    // First call fails, second succeeds
    mockCreateMeeting
      .mockRejectedValueOnce(new Error('fail'))
      .mockResolvedValue({ id: 'mtg-ok' });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderPage();

    await act(async () => {
      fireEvent.click(screen.getByText('optag').closest('button')!);
    });
    await waitFor(() => screen.getByText('Noget gik galt. Prøv igen.'));

    // Second attempt — error should clear before the call resolves
    await act(async () => {
      fireEvent.click(screen.getByText('optag').closest('button')!);
    });
    await waitFor(() => {
      expect(screen.queryByText('Noget gik galt. Prøv igen.')).toBeNull();
    });
    errorSpy.mockRestore();
  });

  it('recordError banner has a retry button that re-invokes startRecording', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockCreateMeeting
      .mockRejectedValueOnce(new Error('fail'))
      .mockResolvedValue({ id: 'retry-id' });

    renderPage();

    await act(async () => {
      fireEvent.click(screen.getByText('optag').closest('button')!);
    });
    await waitFor(() => screen.getByText('Noget gik galt. Prøv igen.'));

    // Click the retry button inside the ErrorBanner
    const retryBtn = screen.getByRole('button', { name: 'Prøv igen' });
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith('/meeting/retry-id?autostart=1');
    });
    errorSpy.mockRestore();
  });

  it('record button is disabled while loading', async () => {
    let resolve!: (v: unknown) => void;
    mockCreateMeeting.mockReturnValue(new Promise((r) => { resolve = r; }));
    renderPage();

    fireEvent.click(screen.getByText('optag').closest('button')!);

    await waitFor(() => {
      const btn = screen.getByText('optag').closest('button')!;
      expect(btn).toBeDisabled();
    });

    // cleanup
    await act(async () => { resolve({ id: 'x' }); });
  });

  it('triggers recording when Enter is pressed in the title input', async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'mtg-7' });
    renderPage();

    const titleInput = screen.getByPlaceholderText('Navngiv mødet…');
    fireEvent.change(titleInput, { target: { value: 'Strategy' } });

    await act(async () => {
      fireEvent.keyDown(titleInput, { key: 'Enter' });
    });

    await waitFor(() => {
      expect(mockCreateMeeting).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledWith('/meeting/mtg-7?autostart=1');
    });
  });
});

// ---------------------------------------------------------------------------
// Upload flow
// ---------------------------------------------------------------------------

describe('OptaqPage — note', () => {
  it('creates a note and opens it recording when the note action is clicked', async () => {
    renderPage();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'indtal en note' }));
    });

    expect(mockCreateNote).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith('/note/note-1?autostart=1');
    expect(mockCreateMeeting).not.toHaveBeenCalled();
  });

  it('says what a note is and names its shortcut', () => {
    renderPage();

    const note = screen.getByRole('button', { name: 'indtal en note' });
    expect(note).toHaveAccessibleDescription('kun tekst · intet referat');
    expect(note).toHaveAttribute('aria-keyshortcuts', 'N');
  });

  it.each(['n', 'N'])('creates a note on the %s shortcut', async (key) => {
    renderPage();

    await act(async () => {
      fireEvent.keyDown(screen.getByRole('heading', { level: 1 }), { key });
    });

    expect(mockCreateNote).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith('/note/note-1?autostart=1');
  });

  it('ignores N while the user types in a field', async () => {
    renderPage();

    await act(async () => {
      fireEvent.keyDown(screen.getByPlaceholderText('Navngiv mødet…'), { key: 'n' });
    });

    expect(mockCreateNote).not.toHaveBeenCalled();
  });

  it('says so and stays when the note cannot be created', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockCreateNote.mockRejectedValue(new Error('quota'));
    renderPage();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'indtal en note' }));
    });

    expect(await screen.findByText('Noten kunne ikke oprettes. Prøv igen.')).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------

describe('OptaqPage — upload flow', () => {
  it('calls setPendingUploadFiles with the chosen file', async () => {
    renderPage();
    const file = new File(['audio data'], 'test.mp3', { type: 'audio/mpeg' });
    const input = document.getElementById('upload-input') as HTMLInputElement;
    expect(input).not.toBeNull();

    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    expect(mockSetPendingUploadFiles).toHaveBeenCalledWith([file]);
  });

  it('lets the user pick several files and passes all of them on, in the order picked', async () => {
    renderPage();
    const files = ['a.mp3', 'b.mp3', 'c.mp3'].map((n) => new File(['x'], n, { type: 'audio/mpeg' }));
    const input = document.getElementById('upload-input') as HTMLInputElement;
    expect(input).toHaveAttribute('multiple');

    await act(async () => {
      fireEvent.change(input, { target: { files } });
    });

    expect(mockSetPendingUploadFiles).toHaveBeenCalledWith(files);
    expect(mockPush).toHaveBeenCalledWith('/meeting/new');
  });

  it('navigates to /meeting/new after selecting a file', async () => {
    renderPage();
    const file = new File(['audio data'], 'test.mp3', { type: 'audio/mpeg' });
    const input = document.getElementById('upload-input') as HTMLInputElement;

    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    expect(mockPush).toHaveBeenCalledWith('/meeting/new');
  });

  it('does not call setPendingUploadFiles when no file is selected', async () => {
    renderPage();
    const input = document.getElementById('upload-input') as HTMLInputElement;

    await act(async () => {
      fireEvent.change(input, { target: { files: [] } });
    });

    expect(mockSetPendingUploadFiles).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('upload input accepts audio/* and video/*', () => {
    renderPage();
    const input = document.getElementById('upload-input') as HTMLInputElement;
    expect(input).toHaveAttribute('accept', 'audio/*,video/*');
  });

  it('upload input is hidden', () => {
    const { container } = renderPage();
    const input = container.querySelector('#upload-input');
    expect(input).toHaveStyle({ display: 'none' });
  });
});

// ---------------------------------------------------------------------------
// Teams meeting link flow
// ---------------------------------------------------------------------------

describe('OptaqPage — Teams meeting link flow', () => {
  it('submits the Teams link and navigates to /meeting/:id on Enter', async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'teams-1' });
    renderPage();

    const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');
    fireEvent.change(linkInput, { target: { value: 'https://teams.microsoft.com/l/meetup-join/abc' } });

    await act(async () => {
      fireEvent.keyDown(linkInput, { key: 'Enter' });
    });

    await waitFor(() => {
      expect(mockCreateMeeting).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'teams', status: 'awaiting_teams', graphManaged: true }),
      );
      expect(mockPush).toHaveBeenCalledWith('/meeting/teams-1');
    });
  });

  it('submits the Teams link and navigates when the arrow button is clicked', async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'teams-2' });
    renderPage();

    const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');
    fireEvent.change(linkInput, { target: { value: 'https://teams.microsoft.com/l/meetup-join/xyz' } });

    const arrowBtn = screen.getByText('→');
    await act(async () => {
      fireEvent.click(arrowBtn);
    });

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith('/meeting/teams-2');
    });
  });

  it('does not submit when the link input is empty on Enter', async () => {
    renderPage();
    const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');

    await act(async () => {
      fireEvent.keyDown(linkInput, { key: 'Enter' });
    });

    expect(mockCreateMeeting).not.toHaveBeenCalled();
  });

  it('arrow button is disabled when link input is empty', () => {
    renderPage();
    const arrowBtn = screen.getByText('→').closest('button')!;
    expect(arrowBtn).toBeDisabled();
  });

  it('arrow button is enabled when link input has content', async () => {
    renderPage();
    const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');
    fireEvent.change(linkInput, { target: { value: 'https://teams.microsoft.com/abc' } });

    await waitFor(() => {
      const arrowBtn = screen.getByText('→').closest('button')!;
      expect(arrowBtn).not.toBeDisabled();
    });
  });

  it('shows linkError when registering the link throws', async () => {
    mockCreateMeeting.mockRejectedValue(new Error('network error'));
    renderPage();

    const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');
    fireEvent.change(linkInput, { target: { value: 'https://teams.microsoft.com/abc' } });

    await act(async () => {
      fireEvent.keyDown(linkInput, { key: 'Enter' });
    });

    await waitFor(() => {
      expect(screen.getByText('Noget gik galt. Prøv igen.')).toBeInTheDocument();
    });
  });

  it('clears linkError when the user types in the link input after an error', async () => {
    mockCreateMeeting.mockRejectedValueOnce(new Error('fail'));
    renderPage();

    const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');
    fireEvent.change(linkInput, { target: { value: 'https://teams.microsoft.com/abc' } });

    await act(async () => {
      fireEvent.keyDown(linkInput, { key: 'Enter' });
    });
    await waitFor(() => screen.getByText('Noget gik galt. Prøv igen.'));

    // Restore mock so next call doesn't fail
    mockCreateMeeting.mockResolvedValue({ id: 'x' });

    fireEvent.change(linkInput, { target: { value: 'https://teams.microsoft.com/new' } });

    await waitFor(() => {
      expect(screen.queryByText('Noget gik galt. Prøv igen.')).toBeNull();
    });
  });

  it('passes the trimmed link as meetingUrl to createMeeting', async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'teams-3' });
    renderPage();

    const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');
    fireEvent.change(linkInput, { target: { value: '  https://teams.microsoft.com/abc  ' } });

    await act(async () => {
      fireEvent.keyDown(linkInput, { key: 'Enter' });
    });

    await waitFor(() => {
      expect(mockCreateMeeting).toHaveBeenCalledWith(
        expect.objectContaining({ meetingUrl: 'https://teams.microsoft.com/abc' }),
      );
    });
  });

  it('shows loading indicator (…) while the link is being registered', async () => {
    let resolve!: (v: unknown) => void;
    mockCreateMeeting.mockReturnValue(new Promise((r) => { resolve = r; }));
    renderPage();

    const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');
    fireEvent.change(linkInput, { target: { value: 'https://teams.microsoft.com/abc' } });
    fireEvent.click(screen.getByText('→').closest('button')!);

    await waitFor(() => {
      expect(screen.getByText('…')).toBeInTheDocument();
    });

    await act(async () => { resolve({ id: 'x' }); });
  });

  it('does not submit again while linkLoading is true', async () => {
    let resolve!: (v: unknown) => void;
    mockCreateMeeting.mockReturnValue(new Promise((r) => { resolve = r; }));
    renderPage();

    const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');
    fireEvent.change(linkInput, { target: { value: 'https://teams.microsoft.com/abc' } });
    fireEvent.click(screen.getByText('→').closest('button')!);

    await waitFor(() => {
      // Button shows "…" indicating loading
      expect(screen.getByText('…')).toBeInTheDocument();
    });

    // Try to click again - button is disabled
    const loadingBtn = screen.getByText('…').closest('button')!;
    expect(loadingBtn).toBeDisabled();

    await act(async () => { resolve({ id: 'x' }); });

    expect(mockCreateMeeting).toHaveBeenCalledTimes(1);
  });

  it('registers the pasted link with the Teams API', async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'teams-4' });
    renderPage();

    const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');
    fireEvent.change(linkInput, { target: { value: 'https://teams.microsoft.com/abc' } });
    await act(async () => { fireEvent.keyDown(linkInput, { key: 'Enter' }); });

    await waitFor(() => {
      // The GET on mount is the Outlook import; the registration is the POST.
      const post = mockFetch.mock.calls.find((c) => c[0] === '/api/teams/meetings' && c[1]?.method === 'POST');
      expect(post).toBeTruthy();
      expect(JSON.parse(post![1].body)).toEqual({
        meetingId: 'teams-4',
        joinUrl: 'https://teams.microsoft.com/abc',
      });
    });
  });

  it('shows a Danish error and removes the orphan meeting when the Teams API rejects the link', async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'teams-5' });
    routeFetch({ arm: () => ({ ok: false, status: 400, json: async () => ({ error: 'wrong-host' }) }) });
    renderPage();

    const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');
    fireEvent.change(linkInput, { target: { value: 'https://example.com/abc' } });
    await act(async () => { fireEvent.keyDown(linkInput, { key: 'Enter' }); });

    await waitFor(() => {
      expect(screen.getByText('Mødelinket er ikke et gyldigt Teams-link.')).toBeInTheDocument();
      expect(mockDeleteMeeting).toHaveBeenCalledWith('teams-5');
    });
    expect(mockPush).not.toHaveBeenCalled();
  });

  // The registration answers with what Teams knows about the meeting. It used to
  // be thrown away, so every Teams meeting in the Arkiv and in exports was called
  // "Teams-møde · <dato>", and what the user typed under mødedetaljer was ignored.
  describe('what the meeting is called and who is in it', () => {
    const ARMED = {
      armed: true,
      armResult: 'armed',
      isOrganizer: true,
      subject: 'Ugentligt statusmøde',
      scheduledStart: '2026-11-04T09:00:00.000Z',
      scheduledEnd: '2026-11-04T10:00:00.000Z',
    };

    async function pasteLink() {
      const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');
      fireEvent.change(linkInput, { target: { value: 'https://teams.microsoft.com/abc' } });
      await act(async () => { fireEvent.keyDown(linkInput, { key: 'Enter' }); });
      await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/meeting/teams-7'));
    }

    beforeEach(() => {
      mockCreateMeeting.mockResolvedValue({ id: 'teams-7' });
      routeFetch({ arm: () => ({ ok: true, status: 200, json: async () => ARMED }) });
    });

    it('takes the title and date from Teams when none was typed', async () => {
      renderPage();
      await pasteLink();

      expect(mockUpdateMeeting).toHaveBeenCalledWith('teams-7', {
        title: 'Ugentligt statusmøde',
        recordedAt: '2026-11-04T09:00:00.000Z',
      });
    });

    it('keeps the title the user typed', async () => {
      renderPage();
      fireEvent.change(screen.getByPlaceholderText('Navngiv mødet…'), { target: { value: 'Bestyrelsesmøde' } });
      await pasteLink();

      expect(mockCreateMeeting).toHaveBeenCalledWith(expect.objectContaining({ title: 'Bestyrelsesmøde' }));
      expect(mockUpdateMeeting).not.toHaveBeenCalledWith('teams-7', expect.objectContaining({ title: expect.anything() }));
    });

    it('passes the participants typed under mødedetaljer', async () => {
      renderPage();
      const adding = screen.getByPlaceholderText('+ tilføj');
      fireEvent.change(adding, { target: { value: 'Mette Hansen' } });
      fireEvent.keyDown(adding, { key: 'Enter' });
      await pasteLink();

      expect(mockCreateMeeting).toHaveBeenCalledWith(expect.objectContaining({ participants: ['Mette Hansen'] }));
    });

    it('still opens the meeting when the title cannot be stored', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockUpdateMeeting.mockRejectedValue(new Error('idb'));
      renderPage();
      await pasteLink();
    });
  });

  it("shows the server's own message for an error the dashboard has no copy for", async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'teams-8' });
    routeFetch({
      arm: () => ({
        ok: false,
        status: 503,
        json: async () => ({ error: 'unavailable', message: 'Microsoft svarer ikke lige nu. Prøv igen om lidt.' }),
      }),
    });
    renderPage();

    const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');
    fireEvent.change(linkInput, { target: { value: 'https://teams.microsoft.com/abc' } });
    await act(async () => { fireEvent.keyDown(linkInput, { key: 'Enter' }); });

    expect(await screen.findByText('Microsoft svarer ikke lige nu. Prøv igen om lidt.')).toBeInTheDocument();
    expect(mockDeleteMeeting).toHaveBeenCalledWith('teams-8');
  });

  it('also unregisters through the helper when the request itself fails (the POST may have landed)', async () => {
    mockCreateMeeting.mockResolvedValue({ id: 'teams-6' });
    routeFetch({ arm: () => { throw new TypeError('Failed to fetch'); } });
    renderPage();

    const linkInput = screen.getByPlaceholderText('Indsæt mødelink…');
    fireEvent.change(linkInput, { target: { value: 'https://teams.microsoft.com/abc' } });
    await act(async () => { fireEvent.keyDown(linkInput, { key: 'Enter' }); });

    await waitFor(() => expect(mockDeleteMeeting).toHaveBeenCalledWith('teams-6'));
    expect(screen.getByText('Noget gik galt. Prøv igen.')).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Teams section
// ---------------------------------------------------------------------------

describe('OptaqPage — Teams section', () => {
  // Teams meetings are registered by pasting a mødelink, which is always
  // available, so a fully-consented user needs no Teams hint at all. The section
  // exists only to explain why the link box would not work yet.
  it('shows no Teams hint when Microsoft is linked and scopes are granted', async () => {
    routeFetch({ status: () => ({ ok: true, status: 200, json: async () => ({ microsoftLinked: true, scopesOk: true, missing: [] }) }) });
    renderPage();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/api/teams/status'));
    expect(screen.queryByText('Teams-referater kræver, at du logger ind med Microsoft.')).toBeNull();
    expect(screen.queryByText('Giv adgang igen')).toBeNull();
  });

  it('shows the Microsoft-login hint when no Microsoft account is linked', async () => {
    renderPage();
    expect(await screen.findByText('Teams-referater kræver, at du logger ind med Microsoft.')).toBeInTheDocument();
  });

  it('offers "Giv adgang igen" when the stored scopes are insufficient', async () => {
    routeFetch({ status: () => ({ ok: true, status: 200, json: async () => ({ microsoftLinked: true, scopesOk: false, missing: ['OnlineMeetings.ReadWrite'] }) }) });
    renderPage();
    const btn = await screen.findByText('Giv adgang igen');
    await act(async () => { fireEvent.click(btn); });
    expect(mockSignInSocial).toHaveBeenCalledWith({ provider: 'microsoft', callbackURL: '/dashboard' });
  });

  // TEAMS_GRAPH_ENABLED is off: the link box could only fail, and "log in with
  // Microsoft" or "Giv adgang igen" would ask for scopes that are never requested.
  describe('when the integration is switched off', () => {
    function routeDisabled() {
      routeFetch({ status: () => ({ ok: true, status: 200, json: async () => ({ enabled: false, microsoftLinked: false, scopesOk: false, missing: [] }) }) });
    }

    it('hides the Teams link box', async () => {
      routeDisabled();
      renderPage();
      await waitFor(() => expect(screen.queryByPlaceholderText('Indsæt mødelink…')).toBeNull());
      expect(screen.queryByText('eller tag referat af et Teams-møde')).toBeNull();
    });

    it('shows neither the Microsoft-login hint nor "Giv adgang igen"', async () => {
      routeDisabled();
      renderPage();
      await waitFor(() => expect(screen.queryByPlaceholderText('Indsæt mødelink…')).toBeNull());
      expect(screen.queryByText('Teams-referater kræver, at du logger ind med Microsoft.')).toBeNull();
      expect(screen.queryByText('Giv adgang igen')).toBeNull();
    });

    it('leaves recording and upload alone', async () => {
      routeDisabled();
      renderPage();
      await waitFor(() => expect(screen.queryByPlaceholderText('Indsæt mødelink…')).toBeNull());
      expect(screen.getByText('upload lydfil →')).toBeInTheDocument();
      expect(screen.getByText('optag')).toBeInTheDocument();
    });
  });

  it('keeps the link box when the integration is on', async () => {
    routeFetch({ status: () => ({ ok: true, status: 200, json: async () => ({ enabled: true, microsoftLinked: true, scopesOk: true, missing: [] }) }) });
    renderPage();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/api/teams/status'));
    expect(screen.getByPlaceholderText('Indsæt mødelink…')).toBeInTheDocument();
  });

  it('renders nothing Teams-related when the status request fails', async () => {
    routeFetch({ status: () => ({ ok: false, status: 500, json: async () => ({}) }) });
    renderPage();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/api/teams/status'));
    expect(screen.queryByText('Teams-referater kræver, at du logger ind med Microsoft.')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Static content
// ---------------------------------------------------------------------------

describe('OptaqPage — static content', () => {
  it('renders the tagline chips: OPEN SOURCE, LOKAL BEHANDLING, DIGITAL SUVERÆNITET', () => {
    renderPage();
    expect(screen.getByText('OPEN SOURCE')).toBeInTheDocument();
    expect(screen.getByText('LOKAL BEHANDLING')).toBeInTheDocument();
    expect(screen.getByText('DIGITAL SUVERÆNITET')).toBeInTheDocument();
  });

  it('renders the status section with Hviske text', () => {
    renderPage();
    expect(screen.getByText('Hviske · dansk tale-til-tekst')).toBeInTheDocument();
  });

  it('renders the data processing compliance text', () => {
    renderPage();
    expect(screen.getByText(/lyden fra browseroptagelser gemmes lokalt på din enhed/)).toBeInTheDocument();
    expect(screen.getByText(/slettes automatisk når referatet er genereret/)).toBeInTheDocument();
    expect(screen.getByText(/personoplysninger fjernes inden referat/)).toBeInTheDocument();
  });

  // A Teams meeting is fetched and transcribed by the server, so the promises
  // made for a recording in the browser do not hold for it — and must not be
  // made for it.
  it('limits the "stays on your machine" claims to recordings in the browser', () => {
    renderPage();
    expect(screen.queryByText(/Ingen data forlader din maskine/)).toBeNull();
    expect(screen.getByText(/Optagelser i browseren gemmes kun på din maskine/)).toBeInTheDocument();
  });

  it('says plainly what happens to a Teams meeting', async () => {
    renderPage();
    const line = await screen.findByText(/teams-møder: serveren henter Teams' optagelse/);
    expect(line).toHaveTextContent(/transskriberer den/);
    expect(line).toHaveTextContent(/teksten ligger kun på serveren, til din browser har gemt den/);
    expect(line).toHaveTextContent(/derefter slettes optagelsen i din OneDrive, når det er dit eget møde/);
  });

  // The server reports how it is configured; the line must not promise a deletion
  // or a download this deployment does not do.
  it('does not promise the OneDrive deletion when the server keeps recordings', async () => {
    routeFetch({ status: () => ({ ok: true, status: 200, json: async () => ({
      enabled: true, microsoftLinked: true, scopesOk: true, missing: [],
      recordingFetched: true, recordingDeleted: false,
    }) }) });
    renderPage();
    const line = await screen.findByText(/teams-møder: serveren henter Teams' optagelse/);
    await waitFor(() => expect(line).toHaveTextContent(/optagelsen bliver liggende i OneDrive/));
    expect(line).not.toHaveTextContent(/slettes/);
  });

  it('says only the text is fetched in transcript-only mode', async () => {
    routeFetch({ status: () => ({ ok: true, status: 200, json: async () => ({
      enabled: true, microsoftLinked: true, scopesOk: true, missing: [],
      recordingFetched: false, recordingDeleted: false,
    }) }) });
    renderPage();
    const line = await screen.findByText(/teams-møder: serveren henter Teams' egen tekst-transskription/);
    expect(line).not.toHaveTextContent(/optagelse og transskriberer/);
    expect(line).not.toHaveTextContent(/slettes/);
  });

  it('leaves the Teams line out when the integration is switched off', async () => {
    routeFetch({ status: () => ({ ok: true, status: 200, json: async () => ({ enabled: false, microsoftLinked: false, scopesOk: false, missing: [] }) }) });
    renderPage();
    await waitFor(() => expect(screen.queryByPlaceholderText('Indsæt mødelink…')).toBeNull());
    expect(screen.queryByText(/teams-møder: serveren henter/)).toBeNull();
  });

  // Nothing joins the meeting any more: the link switches on a referat for it.
  it('labels the link box for what it does now', () => {
    renderPage();
    expect(screen.getByText('eller tag referat af et Teams-møde')).toBeInTheDocument();
    expect(screen.queryByText(/deltag i et møde/)).toBeNull();
  });

  it('renders the "mødedetaljer" label', () => {
    renderPage();
    expect(screen.getByText('mødedetaljer')).toBeInTheDocument();
  });
});

describe('OptaqPage — keyboard shortcut hint', () => {
  // The hint is no visible line on the page; it shows only once Tab reaches it.
  it('keeps the hint out of sight until it has focus', () => {
    renderPage();
    expect(screen.getByText('genveje: R · U · N')).toHaveClass('sr-only', 'focus:not-sr-only');
  });

  it('names the record shortcut on the record button', () => {
    renderPage();
    expect(screen.getByRole('button', { name: /optag/i })).toHaveAttribute('aria-keyshortcuts', 'R');
  });

  it('opens its tooltip when Tab reaches the hint and closes on Escape', async () => {
    const user = userEvent.setup();
    renderPage();

    await tabTo(user, screen.getByText('genveje: R · U · N'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      getStep('dashboard.keyboard-shortcuts').copy,
    );

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  });
});
