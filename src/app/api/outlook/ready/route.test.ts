import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({ pool: {}, db: {} }));
vi.mock('@/lib/auth', () => ({ auth: { api: {} } }));
vi.mock('@/lib/outlook/addin-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/outlook/addin-auth')>()),
  authenticateAddinRequest: vi.fn(),
}));
vi.mock('@/lib/teams/invite-store', () => ({ userIdForEmail: vi.fn() }));
vi.mock('@/lib/teams/graph-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/teams/graph-client')>()),
  getGraphAccessToken: vi.fn(),
}));

import { GET } from './route';
import { AddinAuthError, authenticateAddinRequest } from '@/lib/outlook/addin-auth';
import { GraphError, getGraphAccessToken } from '@/lib/teams/graph-client';
import { userIdForEmail } from '@/lib/teams/invite-store';

const mockAuth = vi.mocked(authenticateAddinRequest);
const mockToken = vi.mocked(getGraphAccessToken);
const mockByEmail = vi.mocked(userIdForEmail);

function get(email: string | null = 'anna@syddjurs.dk') {
  const query = email === null ? '' : `?email=${encodeURIComponent(email)}`;
  return GET(
    new Request(`http://localhost/api/outlook/ready${query}`, { headers: { authorization: 'Bearer a.b.c' } }) as never,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue('user-1');
  mockToken.mockResolvedValue('graph-token');
  mockByEmail.mockResolvedValue('user-1');
});

describe('GET /api/outlook/ready', () => {
  it('says the user can be switched on when the add-in login and the Graph grant both hold', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ready: true });
    expect(mockToken).toHaveBeenCalledWith('user-1');
    expect(mockByEmail).toHaveBeenCalledWith('anna@syddjurs.dk');
  });

  it.each([
    { name: 'another user', match: 'user-2' },
    { name: 'nobody', match: null },
  ])('refuses when the Outlook address finds $name, as the invite mailbox would', async ({ match }) => {
    mockByEmail.mockResolvedValue(match);
    const res = await get();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'email_mismatch' });
  });

  it('refuses a request without the Outlook address', async () => {
    const res = await get(null);
    expect(res.status).toBe(400);
    expect(mockByEmail).not.toHaveBeenCalled();
  });

  it.each([
    ['no_account', 403],
    ['not_allowed', 403],
  ] as const)('refuses with the add-in\'s %s answer, without asking Graph', async (code, status) => {
    mockAuth.mockRejectedValue(new AddinAuthError(code));
    const res = await get();
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: code, message: new AddinAuthError(code).message });
    expect(mockToken).not.toHaveBeenCalled();
  });

  it.each(['reauth_required', 'consent_required'] as const)(
    'refuses with %s when the stored Microsoft grant cannot give a Graph token',
    async (code) => {
      mockToken.mockRejectedValue(new GraphError(code, 'Log ind med Microsoft igen.', { status: 403 }));
      const res = await get();
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: code, message: 'Log ind med Microsoft igen.' });
    },
  );
});
