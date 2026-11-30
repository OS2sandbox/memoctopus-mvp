// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/lib/auth-client', () => ({ signOut: vi.fn().mockResolvedValue(undefined) }));

import { AccessUnavailable } from './AccessUnavailable';
import { signOut } from '@/lib/auth-client';

const reload = vi.fn();
const assign = vi.fn();

beforeEach(() => vi.stubGlobal('location', { reload, assign }));
afterEach(() => vi.unstubAllGlobals());

describe('AccessUnavailable (fail closed when the access check itself failed)', () => {
  it('explains, offers retry (reload) and sign-out (back to /)', async () => {
    render(<AccessUnavailable />);
    expect(screen.getByRole('heading')).toHaveTextContent('Adgangskontrol er midlertidigt utilgængelig');
    expect(screen.getByText(/Prøv igen om lidt/)).toHaveTextContent(/kontakt din administrator/);
    await userEvent.click(screen.getByRole('button', { name: 'Prøv igen' }));
    expect(reload).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Log ud' }));
    expect(signOut).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
  });

  it('is its own <main> standalone, and a plain block inside the app shell (embedded)', () => {
    const { container, rerender } = render(<AccessUnavailable />);
    expect(container.querySelector('main')).not.toBeNull();
    rerender(<AccessUnavailable embedded />);
    expect(container.querySelector('main')).toBeNull();
  });
});
