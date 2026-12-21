'use client';

import React from 'react';
import { formatDuration } from '@/lib/utils';
import { useIsMobile } from '@/lib/use-is-mobile';

// Why the recording cannot be continued; null when it can.
export type ResumeBlocked = 'minutes' | 'audio_deleted' | null;

interface InterruptedRecordingPanelProps {
  // How far the meeting's timeline reached before it was left.
  savedSeconds: number;
  resumeBlocked: ResumeBlocked;
  // Going to Gennemgang keeps the audio for playback (it was left inside the app).
  keepsAudio: boolean;
  onResume: () => void;
  onFinish: () => void;
}

const BLOCKED_REASON: Record<Exclude<ResumeBlocked, null>, string> = {
  minutes: 'Optagelsen kan ikke fortsættes, fordi mødet allerede har et referat. Gå til gennemgang for at afslutte den.',
  audio_deleted: 'Optagelsen kan ikke fortsættes, fordi lyden er slettet. Gå til gennemgang for at afslutte den.',
};

// Shown when a recording that was left mid-meeting (the back button, a meeting tab,
// the top bar, a closed tab, a crash) is opened again, however it was left. It only
// offers the choices; RecordingScreen carries them out.
export function InterruptedRecordingPanel({ savedSeconds, resumeBlocked, keepsAudio, onResume, onFinish }: InterruptedRecordingPanelProps) {
  const isMobile = useIsMobile();
  const text = resumeBlocked
    ? `${BLOCKED_REASON[resumeBlocked]}${keepsAudio || resumeBlocked === 'audio_deleted' ? '' : ' Teksten er gemt, men lyden kan ikke afspilles bagefter.'}`
    : keepsAudio
      ? 'Du kan fortsætte, hvor optagelsen slap, eller gå til gennemgang. Fortsætter du, bevares teksten, men lyden kan ikke afspilles bagefter.'
      : 'Du kan fortsætte, hvor optagelsen slap, eller gå til gennemgang. Teksten er gemt, men lyden kan ikke afspilles bagefter.';
  const primary = {
    fontFamily: 'var(--mono)', fontSize: 13.5, fontWeight: 500,
    padding: '8px 14px', borderRadius: 'var(--radius)',
    background: 'var(--ink)', color: 'var(--bg)',
    border: '1px solid var(--ink)', cursor: 'pointer',
  } as const;
  const secondary = {
    fontFamily: 'var(--mono)', fontSize: 13.5, fontWeight: 500,
    padding: '8px 14px', borderRadius: 'var(--radius)',
    border: '1px solid var(--line-2)', background: 'transparent',
    color: 'var(--ink)', cursor: 'pointer',
  } as const;

  return (
    <div>
      <div style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--muted)', letterSpacing: 0.4 }}>01 · optagelse</div>
      <div style={{
        fontFamily: 'var(--mono)', fontSize: isMobile ? 44 : 64, fontWeight: 500,
        letterSpacing: '-0.04em', color: 'var(--ink)',
        fontVariantNumeric: 'tabular-nums', lineHeight: 1, marginTop: 8,
      }}>
        {formatDuration(savedSeconds)}
      </div>
      <div style={{ fontFamily: 'var(--mono)', fontSize: 12.5, color: 'var(--ink-2)', marginTop: 6 }}>
        optagelsen er sat på pause
      </div>
      <p style={{ marginTop: 20, maxWidth: 520, fontSize: 13.5, color: 'var(--ink-2)', lineHeight: 1.5 }}>
        {text}
      </p>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 24, flexWrap: 'wrap' }}>
        {!resumeBlocked && (
          <button type="button" onClick={onResume} style={primary}>
            fortsæt optagelse
          </button>
        )}
        <button type="button" onClick={onFinish} style={resumeBlocked ? primary : secondary}>
          gå til gennemgang →
        </button>
      </div>
    </div>
  );
}
