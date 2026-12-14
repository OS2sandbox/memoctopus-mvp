// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { TranscriptExportMenu } from './TranscriptExportMenu';

const segments = [
  { speaker: 'Taler 1', start: 0, end: 2, text: 'Hej.' },
  { speaker: 'Anne', start: 61, end: 63, text: 'Hej igen.' },
];

describe('TranscriptExportMenu', () => {
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('copies the transcript with timestamps and speakers on the main button', async () => {
    render(<TranscriptExportMenu segments={segments} title="Møde" />);
    fireEvent.click(screen.getByRole('button', { name: 'Kopiér transskription' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenCalledWith('Møde\n\n[00:00] Taler 1: Hej.\n[01:01] Anne: Hej igen.');
    await waitFor(() => expect(screen.getByText('kopieret')).toBeTruthy());
  });

  it('offers a copy without timestamps from the menu', async () => {
    render(<TranscriptExportMenu segments={segments} />);
    fireEvent.click(screen.getByRole('button', { name: 'Flere måder at tage transskriptionen med' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'kopiér uden tidsstempler' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Taler 1: Hej.\nAnne: Hej igen.'));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('downloads a .txt named after the meeting', () => {
    const createObjectURL = vi.fn(() => 'blob:x');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    render(<TranscriptExportMenu segments={segments} title="Bestyrelsesmøde" />);
    fireEvent.click(screen.getByRole('button', { name: 'Flere måder at tage transskriptionen med' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'hent som tekstfil (.txt)' }));

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    const anchor = click.mock.instances[0] as HTMLAnchorElement;
    expect(anchor.download).toBe('Bestyrelsesmøde - transskription.txt');
    expect(screen.getByText('hentet')).toBeTruthy();
  });

  it('is disabled when there is nothing to copy', () => {
    render(<TranscriptExportMenu segments={[{ speaker: 'Taler 1', start: 0, end: 1, text: '  ' }]} />);
    const main = screen.getByRole('button', { name: 'Kopiér transskription' }) as HTMLButtonElement;
    expect(main.disabled).toBe(true);
  });

  it('reports a failed copy', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    // jsdom has no execCommand; the legacy fallback must then fail cleanly.
    Object.defineProperty(document, 'execCommand', { value: undefined, configurable: true });
    render(<TranscriptExportMenu segments={segments} />);
    fireEvent.click(screen.getByRole('button', { name: 'Kopiér transskription' }));
    await waitFor(() => expect(screen.getByText('mislykkedes')).toBeTruthy());
  });
});
