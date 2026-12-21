import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
  notFound: vi.fn(() => {
    throw new Error('NOT_FOUND');
  }),
}));
vi.mock('@/lib/audit/safe-log', () => ({ safeLogError: vi.fn() }));
vi.mock('./guard', () => ({ getPrincipalForServerComponent: vi.fn() }));

import { getPrincipalForServerComponent } from './guard';
import { AccessCheckUnavailableError, requireAdminSection, requireAnyAdminSection } from './page-gate';
import { safeLogError } from '@/lib/audit/safe-log';
import { FAKE_PRINCIPAL_ADMIN, makePrincipal } from '@/test/helpers';

const mockPrincipal = vi.mocked(getPrincipalForServerComponent);
const bygger = makePrincipal({ capabilities: ['template.use', 'template.manage'] });
const disabledAdmin = { ...FAKE_PRINCIPAL_ADMIN, disabled: true };

beforeEach(() => {
  mockPrincipal.mockReset();
});

describe('admin page gates', () => {
  it.each([
    ['not signed in', null, 'REDIRECT:/?expired=1'],
    ['a plain user', makePrincipal(), 'NOT_FOUND'],
    ['a disabled administrator', disabledAdmin, 'NOT_FOUND'],
  ])('requireAnyAdminSection: %s -> %s', async (_l, principal, thrown) => {
    mockPrincipal.mockResolvedValue(principal);
    await expect(requireAnyAdminSection()).rejects.toThrow(thrown);
  });

  it('requireAnyAdminSection returns the visible sections', async () => {
    mockPrincipal.mockResolvedValue(bygger);
    expect((await requireAnyAdminSection()).sections.map((s) => s.key)).toEqual(['templates']);
  });

  it('requireAdminSection admits by section and hides the rest (404)', async () => {
    mockPrincipal.mockResolvedValue(bygger);
    await expect(requireAdminSection('templates')).resolves.toBe(bygger);
    await expect(requireAdminSection('users')).rejects.toThrow('NOT_FOUND');
    mockPrincipal.mockResolvedValue(disabledAdmin);
    await expect(requireAdminSection('users')).rejects.toThrow('NOT_FOUND');
    mockPrincipal.mockResolvedValue(null);
    await expect(requireAdminSection('users')).rejects.toThrow('REDIRECT:/?expired=1');
  });

  it.each([
    ['requireAnyAdminSection', () => requireAnyAdminSection()],
    ['requireAdminSection', () => requireAdminSection('users')],
  ] as const)('%s fails closed when the lookup throws, logging without the raw message', async (_n, run) => {
    vi.mocked(safeLogError).mockClear();
    mockPrincipal.mockRejectedValue(new Error('connect ECONNREFUSED postgres://user:secret@db'));
    const err = await run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccessCheckUnavailableError);
    expect((err as Error).message).not.toContain('secret');
    expect(safeLogError).toHaveBeenCalledTimes(1);
  });
});
