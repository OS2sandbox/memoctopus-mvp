// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { ToastProvider, useToast, type ToastOptions } from './toast';

let api: ReturnType<typeof useToast>;
function Capture() {
  api = useToast();
  return null;
}

const setup = () => render(<ToastProvider><Capture /></ToastProvider>);
const show = (o: ToastOptions) => act(() => api.toast(o));

describe('Toast', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([undefined, 'success', 'error'] as const)('shows a %s toast in the polite live region', (variant) => {
    setup();
    show({ message: 'Hej', variant });
    const region = screen.getByRole('region', { name: 'Beskeder' });
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toContainElement(screen.getByText('Hej'));
    expect(screen.getByText('Hej').parentElement).toHaveAttribute('data-variant', variant ?? 'info');
  });

  it('auto-dismisses each toast after 5 s on its own timer', () => {
    setup();
    show({ message: 'A' });
    act(() => vi.advanceTimersByTime(2000));
    show({ message: 'B' });
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.queryByText('A')).not.toBeInTheDocument();
    expect(screen.getByText('B')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.queryByText('B')).not.toBeInTheDocument();
  });

  it('dismisses only that toast via the Danish-labelled button and clears its timer', () => {
    setup();
    show({ message: 'A' });
    show({ message: 'B' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Luk besked' })[0]);
    expect(screen.queryByText('A')).not.toBeInTheDocument();
    expect(screen.getByText('B')).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(1);
  });

  it('clears pending timers on unmount, so none fires a state update', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { unmount } = setup();
    show({ message: 'A' });
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(10_000));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('useToast throws outside the provider', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<Capture />)).toThrow(/ToastProvider/);
    spy.mockRestore();
  });
});
