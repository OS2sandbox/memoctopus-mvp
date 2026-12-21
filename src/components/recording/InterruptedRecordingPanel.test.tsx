// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { InterruptedRecordingPanel, type ResumeBlocked } from './InterruptedRecordingPanel';

function renderPanel(props: Partial<React.ComponentProps<typeof InterruptedRecordingPanel>> = {}) {
  const handlers = { onResume: vi.fn(), onFinish: vi.fn() };
  render(<InterruptedRecordingPanel savedSeconds={65} resumeBlocked={null} keepsAudio={false} {...handlers} {...props} />);
  return handlers;
}

describe('InterruptedRecordingPanel', () => {
  it('says the recording is paused and how much of it is saved', () => {
    renderPanel();
    expect(screen.getByText('optagelsen er sat på pause')).toBeInTheDocument();
    expect(screen.getByText('01:05')).toBeInTheDocument();
  });

  it('offers exactly the two choices', () => {
    renderPanel();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['fortsæt optagelse', 'gå til gennemgang →']);
  });

  it.each([
    ['fortsæt optagelse', 'onResume'],
    ['gå til gennemgang →', 'onFinish'],
  ] as const)('"%s" calls %s', (label, handler) => {
    const handlers = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(handlers[handler]).toHaveBeenCalledTimes(1);
    expect(Object.values(handlers).filter((h) => h.mock.calls.length > 0)).toHaveLength(1);
  });

  // The playback sentence only where it is true.
  it.each([
    [false, 'Du kan fortsætte, hvor optagelsen slap, eller gå til gennemgang. Teksten er gemt, men lyden kan ikke afspilles bagefter.'],
    [true, 'Du kan fortsætte, hvor optagelsen slap, eller gå til gennemgang. Fortsætter du, bevares teksten, men lyden kan ikke afspilles bagefter.'],
  ])('with keepsAudio %s says what happens to the audio', (keepsAudio, text) => {
    renderPanel({ keepsAudio });
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it.each([
    ['minutes', 'Optagelsen kan ikke fortsættes, fordi mødet allerede har et referat. Gå til gennemgang for at afslutte den.'],
    ['audio_deleted', 'Optagelsen kan ikke fortsættes, fordi lyden er slettet. Gå til gennemgang for at afslutte den.'],
  ] as const)('offers only Gennemgang when resuming is blocked by %s', (resumeBlocked: ResumeBlocked, reason) => {
    renderPanel({ resumeBlocked, keepsAudio: true });
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['gå til gennemgang →']);
    expect(screen.getByText(reason)).toBeInTheDocument();
  });

  it.each([
    ['minutes', true],
    ['audio_deleted', false],
  ] as const)('blocked by %s without the audio, says playback is lost: %s', (resumeBlocked, says) => {
    renderPanel({ resumeBlocked, keepsAudio: false });
    expect(!!screen.queryByText(/lyden kan ikke afspilles bagefter/)).toBe(says);
  });
});
