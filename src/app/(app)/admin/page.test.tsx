import { describe, it, expect, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw new Error(`REDIRECT:${url}`); }),
  notFound: vi.fn(() => { throw new Error('NOT_FOUND'); }),
}));
vi.mock('@/lib/authz/guard', () => ({ getPrincipalForServerComponent: vi.fn() }));
vi.mock('@/lib/audit/safe-log', () => ({ safeLogError: vi.fn() }));

import AdminIndexPage from './page';
import { getPrincipalForServerComponent } from '@/lib/authz/guard';
import { FAKE_PRINCIPAL_ADMIN, makePrincipal } from '@/test/helpers';

// Which sections a principal sees (and 404 / sign-in redirect) is covered in page-gate.test.ts.
describe('/admin index redirects to the first section the principal may open', () => {
  it.each([
    ['an administrator', FAKE_PRINCIPAL_ADMIN, 'REDIRECT:/admin/brugere'],
    ['a log reader', makePrincipal({ capabilities: ['template.use', 'audit.read'] }), 'REDIRECT:/admin/log'],
    ['a user without any admin section', makePrincipal(), 'NOT_FOUND'],
  ])('%s', async (_label, principal, outcome) => {
    vi.mocked(getPrincipalForServerComponent).mockResolvedValue(principal);
    await expect(AdminIndexPage()).rejects.toThrow(outcome);
  });
});
