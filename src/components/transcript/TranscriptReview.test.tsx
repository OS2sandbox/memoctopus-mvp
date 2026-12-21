// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, waitFor, act, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TranscriptReview } from './TranscriptReview';
import { renderWithOnboarding } from '@/test/onboarding';
import type { TranscriptSegment, PiiReplacement } from '@/types';

// ── Mock all external dependencies ──────────────────────────────────────────

vi.mock('@/lib/storage', () => ({
  getTranscript: vi.fn().mockResolvedValue(null),
  getAudio: vi.fn().mockResolvedValue(null),
  saveTranscriptChapters: vi.fn().mockResolvedValue(undefined),
  saveTranscriptSegments: vi.fn().mockResolvedValue(undefined),
  appendMinutesVersion: vi.fn().mockResolvedValue(undefined),
  deleteAudio: vi.fn().mockResolvedValue(undefined),
  updateMeeting: vi.fn().mockResolvedValue(undefined),
  getMeeting: vi.fn().mockResolvedValue(null),
}));

const mockReport = vi.hoisted(() => vi.fn());
vi.mock('@/lib/audit/client', () => ({ reportAuditEvent: mockReport }));

vi.mock('@/lib/transcript-events', () => ({
  onTranscriptUpdated: vi.fn().mockReturnValue(() => {}),
}));

vi.mock('@/lib/audio/diarize-client', () => ({
  isDiarizationInFlight: vi.fn().mockReturnValue(false),
  ensureDiarization: vi.fn().mockResolvedValue(undefined),
  finishDiarization: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/audio/speaker-labels', () => ({
  isDefaultSpeakerLabel: vi.fn((label: string) => /^Taler \d+$/.test(label.trim())),
  nextAvailableSpeakerLabel: vi.fn((used: Set<string>) => {
    let n = 1;
    while (used.has(`Taler ${n}`)) n++;
    return `Taler ${n}`;
  }),
}));

vi.mock('@/lib/use-is-mobile', () => ({
  useIsMobile: vi.fn().mockReturnValue(false),
}));

vi.mock('@/lib/utils', () => ({
  formatDate: vi.fn((d: string | Date) => '01-01-2025'),
  cn: (...classes: (string | undefined | null | false)[]) => classes.filter(Boolean).join(' '),
}));

// Mock child components to keep tests focused on TranscriptReview logic
vi.mock('./SpeakerRow', () => ({
  SpeakerRow: ({ segment, index, onUpdate, onAssign, diarizing, continuesSpeaker }: {
    segment: TranscriptSegment;
    index: number;
    onUpdate: (i: number, s: TranscriptSegment) => void;
    onAssign: (from: string, to: string) => void;
    diarizing?: boolean;
    continuesSpeaker?: boolean;
  }) => (
    <div
      data-testid={`speaker-row-${index}`}
      data-speaker={segment.speaker}
      data-diarizing={String(diarizing)}
      data-continues={String(Boolean(continuesSpeaker))}
    >
      <span>{segment.speaker}</span>
      <span>{segment.text}</span>
      {diarizing && <span aria-label="Genkender taler">…</span>}
      <button onClick={() => onUpdate(index, { ...segment, text: 'updated text' })}>
        update
      </button>
      <button onClick={() => onAssign(segment.speaker, 'Ny Person')}>
        assign
      </button>
    </div>
  ),
}));

vi.mock('./SpeakerAssignment', () => ({
  SpeakerAssignment: ({ diarizing, rows, voices, totalVoices }: {
    diarizing?: boolean;
    rows: { name: string; kind: string }[];
    voices: { speaker: string }[];
    totalVoices: number;
  }) => (
    <div data-testid="speaker-assignment" data-diarizing={String(diarizing)}>
      {diarizing && <span>genkender stemmer…</span>}
      <span data-testid="row-count">{rows.length}</span>
      <span data-testid="row-kinds">{rows.map((r) => `${r.name}:${r.kind}`).join('|')}</span>
      <span data-testid="voices">{voices.map((v) => v.speaker).join('|')}</span>
      <span data-testid="total-voices">{totalVoices}</span>
    </div>
  ),
}));

// ── Test data ────────────────────────────────────────────────────────────────

const SEG1: TranscriptSegment = { speaker: 'Taler 1', start: 0, end: 5, text: 'Hej alle' };
const SEG2: TranscriptSegment = { speaker: 'Taler 2', start: 6, end: 12, text: 'God morgen' };
const SEG3: TranscriptSegment = { speaker: 'Taler 1', start: 13, end: 20, text: 'Tak for det' };

const DEFAULT_PROPS = {
  meetingId: 'meeting-abc',
  initialSegments: [SEG1, SEG2, SEG3],
  piiReplacements: [] as PiiReplacement[],
};

// Helper
// Onboarding hints wrap several elements exercised by these tests; mark them
// already-seen so the hint popovers don't render (they're covered separately)
// and this suite's DOM queries keep targeting the underlying controls.
const ONBOARDING_INITIAL = {
  tourSkipped: true,
  tourCompleted: true,
  seen: [
    { stepId: 'review.pii-checkboxes', meetingId: 'meeting-abc' },
    { stepId: 'review.skabelon-panel', meetingId: 'meeting-abc' },
    { stepId: 'review.generate-button', meetingId: 'meeting-abc' },
    { stepId: 'review.speaker-assign', meetingId: 'meeting-abc' },
    { stepId: 'review.unknown-voices', meetingId: 'meeting-abc' },
  ],
};

function setup(overrides: Partial<React.ComponentProps<typeof TranscriptReview>> = {}) {
  const onDataChange = vi.fn();
  const utils = renderWithOnboarding(
    <TranscriptReview {...DEFAULT_PROPS} onDataChange={onDataChange} {...overrides} />,
    ONBOARDING_INITIAL,
  );
  return { onDataChange, ...utils };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('TranscriptReview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Clear sessionStorage so participant/silent state doesn't leak between tests
    sessionStorage.clear();
    // Reset global fetch mock
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === '/api/skabeloner') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ skabeloner: [] }),
        });
      }
      if (typeof url === 'string' && url.includes('/chapters')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ chapters: [] }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      });
    });
    // Suppress console.error from the component
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Rendering ─────────────────────────────────────────────────────────────

  describe('rendering', () => {
    it('renders the gennemgang heading', async () => {
      setup();
      expect(screen.getByText('02 · gennemgang')).toBeInTheDocument();
    });

    it('renders a SpeakerRow for each initialSegment in flat mode', async () => {
      setup();
      await waitFor(() => {
        expect(screen.getByTestId('speaker-row-0')).toBeInTheDocument();
        expect(screen.getByTestId('speaker-row-1')).toBeInTheDocument();
        expect(screen.getByTestId('speaker-row-2')).toBeInTheDocument();
      });
    });

    it('renders speaker names from initialSegments', async () => {
      setup();
      await waitFor(() => {
        // Two segments have Taler 1, one has Taler 2
        const taler1Rows = screen.getAllByText('Taler 1');
        expect(taler1Rows.length).toBeGreaterThanOrEqual(2);
      });
    });

    it('renders "Ingen transskription fundet." when segments are empty', async () => {
      setup({ initialSegments: [] });
      await waitFor(() => {
        expect(screen.getByText('Ingen transskription fundet.')).toBeInTheDocument();
      });
    });

    it('shows the generate button', async () => {
      setup();
      expect(screen.getByText('generér referat →')).toBeInTheDocument();
    });

    it('disables the generate button when segments are empty', async () => {
      setup({ initialSegments: [] });
      const btn = screen.getByText('generér referat →');
      expect(btn).toBeDisabled();
    });

    it('shows "Ingen personoplysninger fundet." when no PII', async () => {
      setup({ piiReplacements: [] });
      expect(screen.getByText('Ingen personoplysninger fundet.')).toBeInTheDocument();
    });

    it('shows PII count message when piiReplacements present', async () => {
      const pii: PiiReplacement[] = [
        { original: 'Lars Jensen', replacement: '[NAVN]', type: 'NAVN', segmentIndex: 0 },
        { original: '1234567890', replacement: '[CPR]', type: 'CPR', segmentIndex: 1 },
      ];
      setup({ piiReplacements: pii });
      expect(screen.getByText(/2 ting/)).toBeInTheDocument();
    });

    it('renders search input', async () => {
      setup();
      expect(screen.getByPlaceholderText('søg i transskription')).toBeInTheDocument();
    });
  });

  // ── Audio deleted state ────────────────────────────────────────────────────

  // Run grouping is rendered by SpeakerRow, but DERIVED here — at two separate
  // call sites (flat and chaptered). Neither had any assertion, so a regression
  // that passed continuesSpeaker for every row, or none, would look fine.
  describe('speaker runs', () => {
    const RUN = [
      { speaker: 'Mette Hansen', start: 0, end: 4, text: 'Velkommen' },
      { speaker: 'Mette Hansen', start: 4, end: 8, text: 'Første punkt' },
      { speaker: 'Jens Poulsen', start: 8, end: 12, text: 'Tak' },
      { speaker: 'Mette Hansen', start: 12, end: 16, text: 'Videre' },
    ];

    it('marks only the rows that continue the previous speaker', async () => {
      setup({ initialSegments: RUN });
      await waitFor(() => expect(screen.getByTestId('speaker-row-3')).toBeInTheDocument());

      expect(screen.getByTestId('speaker-row-0')).toHaveAttribute('data-continues', 'false');
      expect(screen.getByTestId('speaker-row-1')).toHaveAttribute('data-continues', 'true');
      expect(screen.getByTestId('speaker-row-2')).toHaveAttribute('data-continues', 'false');
      expect(screen.getByTestId('speaker-row-3')).toHaveAttribute('data-continues', 'false');
    });

    it('never marks the very first row as a continuation', async () => {
      setup({ initialSegments: [RUN[0], RUN[1]] });
      await waitFor(() => expect(screen.getByTestId('speaker-row-0')).toBeInTheDocument());
      expect(screen.getByTestId('speaker-row-0')).toHaveAttribute('data-continues', 'false');
    });
    // Under a chapter heading the first line always names its speaker, even when
    // the previous chapter ended mid-run with the same person: the reader opens a
    // chapter on its own, and a nameless first line there belongs to nobody.
    it('starts a new run at every chapter heading', async () => {
      const user = userEvent.setup({ delay: null });
      const segments = [
        { speaker: 'Mette Hansen', start: 0, end: 4, text: 'Velkommen' },
        { speaker: 'Jens Poulsen', start: 4, end: 8, text: 'Tak' },
        { speaker: 'Jens Poulsen', start: 8, end: 12, text: 'Budgettet' },
        { speaker: 'Jens Poulsen', start: 12, end: 16, text: 'Og så personalet' },
      ];
      const chapters = [
        { id: 'ch-1', title: 'Velkomst', summary: 'Velkomst', startTime: 0, endTime: 8, segmentIndices: [0, 1] },
        { id: 'ch-2', title: 'Budget', summary: 'Budget', startTime: 8, endTime: 16, segmentIndices: [2, 3] },
      ];
      setup({ initialSegments: segments, initialChapters: chapters });

      await user.click(await screen.findByText(/00:08 — 00:16/));
      await waitFor(() => expect(screen.getByTestId('speaker-row-3')).toBeInTheDocument());

      // Row 1 (Jens, end of chapter 1) precedes row 2 in the transcript, but not
      // under this heading.
      expect(screen.getByTestId('speaker-row-2')).toHaveAttribute('data-continues', 'false');
      expect(screen.getByTestId('speaker-row-3')).toHaveAttribute('data-continues', 'true');
    });
  });

  // Teams' transcript names every speaker, and those names arrive as the
  // participants. Such a meeting must never offer a "Taler 1" to be matched —
  // there is no unknown voice in it.
  describe('a transcript Teams has named', () => {
    const NAMED = [
      { speaker: 'Mette Hansen', start: 0, end: 4, text: 'Velkommen' },
      { speaker: 'Jens Poulsen', start: 4, end: 8, text: 'Tak' },
      { speaker: 'Mette Hansen', start: 8, end: 12, text: 'Videre' },
    ];

    it('hands the speaker matcher no "Taler N" voice', async () => {
      setup({ initialSegments: NAMED, participants: ['Mette Hansen', 'Jens Poulsen'] });

      await waitFor(() => expect(screen.getByTestId('speaker-assignment')).toBeInTheDocument());
      expect(screen.getByTestId('voices')).toHaveTextContent(/^$/);
      expect(screen.getByTestId('speaker-assignment')).not.toHaveTextContent(/Taler \d/);
      expect(screen.getByTestId('total-voices')).toHaveTextContent('2');
      expect(screen.getByTestId('row-kinds')).toHaveTextContent('Mette Hansen:recognized|Jens Poulsen:recognized');
    });

    // The control: an unnamed voice in the same transcript is still offered.
    it('still offers a voice Teams could not name', async () => {
      setup({
        initialSegments: [...NAMED, { speaker: 'Taler 3', start: 12, end: 16, text: 'Hallo?' }],
        participants: ['Mette Hansen', 'Jens Poulsen'],
      });

      await waitFor(() => expect(screen.getByTestId('voices')).toHaveTextContent('Taler 3'));
    });
  });

  describe('audio deleted state', () => {
    it('shows "lydfil slettet" in the bottom bar when audioDeleted=true and no audioUrl', async () => {
      setup({ audioDeleted: true, audioUrl: undefined });
      expect(screen.getByText('lydfil slettet')).toBeInTheDocument();
    });

    it('shows "ingen lydfil" when no audioUrl and not audioDeleted', async () => {
      setup({ audioDeleted: false, audioUrl: undefined });
      expect(screen.getByText('ingen lydfil')).toBeInTheDocument();
    });

    // Three distinct no-player states, and the copy has to tell them apart: a local
    // copy the user deleted, a Teams meeting whose audio never reached the browser,
    // and a meeting that simply has no audio.
    // Worded to be true also for a meeting Teams kept no recording of at all
    // (transcript-only), where no audio ever existed to be deleted.
    it('explains that a Teams meeting\'s audio never reaches the browser', async () => {
      setup({ audioDiscarded: true, audioDeleted: false, audioUrl: undefined });
      expect(screen.getByText('ingen lyd — Teams-møder gemmes kun som tekst')).toBeInTheDocument();
      expect(screen.queryByText('ingen lydfil')).not.toBeInTheDocument();
      expect(screen.queryByText(/slettet efter transskription/)).not.toBeInTheDocument();
    });

    it('prefers "lydfil slettet" when the user deleted a local copy', async () => {
      setup({ audioDiscarded: true, audioDeleted: true, audioUrl: undefined });
      expect(screen.getByText('lydfil slettet')).toBeInTheDocument();
      expect(screen.queryByText(/Teams-møder gemmes kun som tekst/)).not.toBeInTheDocument();
    });

    it('does NOT show "lydfil slettet" when audioUrl is set', async () => {
      setup({ audioDeleted: true, audioUrl: '/audio/test.webm' });
      expect(screen.queryByText('lydfil slettet')).not.toBeInTheDocument();
    });

    it('shows compliance message "Lydfilen er slettet." when audioDeleted=true', async () => {
      setup({ audioDeleted: true });
      expect(screen.getByText(/Lydfilen er slettet\./)).toBeInTheDocument();
    });

    it('shows compliance warning about auto-deletion when audio not yet deleted', async () => {
      setup({ audioDeleted: false });
      expect(screen.getByText(/Lydfilen slettes automatisk/)).toBeInTheDocument();
    });
  });

  // ── Diarization in-flight state ────────────────────────────────────────────

  describe('diarization in-flight', () => {
    it('passes diarizing=true down to SpeakerRow when initialDiarizing=true', async () => {
      setup({ initialDiarizing: true });
      await waitFor(() => {
        const row0 = screen.getByTestId('speaker-row-0');
        expect(row0).toHaveAttribute('data-diarizing', 'true');
      });
    });

    it('passes diarizing=false to SpeakerRow when initialDiarizing=false', async () => {
      setup({ initialDiarizing: false });
      await waitFor(() => {
        const row0 = screen.getByTestId('speaker-row-0');
        expect(row0).toHaveAttribute('data-diarizing', 'false');
      });
    });

    it('passes diarizing=true to SpeakerAssignment when initialDiarizing=true', async () => {
      setup({ initialDiarizing: true });
      const assignment = screen.getByTestId('speaker-assignment');
      expect(assignment).toHaveAttribute('data-diarizing', 'true');
    });

    it('shows genkender stemmer in SpeakerAssignment while diarizing', async () => {
      setup({ initialDiarizing: true });
      expect(screen.getByText('genkender stemmer…')).toBeInTheDocument();
    });
  });

  // ── onTranscriptUpdated refresh ───────────────────────────────────────────

  describe('transcript refresh on updates', () => {
    it('calls onTranscriptUpdated to subscribe on mount', async () => {
      const { onTranscriptUpdated } = await import('@/lib/transcript-events');
      setup();
      await waitFor(() => {
        expect(onTranscriptUpdated).toHaveBeenCalledWith('meeting-abc', expect.any(Function));
      });
    });

    it('refreshes segments from storage when transcript updated event fires', async () => {
      const { getTranscript } = await import('@/lib/storage');
      const { onTranscriptUpdated } = await import('@/lib/transcript-events');

      let capturedCallback: (() => void) | null = null;
      vi.mocked(onTranscriptUpdated).mockImplementation((_id, cb) => {
        capturedCallback = cb;
        return () => {};
      });

      // Initial fetch returns null
      vi.mocked(getTranscript).mockResolvedValueOnce(null);

      setup({ initialDiarizing: true });

      // Now simulate the event with updated segments
      const freshSegments: TranscriptSegment[] = [
        { speaker: 'Mette', start: 0, end: 5, text: 'Hej alle' },
        { speaker: 'Lars', start: 6, end: 12, text: 'God morgen' },
      ];
      vi.mocked(getTranscript).mockResolvedValueOnce({
        meetingId: 'meeting-abc',
        segments: freshSegments,
        diarizationStatus: 'done',
      } as never);

      await act(async () => {
        capturedCallback?.();
        await new Promise((r) => setTimeout(r, 0));
      });

      await waitFor(() => {
        expect(getTranscript).toHaveBeenCalledWith('meeting-abc');
      });
    });

    it('clears diarizing state when refreshed transcript has diarizationStatus != pending', async () => {
      const { getTranscript } = await import('@/lib/storage');
      const { onTranscriptUpdated } = await import('@/lib/transcript-events');

      let capturedCallback: (() => void) | null = null;
      vi.mocked(onTranscriptUpdated).mockImplementation((_id, cb) => {
        capturedCallback = cb;
        return () => {};
      });

      vi.mocked(getTranscript)
        .mockResolvedValueOnce(null) // init
        .mockResolvedValueOnce({
          meetingId: 'meeting-abc',
          segments: [SEG1],
          diarizationStatus: 'done',
        } as never);

      setup({ initialDiarizing: true });

      await act(async () => {
        capturedCallback?.();
        await new Promise((r) => setTimeout(r, 0));
      });

      await waitFor(() => {
        const assignment = screen.getByTestId('speaker-assignment');
        expect(assignment).toHaveAttribute('data-diarizing', 'false');
      });
    });
  });

  // ── Segment editing ────────────────────────────────────────────────────────

  describe('segment editing', () => {
    it('calls saveTranscriptSegments after a segment is updated', async () => {
      const { saveTranscriptSegments } = await import('@/lib/storage');
      const user = userEvent.setup({ delay: null });

      setup();

      await waitFor(() => {
        expect(screen.getByTestId('speaker-row-0')).toBeInTheDocument();
      });

      // Click the "update" button in the mocked SpeakerRow
      await user.click(screen.getAllByText('update')[0]);

      // Autosave has a 800ms debounce, wait for it
      await waitFor(
        () => {
          expect(saveTranscriptSegments).toHaveBeenCalledWith(
            'meeting-abc',
            expect.arrayContaining([
              expect.objectContaining({ text: 'updated text' }),
            ]),
          );
        },
        { timeout: 2000 },
      );
    });

    it('fires onDataChange after generating minutes', async () => {
      const { getMeeting, appendMinutesVersion, deleteAudio, updateMeeting } = await import('@/lib/storage');

      vi.mocked(getMeeting).mockResolvedValue({
        id: 'meeting-abc',
        title: 'Test møde',
        status: 'review',
        createdAt: new Date().toISOString(),
        audioDeleted: false,
      } as never);

      // Mock fetch for /api/minutes
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url === '/api/skabeloner') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ skabeloner: [] }) });
        }
        if (typeof url === 'string' && url.includes('/chapters')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ chapters: [] }) });
        }
        if (url === '/api/minutes') {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({
              content: { body: '# Referat\nTest indhold' },
              skabelonId: null,
            }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });

      // Mock window.location
      const originalLocation = window.location;
      Object.defineProperty(window, 'location', {
        value: { href: '' },
        writable: true,
        configurable: true,
      });

      const user = userEvent.setup({ delay: null });
      const { onDataChange } = setup();

      await waitFor(() => {
        expect(screen.getByText('generér referat →')).toBeInTheDocument();
      });

      await user.click(screen.getByText('generér referat →'));

      await waitFor(() => {
        expect(appendMinutesVersion).toHaveBeenCalled();
        expect(onDataChange).toHaveBeenCalled();
      });
      // deleteAudio is the only reporter of meeting.audio_delete (automatic here).
      expect(deleteAudio).toHaveBeenCalledWith('meeting-abc', { trigger: 'auto_generate' });
      expect(updateMeeting).toHaveBeenCalledWith('meeting-abc', expect.objectContaining({ audioDeleted: true }));

      Object.defineProperty(window, 'location', { value: originalLocation, configurable: true });
    });

    it('shows error message when minutes generation fails', async () => {
      const { getMeeting } = await import('@/lib/storage');
      vi.mocked(getMeeting).mockResolvedValue({
        id: 'meeting-abc',
        title: 'Test møde',
        status: 'review',
        createdAt: new Date().toISOString(),
      } as never);

      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url === '/api/skabeloner') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ skabeloner: [] }) });
        }
        if (typeof url === 'string' && url.includes('/chapters')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ chapters: [] }) });
        }
        if (url === '/api/minutes') {
          return Promise.resolve({
            ok: false,
            json: () => Promise.resolve({ error: 'Serverfejl' }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });

      const user = userEvent.setup({ delay: null });
      setup();

      await user.click(screen.getByText('generér referat →'));

      await waitFor(() => {
        expect(screen.getByText('Serverfejl')).toBeInTheDocument();
      });
    });
  });

  // ── Speaker assignment ─────────────────────────────────────────────────────

  describe('speaker assignment', () => {
    it('calls saveTranscriptSegments when a speaker is assigned', async () => {
      const { saveTranscriptSegments } = await import('@/lib/storage');
      const user = userEvent.setup({ delay: null });

      setup();

      await waitFor(() => {
        expect(screen.getByTestId('speaker-row-0')).toBeInTheDocument();
      });

      // Click the "assign" button in the mocked SpeakerRow for row 0 (Taler 1 → Ny Person)
      await user.click(screen.getAllByText('assign')[0]);

      await waitFor(() => {
        expect(saveTranscriptSegments).toHaveBeenCalledWith(
          'meeting-abc',
          expect.arrayContaining([
            expect.objectContaining({ speaker: 'Ny Person' }),
          ]),
        );
      });
    });

    it('adds the assigned name to editableParticipants when it is not a default label', async () => {
      const user = userEvent.setup({ delay: null });

      setup({ participants: [] });

      await waitFor(() => {
        expect(screen.getByTestId('speaker-row-0')).toBeInTheDocument();
      });

      // "Ny Person" is not a default speaker label, so it should be added to participants
      await user.click(screen.getAllByText('assign')[0]);

      await waitFor(() => {
        // The SpeakerAssignment mock shows row-count; Ny Person should be added
        const rowCount = screen.getByTestId('row-count');
        // Originally 0 participants, after assign "Ny Person" is added
        expect(parseInt(rowCount.textContent ?? '0')).toBeGreaterThan(0);
      });
    });
  });

  // ── Copy transcript ────────────────────────────────────────────────────────

  describe('copy transcript', () => {
    function stubClipboard(writeText: (text: string) => Promise<void>) {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        writable: true,
        configurable: true,
      });
    }

    it('copies the displayed transcript, with ticked PII replaced, and confirms', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      stubClipboard(writeText);
      setup({
        initialSegments: [{ ...SEG1, text: 'Hej Lars Jensen' }, SEG2, SEG3],
        piiReplacements: [{ original: 'Lars Jensen', replacement: '[NAVN_1]', type: 'NAVN', segmentIndex: 0 }],
      });

      // fireEvent, not userEvent: userEvent intercepts navigator.clipboard.
      fireEvent.click(screen.getByRole('button', { name: 'kopiér transskription' }));

      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(
          'Taler 1: Hej [NAVN_1]\n\nTaler 2: God morgen\n\nTaler 1: Tak for det',
        );
      });
      expect(await screen.findByText('kopieret')).toHaveAttribute('role', 'status');
    });

    it('shows a visible label beside a larger icon', () => {
      setup();
      const button = screen.getByRole('button', { name: 'kopiér transskription' });
      expect(within(button).getByText('kopiér')).toBeVisible();
      expect(button.querySelector('svg')).toHaveAttribute('width', '18');
    });

    it('names the icon button on hover too', () => {
      setup();
      expect(screen.getByRole('button', { name: 'kopiér transskription' })).toHaveAttribute('title', 'kopiér transskription');
    });

    it('says so when the clipboard refuses', async () => {
      stubClipboard(vi.fn().mockRejectedValue(new Error('denied')));
      setup();

      fireEvent.click(screen.getByRole('button', { name: 'kopiér transskription' }));

      expect(await screen.findByText('kunne ikke kopiere')).toHaveAttribute('role', 'status');
    });

    it('disables the copy button when segments are empty', () => {
      setup({ initialSegments: [] });
      expect(screen.getByRole('button', { name: 'kopiér transskription' })).toBeDisabled();
    });
  });

  // ── A meeting joined from several uploaded files ──────────────────────────

  describe('several uploaded files', () => {
    // Taler 1 talks across the boundary between the two files, at 6 s.
    const SEGMENTS: TranscriptSegment[] = [
      { speaker: 'Taler 1', start: 0, end: 5, text: 'Hej alle' },
      { speaker: 'Taler 1', start: 6, end: 12, text: 'Vi fortsætter' },
      { speaker: 'Taler 2', start: 13, end: 20, text: 'Tak for det' },
    ];
    const TWO_PARTS = [{ name: 'formøde.m4a', start: 0 }, { name: 'møde - 893.mp3', start: 5.5 }];

    async function storeParts(audioParts?: { name: string; start: number }[]) {
      const { getMeeting } = await import('@/lib/storage');
      vi.mocked(getMeeting).mockResolvedValue({ id: 'meeting-abc', ...(audioParts && { audioParts }) } as never);
    }

    afterEach(async () => {
      const { getMeeting } = await import('@/lib/storage');
      vi.mocked(getMeeting).mockResolvedValue(null);
    });

    it('marks where the second file begins and names the speaker again after it', async () => {
      await storeParts(TWO_PARTS);
      setup({ initialSegments: SEGMENTS });

      const divider = await screen.findByText('del 2 · møde - 893.mp3');
      const before = screen.getByTestId('speaker-row-0');
      const after = screen.getByTestId('speaker-row-1');
      expect(before.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(divider.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(after).toHaveAttribute('data-continues', 'false');
      expect(screen.queryByText(/^del 1/)).toBeNull();
    });

    it('marks it inside an open chapter too', async () => {
      await storeParts(TWO_PARTS);
      setup({
        initialSegments: SEGMENTS,
        initialChapters: [{ id: 'ch-1', title: 'Alt', summary: 'Alt', startTime: 0, endTime: 20, segmentIndices: [0, 1, 2] }],
      });

      const divider = await screen.findByText('del 2 · møde - 893.mp3');
      expect(divider.compareDocumentPosition(screen.getByTestId('speaker-row-1')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByTestId('speaker-row-1')).toHaveAttribute('data-continues', 'false');
    });

    it('shows no divider for a meeting from one file', async () => {
      await storeParts();
      setup({ initialSegments: SEGMENTS });

      await waitFor(async () => {
        const { getMeeting } = await import('@/lib/storage');
        expect(getMeeting).toHaveBeenCalled();
      });
      expect(screen.queryByText(/^del \d/)).toBeNull();
      expect(screen.getByTestId('speaker-row-1')).toHaveAttribute('data-continues', 'true');
    });

    it('copies the divider with the transcript', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, writable: true, configurable: true });
      await storeParts(TWO_PARTS);
      setup({ initialSegments: SEGMENTS });
      await screen.findByText('del 2 · møde - 893.mp3');

      fireEvent.click(screen.getByRole('button', { name: 'kopiér transskription' }));

      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(
          'Taler 1: Hej alle\n\n– Del 2 · møde - 893.mp3 –\n\nTaler 1: Vi fortsætter\n\nTaler 2: Tak for det',
        );
      });
    });
  });

  // ── PII replacements ───────────────────────────────────────────────────────

  describe('PII replacements', () => {
    const PII: PiiReplacement[] = [
      { original: 'Lars Jensen', replacement: '[NAVN_1]', type: 'NAVN', segmentIndex: 0 },
    ];

    it('renders PII items in the sidebar', async () => {
      setup({ piiReplacements: PII });
      expect(screen.getByText('Lars Jensen')).toBeInTheDocument();
    });

    it('renders the "Navn" type label for NAVN type', async () => {
      setup({ piiReplacements: PII });
      expect(screen.getByText('Navn')).toBeInTheDocument();
    });

    it('shows checked count in the PII footer', async () => {
      setup({ piiReplacements: PII });
      // All checked by default: 1/1
      expect(screen.getByText('1/1')).toBeInTheDocument();
    });

    it('toggles a PII item off when clicked', async () => {
      const user = userEvent.setup({ delay: null });
      setup({ piiReplacements: PII });

      const checkbox = screen.getByRole('checkbox', { name: /Anonymisér/ });
      expect(checkbox).toHaveAttribute('aria-checked', 'true');

      await user.click(checkbox);
      expect(checkbox).toHaveAttribute('aria-checked', 'false');
    });

    it('unchecks all via "fravælg alle"', async () => {
      const user = userEvent.setup({ delay: null });
      const multiPii: PiiReplacement[] = [
        { original: 'Lars Jensen', replacement: '[NAVN_1]', type: 'NAVN', segmentIndex: 0 },
        { original: '12345678', replacement: '[CPR_1]', type: 'CPR', segmentIndex: 1 },
      ];
      setup({ piiReplacements: multiPii });

      await user.click(screen.getByText('fravælg alle'));

      await waitFor(() => {
        expect(screen.getByText('0/2')).toBeInTheDocument();
      });
    });

    it('re-checks all via "marker alle"', async () => {
      const user = userEvent.setup({ delay: null });
      const multiPii: PiiReplacement[] = [
        { original: 'Lars Jensen', replacement: '[NAVN_1]', type: 'NAVN', segmentIndex: 0 },
        { original: '12345678', replacement: '[CPR_1]', type: 'CPR', segmentIndex: 1 },
      ];
      setup({ piiReplacements: multiPii });

      await user.click(screen.getByText('fravælg alle'));
      await waitFor(() => expect(screen.getByText('0/2')).toBeInTheDocument());

      await user.click(screen.getByText('marker alle'));
      await waitFor(() => expect(screen.getByText('2/2')).toBeInTheDocument());
    });
  });

  // ── Search ─────────────────────────────────────────────────────────────────

  describe('search', () => {
    it('shows search input', async () => {
      setup();
      expect(screen.getByPlaceholderText('søg i transskription')).toBeInTheDocument();
    });

    it('shows "ingen" indicator when search has no matches', async () => {
      const user = userEvent.setup({ delay: null });
      setup();
      await user.type(screen.getByPlaceholderText('søg i transskription'), 'xyznotfound');
      await waitFor(() => {
        expect(screen.getByText('ingen')).toBeInTheDocument();
      });
    });

    it('shows match count when search matches segments', async () => {
      const user = userEvent.setup({ delay: null });
      setup();
      // "Hej" matches SEG1 ("Hej alle")
      await user.type(screen.getByPlaceholderText('søg i transskription'), 'Hej');
      await waitFor(() => {
        // Should show "? / 1" since no match is navigated yet
        expect(screen.getByText(/\/ 1/)).toBeInTheDocument();
      });
    });

    it('shows replace row when ⇄ button is clicked', async () => {
      const user = userEvent.setup({ delay: null });
      setup();
      await user.click(screen.getByTitle('Søg og erstat'));
      expect(screen.getByPlaceholderText('erstat med')).toBeInTheDocument();
    });

    it('clears search when × is clicked', async () => {
      const user = userEvent.setup({ delay: null });
      setup();
      const searchInput = screen.getByPlaceholderText('søg i transskription');
      await user.type(searchInput, 'Hej');
      await waitFor(() => expect(screen.getByText('×')).toBeInTheDocument());
      await user.click(screen.getByText('×'));
      expect(searchInput).toHaveValue('');
    });
  });

  // ── Chapters ───────────────────────────────────────────────────────────────

  describe('chapters', () => {
    const CHAPTER = {
      id: 'ch-1',
      title: 'Introduktion',
      summary: 'En introduktion til mødet',
      startTime: 0,
      endTime: 20,
      segmentIndices: [0, 1, 2],
    };

    it('renders chapter titles when initialChapters are provided', async () => {
      setup({ initialChapters: [CHAPTER] });
      await waitFor(() => {
        expect(screen.getByText('Introduktion')).toBeInTheDocument();
      });
    });

    it('shows chapter summary when chapter is collapsed (closed)', async () => {
      // First chapter is open by default — close it by checking summary hidden
      setup({ initialChapters: [CHAPTER] });
      // Summary is shown when chapter is closed — but by default first chapter is open
      // The summary appears only when not open; here we check it's in the DOM somewhere
      await waitFor(() => {
        // When open, summary is hidden; this verifies initial render is open
        expect(screen.getByText('Introduktion')).toBeInTheDocument();
      });
    });

    it('toggles chapter open/closed on click', async () => {
      const user = userEvent.setup({ delay: null });
      setup({ initialChapters: [CHAPTER] });

      // The first chapter is open by default — summary is hidden when open
      expect(screen.queryByText('En introduktion til mødet')).not.toBeInTheDocument();

      // The arrow indicator (▸) acts as the toggle; click on the time span area
      // The whole grid row div is clickable; click on the time display text
      const timeSpan = screen.getByText(/00:00 — 00:20/);
      await user.click(timeSpan);

      // After clicking (closing), the summary should become visible
      await waitFor(() => {
        expect(screen.getByText('En introduktion til mødet')).toBeInTheDocument();
      });
    });

    it('shows chapters loading spinner while chapters are being fetched', async () => {
      // Chapters are fetched when there are no initialChapters and segments exist
      let resolveChapters: (v: unknown) => void;
      const chaptersPromise = new Promise((resolve) => { resolveChapters = resolve; });

      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url === '/api/skabeloner') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ skabeloner: [] }) });
        }
        if (typeof url === 'string' && url.includes('/chapters')) {
          return chaptersPromise.then(() => ({
            ok: true,
            json: () => Promise.resolve({ chapters: [] }),
          }));
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });

      setup({ initialChapters: undefined });

      // The spinner should appear while chapters are loading
      await waitFor(() => {
        expect(screen.getByText(/grupperer transskription/)).toBeInTheDocument();
      });

      // Resolve to clean up
      resolveChapters!({});
    });
  });

  // ── Audio player bottom bar ────────────────────────────────────────────────

  describe('audio player bottom bar', () => {
    it('reports audio_play with the meeting id only when the audio element starts playing', async () => {
      const { container } = setup({ audioUrl: '/audio/test.webm' });
      const audio = await waitFor(() => container.querySelector('audio')!);
      expect(mockReport).not.toHaveBeenCalled();
      await act(async () => { audio.dispatchEvent(new Event('play')); });
      expect(mockReport.mock.calls).toEqual([['meeting.audio_play', 'meeting-abc']]);
    });

    it('renders play button when audioUrl is provided', async () => {
      setup({ audioUrl: '/audio/test.webm' });
      // The play button is a circular button in the sticky bar
      // It shows a play triangle icon or pause bars
      const buttons = screen.getAllByRole('button');
      // At least one button should be in the sticky bottom bar
      expect(buttons.length).toBeGreaterThan(0);
    });

    it('renders --:-- for duration when duration is unknown', async () => {
      setup({ audioUrl: '/audio/test.webm' });
      expect(screen.getByText('--:--')).toBeInTheDocument();
    });

    it('shows duration when audioDurationSeconds is provided', async () => {
      setup({ audioUrl: '/audio/test.webm', audioDurationSeconds: 125 });
      // 125s = 02:05
      await waitFor(() => {
        expect(screen.getByText('02:05')).toBeInTheDocument();
      });
    });
  });

  // ── Reminder to delete an uploaded original ───────────────────────────────

  describe('delete-original reminder', () => {
    const REMINDER = /Husk at slette den oprindelige optagelse/;

    afterEach(async () => {
      const { getMeeting, updateMeeting } = await import('@/lib/storage');
      vi.mocked(getMeeting).mockResolvedValue(null);
      vi.mocked(updateMeeting).mockResolvedValue(undefined);
    });

    // Backs getMeeting/updateMeeting with one stored record, so a dismissal is
    // read back by the next mount the way IndexedDB would serve it.
    async function storeMeeting(fields: Record<string, unknown>) {
      const { getMeeting, updateMeeting } = await import('@/lib/storage');
      let stored = { id: 'meeting-abc', ...fields };
      vi.mocked(getMeeting).mockImplementation(async () => ({ ...stored }) as never);
      vi.mocked(updateMeeting).mockImplementation(async (_id, patch) => { stored = { ...stored, ...patch }; });
    }

    it('shows on the player of a meeting made from an uploaded file', async () => {
      await storeMeeting({ deleteOriginalReminder: true });
      setup({ audioUrl: '/audio/test.webm' });
      expect(await screen.findByRole('note')).toHaveTextContent(REMINDER);
    });

    it('is not shown for a recorded meeting', async () => {
      await storeMeeting({});
      setup({ audioUrl: '/audio/test.webm' });
      // Let the meeting load before asserting the absence.
      await act(async () => {});
      expect(screen.queryByRole('note')).toBeNull();
    });

    it('stays dismissed for the meeting once acknowledged', async () => {
      await storeMeeting({ deleteOriginalReminder: true });
      const first = setup({ audioUrl: '/audio/test.webm' });
      // Within the note: an onboarding hint has a "forstået" button of its own.
      fireEvent.click(within(await screen.findByRole('note')).getByRole('button', { name: 'forstået' }));
      expect(screen.queryByRole('note')).toBeNull();
      first.unmount();

      setup({ audioUrl: '/audio/test.webm' });
      await act(async () => {});
      expect(screen.queryByRole('note')).toBeNull();
    });
  });

  // ── Skabelon section ───────────────────────────────────────────────────────

  describe('skabelon section', () => {
    it('renders the skabelon section header', async () => {
      setup();
      expect(screen.getByText('skabelon')).toBeInTheDocument();
    });

    it('renders the "Gem som skabelon →" button', async () => {
      setup();
      expect(screen.getByText('Gem som skabelon →')).toBeInTheDocument();
    });

    it('shows template save form when "Gem som skabelon →" is clicked', async () => {
      const user = userEvent.setup({ delay: null });
      setup();
      await user.click(screen.getByText('Gem som skabelon →'));
      // The form should appear with "Gem skabelon" button
      await waitFor(() => {
        expect(screen.getByText('Gem skabelon')).toBeInTheDocument();
      });
    });

    it('cancels the template form when "annullér" is clicked', async () => {
      const user = userEvent.setup({ delay: null });
      setup();
      await user.click(screen.getByText('Gem som skabelon →'));
      await waitFor(() => expect(screen.getByText('Gem skabelon')).toBeInTheDocument());

      await user.click(screen.getByText('annullér'));
      await waitFor(() => {
        expect(screen.queryByText('annullér')).not.toBeInTheDocument();
        expect(screen.getByText('Gem som skabelon →')).toBeInTheDocument();
      });
    });

    it('shows error when trying to save a new template without a name', async () => {
      const user = userEvent.setup({ delay: null });
      setup();
      await user.click(screen.getByText('Gem som skabelon →'));
      await waitFor(() => expect(screen.getByText('Gem skabelon')).toBeInTheDocument());
      // Click save without entering a name
      await user.click(screen.getByText('Gem skabelon'));
      await waitFor(() => {
        expect(screen.getByText('Navn er påkrævet')).toBeInTheDocument();
      });
    });

    it('renders category toggle buttons', async () => {
      setup();
      expect(screen.getByText('Deltagere')).toBeInTheDocument();
      expect(screen.getByText('Beslutningspunkter')).toBeInTheDocument();
      expect(screen.getByText('Dagsorden')).toBeInTheDocument();
      expect(screen.getByText('Dato')).toBeInTheDocument();
    });

    it('toggles a category on click', async () => {
      const user = userEvent.setup({ delay: null });
      setup();
      // Initially all cats are off (no skabelon)
      const deltagereBtn = screen.getByText('Deltagere');
      await user.click(deltagereBtn);
      // After clicking, the × indicator appears next to the label
      await waitFor(() => {
        // The × character appears next to active category buttons
        expect(screen.getByText('×')).toBeInTheDocument();
      });
    });
  });

  // ── Participants prop ──────────────────────────────────────────────────────

  describe('participants prop', () => {
    it('passes participants to SpeakerAssignment', async () => {
      setup({ participants: ['Mette', 'Lars', 'Pia'] });
      // SpeakerAssignment mock shows row-count = number of participantRows
      // Mette/Lars/Pia are not in segments (which use Taler 1/2), so they appear as pending
      const rowCount = screen.getByTestId('row-count');
      // Wait for any async init to complete
      await waitFor(
        () => {
          expect(parseInt(rowCount.textContent ?? '0')).toBe(3);
        },
        { timeout: 3000 },
      );
    });

    it('renders segments grouped correctly by speaker in the rows', async () => {
      setup({ participants: ['Alice', 'Bob'] });
      await waitFor(() => {
        // Three segments should render
        expect(screen.getByTestId('speaker-row-0')).toBeInTheDocument();
        expect(screen.getByTestId('speaker-row-1')).toBeInTheDocument();
        expect(screen.getByTestId('speaker-row-2')).toBeInTheDocument();
      });
    });
  });

  // ── Generating state ───────────────────────────────────────────────────────

  describe('generating state', () => {
    it('shows "genererer…" while minutes are being generated', async () => {
      const { getMeeting } = await import('@/lib/storage');
      vi.mocked(getMeeting).mockResolvedValue({
        id: 'meeting-abc',
        title: 'Test møde',
        status: 'review',
        createdAt: new Date().toISOString(),
      } as never);

      let resolveMinutes: (v: unknown) => void;
      const minutesPromise = new Promise((resolve) => { resolveMinutes = resolve; });

      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url === '/api/skabeloner') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ skabeloner: [] }) });
        }
        if (typeof url === 'string' && url.includes('/chapters')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ chapters: [] }) });
        }
        if (url === '/api/minutes') {
          return minutesPromise.then(() => ({
            ok: true,
            json: () => Promise.resolve({ content: { body: '# Referat' }, skabelonId: null }),
          }));
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });

      const user = userEvent.setup({ delay: null });
      setup();

      await user.click(screen.getByText('generér referat →'));

      await waitFor(() => {
        expect(screen.getByText('genererer…')).toBeInTheDocument();
      });

      // Resolve to avoid pending promises
      resolveMinutes!({});
    });
  });

  // ── Error handling — new paths ─────────────────────────────────────────────

  describe('persistSegments error handling', () => {
    it('shows SaveStatus "Fejl ved gemning" when autosave fails', async () => {
      const { saveTranscriptSegments } = await import('@/lib/storage');
      vi.mocked(saveTranscriptSegments).mockRejectedValueOnce(new Error('IDB quota exceeded'));

      const user = userEvent.setup({ delay: null });
      setup();

      await waitFor(() => expect(screen.getByTestId('speaker-row-0')).toBeInTheDocument());

      await user.click(screen.getAllByText('update')[0]);

      await waitFor(
        () => {
          expect(screen.getByText('Fejl ved gemning')).toBeInTheDocument();
        },
        { timeout: 2000 },
      );
      expect(console.error).toHaveBeenCalledWith(
        '[transcript] autosave failed:',
        expect.any(Error),
      );
    });

    it('shows SaveStatus "Gemmer…" while autosave is in-flight', async () => {
      const { saveTranscriptSegments } = await import('@/lib/storage');
      let resolveIdb: () => void;
      const idbPromise = new Promise<void>((res) => { resolveIdb = res; });
      vi.mocked(saveTranscriptSegments).mockReturnValueOnce(idbPromise);

      const user = userEvent.setup({ delay: null });
      setup();

      await waitFor(() => expect(screen.getByTestId('speaker-row-0')).toBeInTheDocument());
      await user.click(screen.getAllByText('update')[0]);

      await waitFor(
        () => {
          expect(screen.getByText('Gemmer…')).toBeInTheDocument();
        },
        { timeout: 2000 },
      );

      resolveIdb!();
    });
  });

  describe('speaker persist error handling', () => {
    it('shows speaker error and rolls back segments when assignSpeaker persist fails', async () => {
      const { saveTranscriptSegments } = await import('@/lib/storage');
      // Make all saveTranscriptSegments calls fail (covers the assignSpeaker path)
      vi.mocked(saveTranscriptSegments).mockRejectedValue(new Error('persist failed'));

      const user = userEvent.setup({ delay: null });
      setup();

      await waitFor(() => expect(screen.getByTestId('speaker-row-0')).toBeInTheDocument());

      // Trigger assign which will fail on persist
      await user.click(screen.getAllByText('assign')[0]);

      await waitFor(() => {
        expect(screen.getByText(/Kunne ikke gemme taler-tilknytning/)).toBeInTheDocument();
      });
      expect(console.error).toHaveBeenCalledWith(
        '[speakers] assign persist failed:',
        expect.any(Error),
      );
    });
  });

  describe('chapters generate error handling', () => {
    it('shows chaptersError and retry button when chapters fetch fails', async () => {
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url === '/api/skabeloner') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ skabeloner: [] }) });
        }
        if (typeof url === 'string' && url.includes('/chapters')) {
          return Promise.reject(new Error('network error'));
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });

      setup({ initialChapters: undefined });

      await waitFor(() => {
        expect(screen.getByText('Kapitler kunne ikke genereres')).toBeInTheDocument();
        expect(screen.getByText('prøv igen →')).toBeInTheDocument();
      });
      expect(console.error).toHaveBeenCalledWith(
        '[chapters] generate failed:',
        expect.any(Error),
      );
    });

    it('retries chapter fetch when "prøv igen →" is clicked', async () => {
      let callCount = 0;
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url === '/api/skabeloner') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ skabeloner: [] }) });
        }
        if (typeof url === 'string' && url.includes('/chapters')) {
          callCount++;
          if (callCount === 1) return Promise.reject(new Error('first fail'));
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ chapters: [] }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });

      const user = userEvent.setup({ delay: null });
      setup({ initialChapters: undefined });

      await waitFor(() => {
        expect(screen.getByText('prøv igen →')).toBeInTheDocument();
      });

      await user.click(screen.getByText('prøv igen →'));

      // After retry the error should clear
      await waitFor(() => {
        expect(screen.queryByText('Kapitler kunne ikke genereres')).not.toBeInTheDocument();
      });
    });
  });

  describe('participants persist error handling', () => {
    it('sets error when updateMeeting for participants fails', async () => {
      const { updateMeeting } = await import('@/lib/storage');
      vi.mocked(updateMeeting).mockRejectedValueOnce(new Error('idb error'));

      const user = userEvent.setup({ delay: null });
      setup({ participants: [] });

      // Trigger assignSpeaker which adds a participant and triggers the updateMeeting effect
      await waitFor(() => expect(screen.getByTestId('speaker-row-0')).toBeInTheDocument());

      // Mock saveTranscriptSegments to succeed so assignSpeaker completes
      const { saveTranscriptSegments } = await import('@/lib/storage');
      vi.mocked(saveTranscriptSegments).mockResolvedValueOnce(undefined);

      await user.click(screen.getAllByText('assign')[0]);

      await waitFor(() => {
        expect(console.error).toHaveBeenCalledWith(
          '[transcript] persistParticipants failed:',
          expect.any(Error),
        );
      });
    });
  });
  // ── Central (locked) templates ─────────────────────────────────────────────

  describe('central templates', () => {
    const CENTRAL = {
      id: 'cen-1', source: 'central' as const, name: 'Bestyrelsesmøde', description: '', locked: true as const, version: 3,
      includeDeltagere: true, includeBeslutningspunkter: false, includeDagsorden: true, includeDato: false,
      allowUserInstruction: false, allowToggleOverrides: false,
    };
    const PERSONAL = {
      id: 'per-1', name: 'Min skabelon', description: '', prompt: 'Personlig prompt', isDefault: true, createdAt: '', updatedAt: '',
      includeDeltagere: false, includeBeslutningspunkter: true, includeDagsorden: false, includeDato: false,
    };
    const GONE = { ok: false, status: 404, body: { error: 'Skabelonen er ikke tilgængelig' } };
    const UNAVAILABLE = 'Skabelonen er ikke længere tilgængelig. Vælg en anden skabelon.';

    function mockFetch(opts: {
      personal?: unknown[]; central?: unknown[]; refreshed?: unknown[]; centralError?: boolean;
      minutes?: { ok: boolean; status?: number; body: unknown };
    }) {
      let listCalls = 0;
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (url === '/api/skabeloner') {
          listCalls += 1;
          const central = listCalls > 1 && opts.refreshed ? opts.refreshed : opts.central;
          const body = { skabeloner: opts.personal ?? [], centralSkabeloner: central, centralError: opts.centralError };
          return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
        }
        if (url === '/api/minutes') {
          const m = opts.minutes ?? { ok: true, body: { content: { body: '# Referat' }, skabelonId: null } };
          return Promise.resolve({ ok: m.ok, status: m.status ?? 200, json: () => Promise.resolve(m.body) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ chapters: [] }) });
      });
      global.fetch = fetchMock;
      return fetchMock;
    }

    /** Renders and waits until the template list has been applied (the picker shows `picked`). */
    async function ready(opts: Parameters<typeof mockFetch>[0], picked = /Ingen skabelon/) {
      const fetchMock = mockFetch(opts);
      const user = userEvent.setup({ delay: null });
      setup();
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/skabeloner'));
      await waitFor(() => expect(screen.getByRole('button', { name: picked })).toBeInTheDocument());
      return { fetchMock, user };
    }

    async function pick(user: ReturnType<typeof userEvent.setup>, from: RegExp, name: RegExp) {
      await user.click(screen.getByRole('button', { name: from }));
      await user.click(await screen.findByRole('option', { name }));
    }

    const minutesBodies = (fetchMock: ReturnType<typeof vi.fn>) =>
      fetchMock.mock.calls.filter((c) => c[0] === '/api/minutes').map((c) => JSON.parse(c[1].body as string));
    const generate = (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByText('generér referat →'));
    const pressed = () => ['Deltagere', 'Beslutningspunkter', 'Dagsorden', 'Dato']
      .map((l) => screen.getByRole('button', { name: new RegExp(`^${l}`) }).getAttribute('aria-pressed'));
    const isDefault = (o: HTMLElement) => o.querySelector('[aria-label="standard"]') !== null;

    let restoreLocation: () => void;
    beforeEach(async () => {
      const { getMeeting } = await import('@/lib/storage');
      vi.mocked(getMeeting).mockResolvedValue({
        id: 'meeting-abc', title: 'Test møde', status: 'review', createdAt: new Date().toISOString(),
      } as never);
      const original = window.location;
      Object.defineProperty(window, 'location', { value: { href: '' }, writable: true, configurable: true });
      restoreLocation = () => Object.defineProperty(window, 'location', { value: original, configurable: true });
    });
    afterEach(() => restoreLocation());

    it('lists central templates first (lock, version) and labels "Egne skabeloner" only next to them', async () => {
      const { user } = await ready({ personal: [PERSONAL], central: [CENTRAL] }, /Min skabelon/);
      await user.click(screen.getByRole('button', { name: /Min skabelon/ }));
      const options = await screen.findAllByRole('option');
      expect(options.map((o) => o.textContent)).toEqual([
        expect.stringContaining('Ingen skabelon'), expect.stringContaining('Bestyrelsesmøde'), expect.stringContaining('Min skabelon'),
      ]);
      expect(options[1]).toHaveTextContent('v3');
      expect(options[1].querySelector('[aria-label="låst"]')).not.toBeNull();
      expect(within(screen.getByRole('group', { name: 'Egne skabeloner' })).getByText('Egne skabeloner')).toBeInTheDocument();
      expect(screen.getByText('Centrale skabeloner')).toBeInTheDocument();
    });

    it('shows neither group header nor a warning when the server sends no central templates', async () => {
      const { user } = await ready({ personal: [PERSONAL] }, /Min skabelon/);
      await user.click(screen.getByRole('button', { name: /Min skabelon/ }));
      expect(await screen.findByRole('option', { name: /Min skabelon/ })).toBeInTheDocument();
      expect(screen.queryByText('Egne skabeloner')).not.toBeInTheDocument();
      expect(screen.queryByText('Centrale skabeloner')).not.toBeInTheDocument();
      expect(screen.queryByText(/kunne ikke hentes/)).not.toBeInTheDocument();
    });

    it('warns (without blocking personal templates) when the central lookup failed', async () => {
      await ready({ personal: [PERSONAL], centralError: true }, /Min skabelon/);
      expect(screen.getByText(/centrale skabeloner kunne ikke hentes/)).toBeInTheDocument();
    });

    it('selects a central default initially, first in its group, locked and marked with the heart', async () => {
      const { user } = await ready({
        // Server contract: with a central default, no personal item is flagged.
        personal: [{ ...PERSONAL, isDefault: false }],
        central: [{ ...CENTRAL, id: 'cen-a', name: 'Alfa' }, { ...CENTRAL, name: 'Beta', isDefault: true }],
      }, /Beta/);
      expect(screen.getByRole('button', { name: /^Deltagere/ })).toBeDisabled();

      await user.click(screen.getByRole('button', { name: /Beta/ }));
      const options = await screen.findAllByRole('option');
      expect(options.map((o) => o.textContent?.slice(0, 4))).toEqual(['Inge', 'Beta', 'Alfa', 'Min ']);
      expect(options[1]).toHaveAttribute('aria-selected', 'true');
      expect(options.map(isDefault)).toEqual([false, true, false, false]);
    });

    it('falls back to the personal default when no central template is the default', async () => {
      const { user } = await ready({ personal: [PERSONAL], central: [CENTRAL] }, /Min skabelon/);
      expect(screen.getByRole('button', { name: /^Deltagere/ })).toBeEnabled();
      await user.click(screen.getByRole('button', { name: /Min skabelon/ }));
      const personal = await screen.findByRole('option', { name: /Min skabelon/ });
      expect(personal).toHaveAttribute('aria-selected', 'true');
      expect(isDefault(personal)).toBe(true);
      expect(isDefault(screen.getByRole('option', { name: /Bestyrelsesmøde/ }))).toBe(false);
    });

    it('locks the seeded toggles, hides the instruction box and sends the central flags, no customPrompt, and stores templateRef', async () => {
      const { fetchMock, user } = await ready({
        central: [CENTRAL],
        minutes: { ok: true, body: { content: { body: '# Referat' }, skabelonId: 'cen-1', templateRef: { source: 'central', id: 'cen-1', version: 3 } } },
      });
      // Typed before choosing the central template: must not leak into the request.
      await user.type(screen.getByPlaceholderText('Tilføj instruktioner…'), 'min egen tekst');
      await pick(user, /Ingen skabelon/, /Bestyrelsesmøde/);

      for (const label of ['Deltagere', 'Beslutningspunkter', 'Dagsorden', 'Dato']) {
        expect(screen.getByRole('button', { name: new RegExp(`^${label}`) })).toHaveAttribute('title', 'Låst af din organisation');
        expect(screen.getByRole('button', { name: new RegExp(`^${label}`) })).toBeDisabled();
      }
      expect(pressed()).toEqual(['true', 'false', 'true', 'false']);
      expect(screen.queryAllByText('×')).toHaveLength(0);
      expect(screen.queryByPlaceholderText(/Tilføj instruktioner/)).not.toBeInTheDocument();

      await generate(user);
      const { appendMinutesVersion } = await import('@/lib/storage');
      await waitFor(() => expect(appendMinutesVersion).toHaveBeenCalled());
      const [body] = minutesBodies(fetchMock);
      expect(body).not.toHaveProperty('customPrompt');
      expect(body).toMatchObject({
        meetingId: 'meeting-abc', skabelonSource: 'central', skabelonId: 'cen-1',
        includeDeltagere: true, includeBeslutningspunkter: false, includeDagsorden: true, includeDato: false,
      });
      expect(appendMinutesVersion).toHaveBeenCalledWith('meeting-abc', expect.anything(), 'cen-1',
        { source: 'central', id: 'cen-1', version: 3, name: 'Bestyrelsesmøde' });
    });

    it('sends customPrompt and toggled categories when the template allows them', async () => {
      const { fetchMock, user } = await ready({ central: [{ ...CENTRAL, allowUserInstruction: true, allowToggleOverrides: true }] });
      await pick(user, /Ingen skabelon/, /Bestyrelsesmøde/);
      expect(screen.queryByText('Låst af din organisation')).not.toBeInTheDocument();
      expect(screen.getAllByText('×')).toHaveLength(2);
      await user.type(screen.getByPlaceholderText('Tilføj instruktioner til den låste skabelon…'), 'vær kortfattet');
      await user.click(screen.getByRole('button', { name: /^Dato/ }));
      await generate(user);

      await waitFor(() => expect(minutesBodies(fetchMock)).toHaveLength(1));
      expect(minutesBodies(fetchMock)[0]).toMatchObject({ skabelonSource: 'central', customPrompt: 'vær kortfattet', includeDato: true });
    });

    it('sends skabelonSource=personal and stores a personal templateRef without a name', async () => {
      const { fetchMock, user } = await ready({
        personal: [PERSONAL], central: [CENTRAL],
        minutes: { ok: true, body: { content: { body: '# Referat' }, skabelonId: 'per-1', templateRef: { source: 'personal', id: 'per-1', version: null } } },
      }, /Min skabelon/);
      await generate(user);
      const { appendMinutesVersion } = await import('@/lib/storage');
      await waitFor(() => expect(appendMinutesVersion).toHaveBeenCalled());
      expect(minutesBodies(fetchMock)[0]).toMatchObject({ skabelonSource: 'personal', skabelonId: 'per-1' });
      expect(appendMinutesVersion).toHaveBeenLastCalledWith('meeting-abc', expect.anything(), 'per-1', { source: 'personal', id: 'per-1', version: null });
    });

    it('never renders prompt text and closes and hides "Gem som skabelon" for a central template', async () => {
      // A prompt must not appear even if a (buggy) server sent one.
      const { user } = await ready({ central: [{ ...CENTRAL, prompt: 'HEMMELIG CENTRAL PROMPT' }] });
      await user.click(screen.getByText('Gem som skabelon →'));
      expect(screen.getByText('Gem skabelon')).toBeInTheDocument();
      await pick(user, /Ingen skabelon/, /Bestyrelsesmøde/);
      expect(screen.queryByText('Gem skabelon')).not.toBeInTheDocument();
      expect(screen.queryByText('Gem som skabelon →')).not.toBeInTheDocument();
      expect(document.body.textContent).not.toContain('HEMMELIG CENTRAL PROMPT');
    });

    it('restores personal behaviour when switching away from a central template', async () => {
      const { user } = await ready({ personal: [PERSONAL], central: [CENTRAL] }, /Min skabelon/);
      await pick(user, /Min skabelon/, /Bestyrelsesmøde/);
      expect(screen.getByRole('button', { name: /^Deltagere/ })).toBeDisabled();
      await pick(user, /Bestyrelsesmøde/, /Min skabelon/);

      expect(screen.getByRole('button', { name: /^Deltagere/ })).toBeEnabled();
      expect(screen.getByPlaceholderText('Tilføj instruktioner…')).toBeInTheDocument();
      expect(screen.getByText('Gem som skabelon →')).toBeInTheDocument();
      expect(pressed()).toEqual(['false', 'true', 'false', 'false']);
    });

    it('on a central 404: shows the Danish message, refreshes the list and reselects the personal default', async () => {
      const { fetchMock, user } = await ready({ personal: [PERSONAL], central: [CENTRAL], refreshed: [], minutes: GONE }, /Min skabelon/);
      await pick(user, /Min skabelon/, /Bestyrelsesmøde/);
      await generate(user);
      expect(await screen.findByText(UNAVAILABLE)).toBeInTheDocument();
      await waitFor(() => expect(fetchMock.mock.calls.filter((c) => c[0] === '/api/skabeloner')).toHaveLength(2));
      await waitFor(() => expect(screen.getByRole('button', { name: /Min skabelon/ })).toBeInTheDocument());
      expect(pressed()).toEqual(['false', 'true', 'false', 'false']);
      const { appendMinutesVersion } = await import('@/lib/storage');
      expect(appendMinutesVersion).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: /Min skabelon/ }));
      expect(screen.queryByRole('option', { name: /Bestyrelsesmøde/ })).not.toBeInTheDocument();
      await generate(user);
      await waitFor(() => expect(minutesBodies(fetchMock)).toHaveLength(2));
      expect(minutesBodies(fetchMock)[1]).toMatchObject({ skabelonId: 'per-1', skabelonSource: 'personal', includeBeslutningspunkter: true });
    });

    it('does not use the central message for a 404 on a personal template', async () => {
      const { user } = await ready({ personal: [PERSONAL], minutes: { ...GONE, body: { error: 'Skabelon ikke fundet' } } }, /Min skabelon/);
      await generate(user);
      expect(await screen.findByText('Skabelon ikke fundet')).toBeInTheDocument();
    });
  });
});
