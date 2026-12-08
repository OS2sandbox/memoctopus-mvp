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

  describe('dragging by the grip', () => {
    // jsdom lays nothing out and has no pointer capture: each row is drawn 50px
    // high, stacked from y=0, so row i spans [50i, 50i+50].
    beforeEach(() => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const i = this.tagName === 'LI' ? Array.from(this.parentElement!.children).indexOf(this) : 0;
        return { top: i * 50, bottom: i * 50 + 50, height: 50, left: 0, right: 0, width: 0, x: 0, y: i * 50 } as DOMRect;
      });
      HTMLElement.prototype.setPointerCapture = vi.fn();
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const grip = (name: string) => within(screen.getByText(name).closest('li')!).getByTitle('Træk for at flytte');
    function drag(name: string, fromY: number, toY: number) {
      fireEvent.pointerDown(grip(name), { button: 0, clientY: fromY });
      fireEvent.pointerMove(grip(name), { clientY: toY });
      return () => fireEvent.pointerUp(grip(name), { clientY: toY });
    }

    it('moves the first file below the second and announces it', () => {
      render(<Harness initial={abc()} />);
      drag('a.mp3', 25, 80)();
      expect(order()).toBe('b.mp3,a.mp3,c.mp3');
      expect(screen.getByRole('status')).toHaveTextContent('a.mp3 er flyttet til plads 2 af 3.');
    });

    it('moves the last file up to the top', () => {
      render(<Harness initial={abc()} />);
      drag('c.mp3', 125, 20)();
      expect(order()).toBe('c.mp3,a.mp3,b.mp3');
    });

    it('keeps the dragged row inside the list and lands it last when dragged past the bottom', () => {
      render(<Harness initial={abc()} />);
      const drop = drag('a.mp3', 25, 1000);
      expect(screen.getByText('a.mp3').closest('li')!.style.transform).toBe('translateY(100px)');
      drop();
      expect(order()).toBe('b.mp3,c.mp3,a.mp3');
    });

    it('slides the row it passes up into the dragged row\'s place', () => {
      render(<Harness initial={abc()} />);
      drag('a.mp3', 25, 80);
      expect(screen.getByText('b.mp3').closest('li')!.style.transform).toBe('translateY(-50px)');
      expect(screen.getByText('c.mp3').closest('li')!.style.transform).toBe('');
    });

    it.each([
      ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
      ['pointercancel', () => fireEvent.pointerCancel(grip('a.mp3'))],
    ])('%s restores the order', (_, cancel) => {
      render(<Harness initial={abc()} />);
      const drop = drag('a.mp3', 25, 80);
      cancel();
      expect(screen.getByText('a.mp3').closest('li')!.style.transform).toBe('');
      drop();
      expect(order()).toBe('a.mp3,b.mp3,c.mp3');
    });

    it('ignores a press with any button but the primary one', () => {
      render(<Harness initial={abc()} />);
      fireEvent.pointerDown(grip('a.mp3'), { button: 2, clientY: 25 });
      fireEvent.pointerUp(grip('a.mp3'), { clientY: 80 });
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
