import { describe, it, expect, vi, beforeEach } from 'vitest';

// redirect()/notFound() throw in Next to halt rendering; mirror that.
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw new Error(`REDIRECT:${url}`); }),
  notFound: vi.fn(() => { throw new Error('NOT_FOUND'); }),
}));
vi.mock('@/lib/authz/guard', () => ({ getPrincipalForServerComponent: vi.fn() }));
vi.mock('@/components/admin/AdminNav', () => ({ AdminNav: () => null }));
vi.mock('@/components/layout/AccessUnavailable', () => ({ AccessUnavailable: () => null }));
vi.mock('@/lib/audit/safe-log', () => ({ safeLogError: vi.fn() }));

import AdminLayout from './layout';
import { getPrincipalForServerComponent } from '@/lib/authz/guard';
import { ToastProvider } from '@/components/ui/toast';
import { AccessUnavailable } from '@/components/layout/AccessUnavailable';
import { FAKE_PRINCIPAL_ADMIN, makePrincipal } from '@/test/helpers';

const mockPrincipal = vi.mocked(getPrincipalForServerComponent);
beforeEach(() => mockPrincipal.mockReset());

type El = { type: unknown; props: { children?: unknown; sections?: object[]; embedded?: boolean } };

// Section visibility per capability is page-gate.test.ts's job; this is the layout's wiring.
describe('(app)/admin layout — server-side gate', () => {
  it('wraps the area in toasts and passes only serialisable nav fields of the visible sections', async () => {
    mockPrincipal.mockResolvedValueOnce(FAKE_PRINCIPAL_ADMIN);
    const el = (await AdminLayout({ children: 'CONTENT' })) as unknown as El;
    expect(el.type).toBe(ToastProvider);
    const nav = (el.props.children as El[])[0].props.children as El;
    expect(nav.props.sections).toEqual([
      { key: 'users', href: '/admin/brugere', label: expect.any(String) },
      { key: 'templates', href: '/admin/skabeloner', label: expect.any(String) },
      { key: 'log', href: '/admin/log', label: expect.any(String) },
    ]);
  });

  it('shows the fail-closed retry screen (not the generic error page) when the principal lookup fails', async () => {
    mockPrincipal.mockRejectedValueOnce(new Error('connection refused'));
    const el = (await AdminLayout({ children: 'CONTENT' })) as unknown as El;
    expect(el.type).toBe(AccessUnavailable);
    expect(el.props.embedded).toBe(true);
  });

  it('still lets redirect and notFound through', async () => {
    mockPrincipal.mockResolvedValueOnce(null);
    await expect(AdminLayout({ children: null })).rejects.toThrow('REDIRECT:/?expired=1');
    mockPrincipal.mockResolvedValueOnce(makePrincipal());
    await expect(AdminLayout({ children: null })).rejects.toThrow('NOT_FOUND');
  });
});
