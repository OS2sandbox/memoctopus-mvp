'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { TranscriptSegment } from '@/types';
import { transcriptFileName, transcriptToText } from '@/lib/transcript-export';

// A split button on the review page: the main part copies the transcript to the
// clipboard as plain text (with timestamps and speaker names, which is what people
// want nine times out of ten); the chevron opens the other variants — copy without
// timestamps, or download as a .txt file, with or without timestamps.
//
// The text is built from the segments the page shows, so selected PII
// replacements and speaker names are reflected in what leaves the page.

interface TranscriptExportMenuProps {
  segments: TranscriptSegment[];
  title?: string | null;
}

type Status = 'idle' | 'copied' | 'downloaded' | 'failed';

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path (clipboard API refused, e.g. no focus).
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function downloadText(text: string, fileName: string): void {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Give the browser a tick to start the download before revoking the URL.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function TranscriptExportMenu({ segments, title }: TranscriptExportMenuProps) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<Status>('idle');
  const wrapRef = useRef<HTMLDivElement>(null);
  const statusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const empty = segments.every((s) => !s.text?.trim());

  const flash = useCallback((next: Status) => {
    setStatus(next);
    if (statusTimer.current) clearTimeout(statusTimer.current);
    statusTimer.current = setTimeout(() => setStatus('idle'), 2200);
  }, []);

  useEffect(() => () => { if (statusTimer.current) clearTimeout(statusTimer.current); }, []);

  // Close the menu on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const copy = useCallback(async (timestamps: boolean) => {
    setOpen(false);
    const ok = await copyText(transcriptToText(segments, { timestamps, title }));
    flash(ok ? 'copied' : 'failed');
  }, [segments, title, flash]);

  const download = useCallback((timestamps: boolean) => {
    setOpen(false);
    try {
      downloadText(transcriptToText(segments, { timestamps, title }), transcriptFileName(title));
      flash('downloaded');
    } catch {
      flash('failed');
    }
  }, [segments, title, flash]);

  const label =
    status === 'copied' ? 'kopieret' :
    status === 'downloaded' ? 'hentet' :
    status === 'failed' ? 'mislykkedes' :
    'kopiér transskription';

  const border = '1px solid ' + (status === 'failed' ? 'var(--danger)' : 'var(--line-2)');
  const baseBtn: React.CSSProperties = {
    font: 'inherit', fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--ink-2)',
    background: 'transparent', cursor: empty ? 'not-allowed' : 'pointer',
    padding: '7px 12px', border, opacity: empty ? 0.5 : 1,
  };

  return (
    <div ref={wrapRef} style={{ position: 'relative', display: 'inline-flex', flexShrink: 0 }}>
      <button
        type="button"
        onClick={() => copy(true)}
        disabled={empty}
        title="Kopiér transskriptionen som tekst med tidsstempler og talere"
        aria-label="Kopiér transskription"
        style={{ ...baseBtn, borderRadius: 'var(--radius) 0 0 var(--radius)', whiteSpace: 'nowrap' }}
      >
        {label}
      </button>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={empty}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Flere måder at tage transskriptionen med"
        style={{ ...baseBtn, borderLeft: 'none', borderRadius: '0 var(--radius) var(--radius) 0', padding: '7px 9px' }}
      >
        ▾
      </button>
      {open && (
        <div
          role="menu"
          style={{
            position: 'absolute', right: 0, top: 'calc(100% + 4px)', zIndex: 20,
            minWidth: 240, background: 'var(--surface, var(--bg))', border: '1px solid var(--line-2)',
            borderRadius: 'var(--radius)', boxShadow: '0 8px 24px rgba(0,0,0,0.08)',
            padding: 4, fontFamily: 'var(--mono)', fontSize: 12,
          }}
        >
          {[
            { key: 'copy-plain', label: 'kopiér uden tidsstempler', run: () => copy(false) },
            { key: 'dl-ts', label: 'hent som tekstfil (.txt)', run: () => download(true) },
            { key: 'dl-plain', label: 'hent som tekstfil uden tidsstempler', run: () => download(false) },
          ].map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              onClick={item.run}
              style={{
                display: 'block', width: '100%', textAlign: 'left', font: 'inherit',
                color: 'var(--ink-2)', background: 'transparent', border: 'none',
                padding: '9px 12px', cursor: 'pointer', borderRadius: 'calc(var(--radius) - 2px)',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--accent-wash)'; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
