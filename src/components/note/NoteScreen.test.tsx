// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';
import { setStorageUserId } from '@/lib/storage/scope';
import { createNote, getNote, listNotes, saveNoteText, saveNoteTitle } from '@/lib/storage/notes';

const push = vi.fn();
const replace = vi.fn();
// Next hands out one router object for the page's lifetime.
const router = { push, replace };
vi.mock('next/navigation', () => ({ useRouter: () => router }));

const downloadExport = vi.hoisted(() => vi.fn());
vi.mock('@/lib/export-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/export-client')>()),
  downloadExport,
}));

// The test plays the VAD's part by calling the speech-end callback the screen handed it.
const vad = vi.hoisted(() => ({ start: vi.fn(), destroy: vi.fn() }));
vi.mock('@ricky0123/vad-web', () => ({ MicVAD: { new: vi.fn(async () => vad) } }));

import { MicVAD } from '@ricky0123/vad-web';
import { NoteScreen } from './NoteScreen';

// Hands over everything recorded as one chunk when stopped.
class FakeMediaRecorder {
  static isTypeSupported = () => true;
  mimeType = 'audio/webm';
  state = 'inactive';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['lyd'], { type: 'audio/webm' }) });
    this.onstop?.();
  }
}

// The transcribe-batches route's NDJSON reply for one finished take.
function transcribed(text: string) {
  const line = JSON.stringify({ type: 'done', segments: [{ speaker: 'Taler 1', start: 0, end: 2, text }], failedSeconds: 0 });
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(line + '\n'));
      c.close();
    },
  });
  return { ok: true, status: 200, body } as unknown as Response;
}

const fetchMock = vi.fn();
const getUserMedia = vi.fn();

beforeEach(() => {
  setStorageUserId(crypto.randomUUID());
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  getUserMedia.mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function noteWith(text: string) {
  const note = await createNote();
  await saveNoteText(note.id, text);
  return note.id;
}

const textField = () => screen.getByRole('textbox', { name: 'Notens tekst' }) as HTMLTextAreaElement;
const titleField = () => screen.getByRole('textbox', { name: 'Notens titel' }) as HTMLInputElement;

// Answers each utterance request with the next reply, and the batch pass with `final`.
function utterances(replies: string[], final: string) {
  fetchMock.mockImplementation(async (url: string) => (url.endsWith('/utterance')
    ? { ok: true, status: 200, json: async () => ({ text: replies.shift() }) }
    : transcribed(final)));
}

describe('NoteScreen', () => {
  it('starts recording at once with autostart, and shows and saves the text when stopped', async () => {
    const id = await noteWith('');
    fetchMock.mockResolvedValue(transcribed('Hej verden'));
    render(<NoteScreen noteId={id} autostart />, { wrapper: TooltipProvider });

    fireEvent.click(await screen.findByRole('button', { name: 'stop' }));

    await waitFor(() => expect(textField().value).toBe('Hej verden'));
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/meetings/${id}/transcribe-batches`);
    expect((await getNote(id))?.text).toBe('Hej verden');
    expect(replace).toHaveBeenCalledWith(`/note/${id}`);
  });

  it('shows live text as a draft after the note while recording, and appends the transcribed take on stop', async () => {
    const id = await noteWith('Første afsnit');
    fetchMock.mockImplementation(async (url: string) => (url.endsWith('/utterance')
      ? { ok: true, status: 200, json: async () => ({ text: 'andet afsnit' }) }
      : transcribed('Andet afsnit.')));
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    fireEvent.click(await screen.findByRole('button', { name: 'fortsæt noten' }));
    await waitFor(() => expect(vad.start).toHaveBeenCalled());
    await act(async () => {
      await vi.mocked(MicVAD.new).mock.calls.at(-1)![0]!.onSpeechEnd!(new Float32Array(16_000));
    });

    const draft = (await screen.findByText('andet afsnit', { exact: false })).closest('p')!;
    expect(draft.textContent).toBe('kladdeandet afsnit');
    expect(screen.getByText('Første afsnit')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'stop' }));

    await waitFor(() => expect(textField().value).toBe('Første afsnit\n\nAndet afsnit.'));
    expect(screen.queryByText('kladde')).toBeNull();
    expect((await getNote(id))?.text).toBe('Første afsnit\n\nAndet afsnit.');
  });

  it('says quietly that there is no live text when the VAD cannot start, and still records', async () => {
    vi.mocked(MicVAD.new).mockRejectedValueOnce(new Error('no wasm'));
    const id = await noteWith('');
    fetchMock.mockResolvedValue(transcribed('Hej verden'));
    render(<NoteScreen noteId={id} autostart />, { wrapper: TooltipProvider });

    expect(await screen.findByText(/optager uden live-tekst/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'stop' }));

    await waitFor(() => expect(textField().value).toBe('Hej verden'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not record until asked without autostart', async () => {
    const id = await noteWith('');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    await screen.findByRole('button', { name: 'optag' });
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('appends a continued recording as a new paragraph', async () => {
    const id = await noteWith('Første afsnit');
    fetchMock.mockResolvedValue(transcribed('Andet afsnit'));
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    fireEvent.click(await screen.findByRole('button', { name: 'fortsæt noten' }));
    fireEvent.click(await screen.findByRole('button', { name: 'stop' }));

    await waitFor(() => expect(textField().value).toBe('Første afsnit\n\nAndet afsnit'));
    expect((await getNote(id))?.text).toBe('Første afsnit\n\nAndet afsnit');
  });

  it('saves what the user types', async () => {
    const id = await noteWith('Hej');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    await waitFor(() => expect(textField().value).toBe('Hej'));
    fireEvent.change(textField(), { target: { value: 'Hej igen' } });

    await waitFor(async () => expect((await getNote(id))?.text).toBe('Hej igen'));
  });

  it('copies the text to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, writable: true, value: { writeText } });
    const id = await noteWith('Hej verden');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    await waitFor(() => expect(textField().value).toBe('Hej verden'));
    fireEvent.click(screen.getByRole('button', { name: 'kopiér' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Hej verden'));
    expect(await screen.findByText('kopieret')).toBeTruthy();
  });

  it.each(['overskrift', 'fed', 'kursiv', 'punktopstilling', 'kopiér', 'hent som Word', 'hent som PDF', 'slet noten'])(
    'explains the %s button in a tooltip on hover',
    async (name) => {
      const id = await noteWith('Hej');
      render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

      await userEvent.hover(await screen.findByRole('button', { name }));

      expect((await screen.findByRole('tooltip')).textContent).toMatch(new RegExp(`^${name}`));
    },
  );

  it('shows the tooltip, with the shortcut, on keyboard focus', async () => {
    const id = await noteWith('Hej');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    const bold = await screen.findByRole('button', { name: 'fed' });
    await act(async () => {
      fireEvent.focus(bold);
    });

    expect((await screen.findByRole('tooltip')).textContent).toBe('fedCtrl+B');
  });

  // jsdom applies no stylesheet, so this pins where the ring is declared.
  it('draws the focus ring around the whole note box, not the text area', async () => {
    const id = await noteWith('Hej');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    await waitFor(() => expect(textField().value).toBe('Hej'));
    expect(textField().style.outline).toBe('none');
    const box = textField().parentElement!;
    expect(box.contains(screen.getByRole('button', { name: 'fed' }))).toBe(true);
    expect(box.className).toContain('focus-within:border-[var(--accent)]');
  });

  it('saves an edited title on Enter and exports under it', async () => {
    downloadExport.mockResolvedValue(undefined);
    const id = await noteWith('Hej');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    await waitFor(() => expect(textField().value).toBe('Hej'));
    fireEvent.change(titleField(), { target: { value: 'Indkøb' } });
    fireEvent.keyDown(titleField(), { key: 'Enter' });
    fireEvent.blur(titleField());

    await waitFor(async () => expect((await getNote(id))?.note.title).toBe('Indkøb'));
    fireEvent.click(screen.getByRole('button', { name: 'hent som PDF' }));
    await waitFor(() => expect(downloadExport).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Indkøb', filename: 'Indkøb.pdf' }),
    ));
  });

  it('falls back to the date title when the title is emptied', async () => {
    const id = await noteWith('Hej');
    const dated = (await getNote(id))!.note.title;
    await saveNoteTitle(id, 'Indkøb');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    await waitFor(() => expect(titleField().value).toBe('Indkøb'));
    fireEvent.change(titleField(), { target: { value: '  ' } });
    fireEvent.blur(titleField());

    await waitFor(() => expect(titleField().value).toBe(dated));
    expect((await getNote(id))?.note.title).toBe(dated);
  });

  // Regression: an export straight after emptying the title fell back to the old
  // title, while the note was stored under the date title.
  it('exports under the title the note is stored with, straight after emptying it', async () => {
    downloadExport.mockResolvedValue(undefined);
    const id = await noteWith('Hej');
    const dated = (await getNote(id))!.note.title;
    await saveNoteTitle(id, 'Indkøb');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    await waitFor(() => expect(titleField().value).toBe('Indkøb'));
    fireEvent.change(titleField(), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'hent som Word' }));

    await waitFor(() => expect(downloadExport).toHaveBeenCalledWith(expect.objectContaining({ title: dated })));
  });

  it.each([
    { tool: 'fed', before: 'Hej verden', selection: [4, 10], after: 'Hej **verden**', selected: [6, 12] },
    { tool: 'fed', before: 'Hej **verden**', selection: [6, 12], after: 'Hej verden', selected: [4, 10] },
    { tool: 'kursiv', before: 'Hej verden', selection: [4, 10], after: 'Hej *verden*', selected: [5, 11] },
    { tool: 'kursiv', before: 'Hej ***verden***', selection: [7, 13], after: 'Hej **verden**', selected: [6, 12] },
    { tool: 'fed', before: 'Hej ', selection: [4, 4], after: 'Hej ****', selected: [6, 6] },
    { tool: 'overskrift', before: 'Første\nAndet', selection: [9, 9], after: 'Første\n# Andet', selected: [11, 11] },
    { tool: 'overskrift', before: '## Første', selection: [5, 5], after: 'Første', selected: [2, 2] },
    { tool: 'punktopstilling', before: 'Første\nAndet', selection: [0, 12], after: '- Første\n- Andet', selected: [0, 16] },
    { tool: 'punktopstilling', before: 'Første\nAndet', selection: [0, 7], after: '- Første\nAndet', selected: [0, 9] },
    { tool: 'punktopstilling', before: '- Første\nAndet\nTredje', selection: [0, 15], after: '- Første\n- Andet\nTredje', selected: [0, 17] },
  ])('$tool turns $before with $selection selected into $after', async ({ tool, before, selection, after, selected }) => {
    const id = await noteWith(before);
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    await waitFor(() => expect(textField().value).toBe(before));
    textField().setSelectionRange(selection[0], selection[1]);
    fireEvent.click(screen.getByRole('button', { name: tool }));

    await waitFor(() => expect(textField().value).toBe(after));
    expect([textField().selectionStart, textField().selectionEnd]).toEqual(selected);
    expect(document.activeElement).toBe(textField());
    await waitFor(async () => expect((await getNote(id))?.text).toBe(after));
  });

  it.each([
    { keys: { key: 'b', ctrlKey: true }, after: 'Hej **verden**' },
    { keys: { key: 'b', metaKey: true }, after: 'Hej **verden**' },
    { keys: { key: 'i', ctrlKey: true }, after: 'Hej *verden*' },
    { keys: { key: 'I', metaKey: true }, after: 'Hej *verden*' },
  ])('formats the selection on $keys', async ({ keys, after }) => {
    const id = await noteWith('Hej verden');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    await waitFor(() => expect(textField().value).toBe('Hej verden'));
    textField().setSelectionRange(4, 10);
    fireEvent.keyDown(textField(), keys);

    await waitFor(() => expect(textField().value).toBe(after));
  });

  it('leaves the text alone on a shortcut with Shift held', async () => {
    const id = await noteWith('Hej verden');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    await waitFor(() => expect(textField().value).toBe('Hej verden'));
    textField().setSelectionRange(4, 10);
    fireEvent.keyDown(textField(), { key: 'B', ctrlKey: true, shiftKey: true });

    expect(textField().value).toBe('Hej verden');
  });

  it('rolls the words being spoken in after the draft, with the formatting tools off', async () => {
    const id = await noteWith('Første afsnit');
    utterances(['andet afsnit', 'og tredje'], 'Andet afsnit og tredje.');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    fireEvent.click(await screen.findByRole('button', { name: 'fortsæt noten' }));
    await waitFor(() => expect(vad.start).toHaveBeenCalled());
    // The interim caption ticks on an interval; waitFor polls on real ones, so it is faked only now.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const options = vi.mocked(MicVAD.new).mock.calls.at(-1)![0]!;
    await act(async () => {
      await options.onSpeechEnd!(new Float32Array(16_000));
    });
    await act(async () => {
      await options.onSpeechStart!();
      await options.onFrameProcessed!({ isSpeech: 1, notSpeech: 0 }, new Float32Array(512));
    });
    await act(() => vi.advanceTimersByTimeAsync(1500));

    const spoken = screen.getByText('og tredje');
    expect(spoken.closest('p')!.textContent).toBe('kladdeandet afsnit og tredje');
    for (const name of ['overskrift', 'fed', 'kursiv', 'punktopstilling']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
  });

  // Regression: every note downloaded as note.docx or note.pdf, whatever it was called.
  it.each([
    { label: 'hent som Word', format: 'docx', filename: 'test note.docx' },
    { label: 'hent som PDF', format: 'pdf', filename: 'test note.pdf' },
  ])('exports the text through $label, named after the note', async ({ label, format, filename }) => {
    downloadExport.mockResolvedValue(undefined);
    const id = await noteWith('Hej verden');
    await saveNoteTitle(id, 'test note');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    await waitFor(() => expect(textField().value).toBe('Hej verden'));
    fireEvent.click(screen.getByRole('button', { name: label }));

    await waitFor(() => expect(downloadExport).toHaveBeenCalledWith(
      expect.objectContaining({ meetingId: id, format, filename, content: { body: 'Hej verden' } }),
    ));
  });

  it('creates a new note and opens it recording', async () => {
    const id = await noteWith('Hej');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    fireEvent.click(await screen.findByRole('button', { name: 'ny note' }));

    await waitFor(() => expect(push).toHaveBeenCalled());
    const other = (await listNotes()).find((n) => n.id !== id);
    expect(push).toHaveBeenCalledWith(`/note/${other!.id}?autostart=1`);
  });

  it('deletes the note after confirmation', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    const id = await noteWith('Hej');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    fireEvent.click(await screen.findByRole('button', { name: 'slet noten' }));

    await waitFor(() => expect(push).toHaveBeenCalledWith('/dashboard'));
    expect(await getNote(id)).toBeNull();
  });

  it('keeps the note when the deletion is not confirmed', async () => {
    vi.stubGlobal('confirm', vi.fn(() => false));
    const id = await noteWith('Hej');
    render(<NoteScreen noteId={id} autostart={false} />, { wrapper: TooltipProvider });

    fireEvent.click(await screen.findByRole('button', { name: 'slet noten' }));

    expect(confirm).toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(await getNote(id)).not.toBeNull();
  });

  it('says so when the note does not exist', async () => {
    render(<NoteScreen noteId="findes-ikke" autostart />, { wrapper: TooltipProvider });

    expect(await screen.findByText(/Noten findes ikke/)).toBeTruthy();
    expect(getUserMedia).not.toHaveBeenCalled();
  });
});
