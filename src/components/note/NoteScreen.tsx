'use client';

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useIsMobile } from '@/lib/use-is-mobile';
import { useCopyToClipboard } from '@/lib/use-copy';
import { downloadExport, fileNameFor } from '@/lib/export-client';
import { appendNoteText, createNote, deleteMeeting, getNote, saveNoteText, saveNoteTitle } from '@/lib/storage';
import { BoldIcon, CheckIcon, CopyIcon, DownloadIcon, HeadingIcon, ItalicIcon, ListIcon, TrashIcon } from '@/components/ui/icons';
import { useNoteRecorder } from './use-note-recorder';
import { applyFormat, type NoteFormat } from './markdown-format';
import { ToolButton } from './ToolButton';

type Loaded = { status: 'loading' } | { status: 'missing' } | { status: 'ready'; title: string };

const mono: React.CSSProperties = { fontFamily: 'var(--mono)', fontSize: 13, fontWeight: 500 };

const actionButton: React.CSSProperties = {
  ...mono,
  padding: '8px 14px',
  borderRadius: 'var(--radius)',
  border: '1px solid var(--line-2)',
  background: 'transparent',
  color: 'var(--ink)',
  cursor: 'pointer',
};

// The text's box metrics, shared by the editable textarea and the read-only view
// shown while recording, so the text does not move when one replaces the other.
const noteText: React.CSSProperties = { boxSizing: 'border-box', margin: 0, padding: '8px 18px 16px', fontSize: 15, lineHeight: 1.6, color: 'var(--ink)' };

const EXPORTS = [
  { format: 'docx', label: 'hent som Word', tag: 'word' },
  { format: 'pdf', label: 'hent som PDF', tag: 'pdf' },
] as const;

// `key` is the shortcut with Ctrl or ⌘ held, in the text.
const FORMATS: { format: NoteFormat; label: string; Icon: typeof BoldIcon; key: string | null }[] = [
  { format: 'heading', label: 'overskrift', Icon: HeadingIcon, key: null },
  { format: 'bold', label: 'fed', Icon: BoldIcon, key: 'b' },
  { format: 'italic', label: 'kursiv', Icon: ItalicIcon, key: 'i' },
  { format: 'list', label: 'punktopstilling', Icon: ListIcon, key: null },
];

// One note: record it with live text, read and edit the text (markdown, with tools
// for headings, emphasis and lists), name it, record more onto it, copy or export it.
// The text lives in IndexedDB (src/lib/storage/notes.ts); every edit is written at
// once, so a recording appended afterwards lands after what was typed.
// shortcut: leaving while recording loses the take without asking, revisit if users lose dictations that way (src/lib/recording/leave-guard.ts can ask).
export function NoteScreen({ noteId, autostart }: { noteId: string; autostart: boolean }) {
  const router = useRouter();
  const isMobile = useIsMobile();
  const recorder = useNoteRecorder(noteId);
  const clipboard = useCopyToClipboard();
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const [text, setText] = useState('');
  const [titleDraft, setTitleDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const autostarted = useRef(false);
  const textField = useRef<HTMLTextAreaElement>(null);
  // Where the selection goes once a formatting tool's text is on screen: setting the
  // value moves the caret to the end.
  const selectAfter = useRef<[number, number] | null>(null);

  useLayoutEffect(() => {
    const field = textField.current;
    const selection = selectAfter.current;
    if (!field || !selection) return;
    selectAfter.current = null;
    field.focus();
    field.setSelectionRange(...selection);
  }, [text]);

  const { start } = recorder;
  useEffect(() => {
    let cancelled = false;
    getNote(noteId).then(
      (found) => {
        if (cancelled) return;
        if (!found) {
          setLoaded({ status: 'missing' });
          return;
        }
        setText(found.text);
        setTitleDraft(found.note.title);
        setLoaded({ status: 'ready', title: found.note.title });
        // The flag is dropped from the address, so reloading the page does not record again.
        if (autostart && !autostarted.current) {
          autostarted.current = true;
          router.replace(`/note/${noteId}`);
          void start();
        }
      },
      (err) => {
        console.error('[note] could not be loaded', noteId, err);
        if (!cancelled) setLoaded({ status: 'missing' });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [noteId, autostart, router, start]);

  async function save(next: string) {
    setText(next);
    try {
      await saveNoteText(noteId, next);
    } catch (err) {
      console.error('[note] could not be saved', noteId, err);
      setError('Noten kunne ikke gemmes. Kopiér teksten for at beholde den.');
    }
  }

  // Resolves to the title the note has once the draft is saved; saveNoteTitle alone
  // decides what an emptied title becomes.
  async function saveTitle(): Promise<string> {
    // Its callers render only for a loaded note.
    if (loaded.status !== 'ready') throw new Error('Noten er ikke indlæst endnu.');
    if (titleDraft === loaded.title) return loaded.title;
    try {
      const stored = await saveNoteTitle(noteId, titleDraft);
      if (stored === null) return loaded.title;
      setTitleDraft(stored);
      setLoaded({ status: 'ready', title: stored });
      return stored;
    } catch (err) {
      console.error('[note] title could not be saved', noteId, err);
      setError('Titlen kunne ikke gemmes. Prøv igen.');
      return loaded.title;
    }
  }

  function format(tool: NoteFormat) {
    const field = textField.current;
    if (!field) return;
    const edit = applyFormat(tool, text, field.selectionStart, field.selectionEnd);
    selectAfter.current = [edit.start, edit.end];
    void save(edit.text);
  }

  function formatShortcut(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    const tool = FORMATS.find((f) => f.key === e.key.toLowerCase());
    if (!tool) return;
    e.preventDefault();
    format(tool.format);
  }

  async function stop() {
    const take = await recorder.stop();
    if (!take) return;
    try {
      const next = await appendNoteText(noteId, take);
      if (next !== null) setText(next);
    } catch (err) {
      console.error('[note] could not be saved', noteId, err);
      setText((current) => (current.trim() ? `${current.trimEnd()}\n\n${take}` : take));
      setError('Noten kunne ikke gemmes. Kopiér teksten for at beholde den.');
    }
  }

  async function exportAs(format: (typeof EXPORTS)[number]['format']) {
    setBusy(true);
    setError(null);
    try {
      const title = await saveTitle();
      // The file is named after the note, as it is stored.
      const filename = fileNameFor(title, format, 'note');
      await downloadExport({ meetingId: noteId, title, content: { body: text }, format, filename });
    } catch (err) {
      // downloadExport throws only Error, with its own Danish fallback message.
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function newNote() {
    setBusy(true);
    setError(null);
    try {
      const note = await createNote();
      router.push(`/note/${note.id}?autostart=1`);
    } catch (err) {
      console.error('[note] could not create a new note', err);
      setError('Noten kunne ikke oprettes. Prøv igen.');
      setBusy(false);
    }
  }

  async function remove() {
    if (!window.confirm('Vil du slette noten? Den kan ikke gendannes.')) return;
    setBusy(true);
    setError(null);
    try {
      await deleteMeeting(noteId);
      router.push('/dashboard');
    } catch (err) {
      console.error('[note] could not be deleted', noteId, err);
      setError('Noten kunne ikke slettes. Prøv igen.');
      setBusy(false);
    }
  }

  if (loaded.status === 'loading') return null;

  if (loaded.status === 'missing') {
    return (
      <div style={{ maxWidth: 560, margin: '64px auto', padding: '0 16px', textAlign: 'center' }}>
        <p style={{ fontSize: 15, color: 'var(--ink-2)', marginBottom: 20 }}>Noten findes ikke. Den er måske slettet.</p>
        <Link href="/dashboard" style={{ ...mono, color: 'var(--ink-2)' }}>↶ til forsiden</Link>
      </div>
    );
  }

  const idle = recorder.state === 'idle';
  const hasText = text.trim() !== '';
  const shownError = recorder.error ?? error;
  // The note renders only once it has loaded in the browser, so navigator is there.
  const modifier = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl+';

  return (
    <div style={{ minHeight: 'calc(100vh - 56px)', padding: isMobile ? '40px 20px' : '64px 32px' }}>
      <div style={{ maxWidth: 780, margin: '0 auto' }}>
        <div style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--muted)', letterSpacing: 0.4 }}>note</div>
        <h1 style={{ fontWeight: 300, fontSize: isMobile ? 30 : 38, lineHeight: 1.04, letterSpacing: '-0.025em', margin: '8px 0 0' }}>
          {/* The dashed underline, as on the speaker names in Gennemgang, shows that the title can be edited. */}
          <input
            aria-label="Notens titel"
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={() => void saveTitle()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
            className="w-full bg-transparent border-dashed border-transparent hover:border-[var(--line-2)] focus:border-solid focus:border-[var(--accent)] transition-colors duration-150 motion-reduce:transition-none"
            style={{ font: 'inherit', letterSpacing: 'inherit', color: 'var(--ink)', padding: '0 0 4px', borderWidth: '0 0 1px', outline: 'none' }}
          />
        </h1>

        {shownError && (
          <div role="alert" style={{
            marginTop: 20, padding: '12px 16px', borderRadius: 'var(--radius)',
            background: 'var(--kill-wash)', borderLeft: '3px solid var(--kill)',
            fontSize: 13.5, color: 'var(--kill)',
          }}>
            {shownError}
          </div>
        )}

        <div style={{ marginTop: 32, display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
          {recorder.state === 'recording' ? (
            <button
              type="button"
              onClick={() => void stop()}
              style={{ ...mono, padding: '12px 22px', borderRadius: 'var(--radius)', border: '1px solid var(--kill)', background: 'var(--kill)', color: '#fff', cursor: 'pointer' }}
            >
              stop
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void start()}
              disabled={!idle || busy}
              style={{ ...mono, padding: '12px 22px', borderRadius: 'var(--radius)', border: '1px solid var(--accent)', background: 'var(--accent)', color: '#fff', cursor: idle && !busy ? 'pointer' : 'not-allowed', opacity: idle && !busy ? 1 : 0.7 }}
            >
              {hasText ? 'fortsæt noten' : 'optag'}
            </button>
          )}
          <span role="status" style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--muted)' }}>
            {recorder.state === 'recording'
              ? (recorder.liveUnavailable ? 'optager uden live-tekst · teksten vises, når du stopper' : 'optager…')
              : recorder.state === 'transcribing' ? 'transskriberer…' : ''}
          </span>
        </div>

        {/* The tools and the text are one field: the box carries the focus ring, not the textarea. */}
        <div
          className="mt-5 rounded-[var(--radius)] border border-[var(--line-2)] bg-[var(--surface)] transition-[border-color,box-shadow] duration-150 motion-reduce:transition-none focus-within:border-[var(--accent)] focus-within:shadow-[0_0_0_1px_var(--accent)]"
        >
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 2, padding: '6px 8px 0' }}>
            {FORMATS.map(({ format: tool, label, Icon, key }) => (
              <ToolButton
                key={tool}
                label={label}
                hint={key ? `${modifier}${key.toUpperCase()}` : undefined}
                // Keeps the focus, and with it the selection, in the text.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => format(tool)}
                disabled={!idle}
              >
                <Icon size={18} />
              </ToolButton>
            ))}
            <span role="status" style={{ ...mono, fontSize: 11, marginLeft: 'auto', marginRight: 6, color: clipboard.failed ? 'var(--danger)' : 'var(--muted)' }}>
              {clipboard.failed ? 'kunne ikke kopiere' : clipboard.copied ? 'kopieret' : ''}
            </span>
            <ToolButton label="kopiér" onClick={() => void clipboard.copy(text)} disabled={!hasText}>
              {clipboard.copied ? <CheckIcon size={18} style={{ color: 'var(--accent)' }} /> : <CopyIcon size={18} />}
            </ToolButton>
            {EXPORTS.map((e) => (
              <ToolButton
                key={e.format}
                label={e.label}
                onClick={() => void exportAs(e.format)}
                disabled={!hasText || !idle || busy}
              >
                <DownloadIcon size={18} />
                <span style={{ ...mono, fontSize: 11 }}>{e.tag}</span>
              </ToolButton>
            ))}
            <ToolButton label="slet noten" danger onClick={() => void remove()} disabled={!idle || busy}>
              <TrashIcon size={18} />
            </ToolButton>
          </div>

          {idle ? (
            <textarea
              ref={textField}
              aria-label="Notens tekst"
              value={text}
              onChange={(e) => void save(e.target.value)}
              onKeyDown={formatShortcut}
              placeholder="Klik på optag, og begynd at tale. Teksten vises undervejs."
              rows={14}
              style={{ font: 'inherit', ...noteText, display: 'block', width: '100%', resize: 'vertical', border: 'none', outline: 'none', background: 'transparent' }}
            />
          ) : (
            // While recording, the text cannot be edited; the take's draft follows it,
            // marked as a draft until the final text replaces it on stop, and the words
            // of the utterance still being spoken roll in after it.
            <div style={{ ...noteText, minHeight: 'calc(22.4em + 24px)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {hasText && <p style={{ margin: 0 }}>{text}</p>}
              {(recorder.text || recorder.interim) && (
                <p style={{ margin: hasText ? '1.6em 0 0' : 0, color: 'var(--muted)' }}>
                  <span style={{ ...mono, fontSize: 10.5, color: 'var(--accent)', marginRight: 8 }}>kladde</span>
                  {recorder.text}
                  {recorder.interim && (
                    <span style={{ fontStyle: 'italic' }}>{recorder.text && ' '}{recorder.interim}</span>
                  )}
                </p>
              )}
            </div>
          )}
        </div>

        <div style={{ marginTop: 20, display: 'flex', justifyContent: 'flex-end' }}>
          <button type="button" onClick={() => void newNote()} disabled={!idle || busy} style={actionButton}>ny note</button>
        </div>
      </div>
    </div>
  );
}
