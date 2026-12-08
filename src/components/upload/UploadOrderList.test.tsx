// @vitest-environment jsdom
import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { UploadOrderList } from './UploadOrderList';

function makeFile(name: string, size = 2048): File {
  return new File([new Uint8Array(size)], name, { type: 'audio/mpeg' });
}

/** Renders the list with its files held in state, as the page that owns them does. */
function Harness({ initial, onConfirm = vi.fn(), onCancel = vi.fn() }: {
  initial: File[];
  onConfirm?: () => void;
  onCancel?: () => void;
}) {
  const [files, setFiles] = useState(initial);
  return (
    <>
      <UploadOrderList files={files} onChange={setFiles} onConfirm={onConfirm} onCancel={onCancel} />
      <div data-testid="order">{files.map((f) => f.name).join(',')}</div>
    </>
  );
}

const order = () => screen.getByTestId('order').textContent;

beforeEach(() => {
  vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn() });
  const MockAudio = vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    Object.defineProperty(this, 'src', {
      set() {
        queueMicrotask(() => {
          this.duration = 75;
          (this.onloadedmetadata as (() => void) | null)?.();
        });
      },
      configurable: true,
    });
  });
  vi.stubGlobal('Audio', MockAudio);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('UploadOrderList', () => {
  const abc = () => [makeFile('a.mp3'), makeFile('b.mp3'), makeFile('c.mp3')];

  it('lists every file with its size and length, in the order given', async () => {
    render(<Harness initial={abc()} />);
    const items = screen.getAllByRole('listitem');
    expect(items.map((li) => within(li).getByText(/\.mp3$/).textContent)).toEqual(['a.mp3', 'b.mp3', 'c.mp3']);
    expect(within(items[0]).getByText('2.0 KB')).toBeInTheDocument();
    expect(await within(items[0]).findByText('01:15')).toBeInTheDocument();
  });

  it.each([
    ['Flyt b.mp3 op', 'b.mp3,a.mp3,c.mp3'],
    ['Flyt b.mp3 ned', 'a.mp3,c.mp3,b.mp3'],
    ['Fjern b.mp3', 'a.mp3,c.mp3'],
  ])('%s changes the order', (label, expected) => {
    render(<Harness initial={abc()} />);
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(order()).toBe(expected);
  });

  it('announces where a moved file landed', () => {
    render(<Harness initial={abc()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Flyt b.mp3 ned' }));
    expect(screen.getByRole('status')).toHaveTextContent('b.mp3 er flyttet til plads 3 af 3.');
  });

  describe('drag and drop', () => {
    // jsdom has no DataTransfer; the list only writes to it.
    const dataTransfer = () => ({ setData: vi.fn(), effectAllowed: '', dropEffect: '' });
    // jsdom lays nothing out, so every row's rect is zero-height at y=0 and any
    // pointer at y>=0 is in a row's lower half: dropping there lands after it.
    function drag(fromName: string, overName: string) {
      const row = (name: string) => screen.getByText(name).closest('li')!;
      const dt = dataTransfer();
      fireEvent.dragStart(row(fromName), { dataTransfer: dt });
      fireEvent.dragOver(row(overName), { dataTransfer: dt, clientY: 0 });
      return { dt, drop: () => fireEvent.drop(row(overName), { dataTransfer: dt, clientY: 0 }) };
    }

    it('moves the first file to after the second', () => {
      render(<Harness initial={abc()} />);
      drag('a.mp3', 'b.mp3').drop();
      expect(order()).toBe('b.mp3,a.mp3,c.mp3');
      expect(screen.getByRole('status')).toHaveTextContent('a.mp3 er flyttet til plads 2 af 3.');
    });

    it('moves the last file up to after the first', () => {
      render(<Harness initial={abc()} />);
      drag('c.mp3', 'a.mp3').drop();
      expect(order()).toBe('a.mp3,c.mp3,b.mp3');
    });

    it('accepts a drop only from one of its own rows', () => {
      render(<Harness initial={abc()} />);
      const target = screen.getByText('b.mp3').closest('li')!;
      // A file dragged in from the desktop: no dragStart on a row.
      const accepted = fireEvent.dragOver(target, { dataTransfer: dataTransfer(), clientY: 0 });
      expect(accepted).toBe(true); // not cancelled, so the browser refuses the drop
      fireEvent.drop(target, { dataTransfer: dataTransfer(), clientY: 0 });
      expect(order()).toBe('a.mp3,b.mp3,c.mp3');
    });

    it('leaves the order alone when the drag is abandoned', () => {
      render(<Harness initial={abc()} />);
      drag('a.mp3', 'b.mp3');
      fireEvent.dragEnd(screen.getByText('a.mp3').closest('li')!);
      fireEvent.drop(screen.getByText('b.mp3').closest('li')!, { dataTransfer: dataTransfer(), clientY: 0 });
      expect(order()).toBe('a.mp3,b.mp3,c.mp3');
    });
  });

  it('cannot move the first file up or the last file down', () => {
    render(<Harness initial={abc()} />);
    expect(screen.getByRole('button', { name: 'Flyt a.mp3 op' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Flyt c.mp3 ned' })).toBeDisabled();
  });

  it('keeps the last file: it cannot be removed', () => {
    render(<Harness initial={[makeFile('a.mp3'), makeFile('b.mp3')]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Fjern b.mp3' }));
    expect(screen.getByRole('button', { name: 'Fjern a.mp3' })).toBeDisabled();
  });

  it('confirms and cancels through its buttons', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<Harness initial={abc()} onConfirm={onConfirm} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole('button', { name: /saml og transskribér/ }));
    fireEvent.click(screen.getByRole('button', { name: /annullér/ }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
