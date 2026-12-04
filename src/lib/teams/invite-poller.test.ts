import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockConnect = vi.fn();
vi.mock('@/lib/db', () => ({ pool: { connect: (...a: unknown[]) => mockConnect(...a) }, db: {} }));
vi.mock('@/lib/auth/providers', () => ({ teamsInviteConfig: vi.fn() }));
vi.mock('./invite-mailbox', () => ({ processInvites: vi.fn() }));

import { teamsInviteConfig } from '@/lib/auth/providers';
import { processInvites } from './invite-mailbox';
import { startInvitePoller } from './invite-poller';

const mockConfig = vi.mocked(teamsInviteConfig);
const mockProcess = vi.mocked(processInvites);
const CONFIG = { mailbox: 'os2taletiltekst@syddjurs.dk' };

function client(locked: boolean) {
  const query = vi.fn(async (sql: string, _params?: unknown[]) =>
    sql.includes('pg_try_advisory_lock') ? { rows: [{ locked }] } : { rows: [] },
  );
  return { query, release: vi.fn(), on: vi.fn(), removeListener: vi.fn() };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockConfig.mockReturnValue(CONFIG);
  mockProcess.mockResolvedValue(undefined);
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Outside the test environment, where the poller may run. */
function production() {
  vi.stubEnv('VITEST', '');
  vi.stubEnv('NODE_ENV', 'production');
}

describe('startInvitePoller', () => {
  it.each([
    { name: 'under test', setup: () => {} },
    { name: 'without an invite mailbox', setup: () => { production(); mockConfig.mockReturnValue(null); } },
    { name: 'when TEAMS_POLLER_DISABLED is true', setup: () => { production(); vi.stubEnv('TEAMS_POLLER_DISABLED', 'true'); } },
  ])('does not start $name', ({ setup }) => {
    setup();
    const spy = vi.spyOn(global, 'setInterval');

    startInvitePoller()();

    expect(spy).not.toHaveBeenCalled();
  });

  it('every minute takes its lock, processes the mailbox and unlocks', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-01T09:00:00Z') });
    production();
    const c = client(true);
    mockConnect.mockResolvedValue(c);

    const stop = startInvitePoller();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(mockProcess).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    stop();

    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(mockProcess).toHaveBeenCalledWith(CONFIG, new Date('2026-12-01T09:01:00Z'));
    const [lock, unlock] = c.query.mock.calls;
    expect(lock[0]).toBe('SELECT pg_try_advisory_lock($1) AS locked');
    expect(unlock).toEqual(['SELECT pg_advisory_unlock($1)', lock[1]]);
    expect(c.release).toHaveBeenCalledTimes(1);
  });

  it('skips the tick while another instance holds the lock', async () => {
    vi.useFakeTimers();
    production();
    const c = client(false);
    mockConnect.mockResolvedValue(c);

    const stop = startInvitePoller();
    await vi.advanceTimersByTimeAsync(60_000);
    stop();

    expect(mockProcess).not.toHaveBeenCalled();
    expect(c.release).toHaveBeenCalledTimes(1);
  });

  it('unlocks even when the tick throws', async () => {
    vi.useFakeTimers();
    production();
    const c = client(true);
    mockConnect.mockResolvedValue(c);
    mockProcess.mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const stop = startInvitePoller();
    await vi.advanceTimersByTimeAsync(60_000);
    stop();

    expect(c.query).toHaveBeenLastCalledWith('SELECT pg_advisory_unlock($1)', expect.any(Array));
    expect(c.release).toHaveBeenCalledTimes(1);
  });

  it('survives the lock connection dropping mid-tick, and discards that client', async () => {
    vi.useFakeTimers();
    production();
    const c = client(true);
    mockConnect.mockResolvedValue(c);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockProcess.mockImplementation(async () => {
      const [, onError] = c.on.mock.calls.find(([event]) => event === 'error')!;
      onError(new Error('connection terminated'));
    });

    const stop = startInvitePoller();
    await vi.advanceTimersByTimeAsync(60_000);
    stop();

    expect(c.removeListener).toHaveBeenCalledWith('error', expect.any(Function));
    expect(c.release).toHaveBeenCalledWith(true);
  });

  it('starting it again while it runs returns the running stop function, with no second timer', () => {
    vi.useFakeTimers();
    production();
    const spy = vi.spyOn(global, 'setInterval');

    const stop = startInvitePoller();
    const again = startInvitePoller();
    stop();
    const restarted = startInvitePoller();
    restarted();

    expect(again).toBe(stop);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
