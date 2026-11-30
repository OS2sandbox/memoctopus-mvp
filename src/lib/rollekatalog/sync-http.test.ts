import { describe, expect, it } from 'vitest';
import { syncResultResponse } from './sync-http';
import { emptySyncCounts, type SyncResult } from './types';

const result = (over: Partial<SyncResult>): SyncResult => ({ status: 'success', runId: 'run-1', counts: emptySyncCounts(), errorCode: null, ...over });

describe('syncResultResponse', () => {
  it.each([
    [{ status: 'success' }, 200],
    [{ status: 'already_running', runId: null }, 409],
    [{ status: 'aborted', errorCode: 'removal_threshold' }, 502],
    [{ status: 'error', errorCode: 'timeout' }, 502],
    [{ status: 'error', errorCode: 'insecure_url' }, 502],
    [{ status: 'error', errorCode: 'unexpected' }, 500],
    [{ status: 'error', errorCode: null }, 500],
  ] as const)('%j gives %i, no-store, and only status, counts and errorCode', async (over, status) => {
    const res = syncResultResponse(result(over as Partial<SyncResult>), false);
    expect(res.status).toBe(status);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(Object.keys(await res.json()).sort()).toEqual(['counts', 'errorCode', 'status']);
  });

  it('friendly adds the Danish error and code only on failure; already_running without a code says so', async () => {
    expect((await syncResultResponse(result({}), true).json()).error).toBeUndefined();
    const bad = await syncResultResponse(result({ status: 'aborted', errorCode: 'empty_response' }), true).json();
    expect(bad).toMatchObject({ code: 'empty_response', error: expect.stringMatching(/ingen brugere/) });
    const busy = await syncResultResponse(result({ status: 'already_running', runId: null }), true).json();
    expect(busy).toMatchObject({ errorCode: 'already_running', code: 'already_running' });
  });
});
