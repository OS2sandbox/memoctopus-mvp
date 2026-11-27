// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/lib/auth-client', () => ({ signOut: vi.fn().mockResolvedValue(undefined) }));

import { NoAccess } from './NoAccess';
import { signOut } from '@/lib/auth-client';

describe('NoAccess', () => {
  it.each([
    ['disabled', /deaktiveret/],
    ['no_role', /ikke fået tildelt en rolle/],
  ] as const)('explains %s and offers to sign out', async (reason, text) => {
    vi.mocked(signOut).mockClear();
    render(<NoAccess reason={reason} />);
    expect(screen.getByRole('heading', { name: 'Ingen adgang' })).toBeInTheDocument();
    expect(screen.getByText(text)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Log ud' }));
    expect(signOut).toHaveBeenCalledTimes(1);
  });
});
