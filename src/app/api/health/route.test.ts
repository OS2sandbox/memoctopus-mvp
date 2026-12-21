import { describe, it, expect, vi, beforeEach } from 'vitest';

const providers = vi.hoisted(() => ({
  enabledAuthProviders: vi.fn(() => [] as unknown[]),
  emailPasswordEnabled: vi.fn(() => false),
}));
vi.mock('@/lib/auth/providers', () => providers);

import { GET } from './route';

describe('GET /api/health', () => {
  beforeEach(() => {
    providers.enabledAuthProviders.mockReturnValue([{ kind: 'social', id: 'microsoft', label: 'Microsoft' }]);
    providers.emailPasswordEnabled.mockReturnValue(false);
  });

  it('returns 200 with status ok and signIn ok when a provider is usable', async () => {
    const res = GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', signIn: 'ok' });
  });

  it('says signIn none, still 200, when no provider is usable and password sign-in is off (a broken AUTH_CONFIG_FILE)', async () => {
    providers.enabledAuthProviders.mockReturnValue([]);
    const res = GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', signIn: 'none' });
  });

  it('counts password sign-in as a way in', async () => {
    providers.enabledAuthProviders.mockReturnValue([]);
    providers.emailPasswordEnabled.mockReturnValue(true);
    expect(await GET().json()).toEqual({ status: 'ok', signIn: 'ok' });
  });

  it('says signIn error, still 200, when the configuration cannot be read', async () => {
    providers.enabledAuthProviders.mockImplementation(() => { throw new Error('bad ACCESS_SOURCE'); });
    expect(await GET().json()).toEqual({ status: 'ok', signIn: 'error' });
  });
});
