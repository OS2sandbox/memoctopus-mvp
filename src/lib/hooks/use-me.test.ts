// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useMe } from './use-me';

const ME = {
  user: { id: 'u1', name: 'Anne', email: 'a@example.dk' },
  roles: ['bruger'],
  capabilities: ['template.use'],
  source: 'local',
  readOnly: false,
};
const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

async function settled() {
  const hook = renderHook(() => useMe());
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  return hook;
}

describe('useMe', () => {
  it('loads /api/me, starting with no data, and refetches on reload', async () => {
    fetchMock.mockImplementation(() => json(ME));
    const { result } = renderHook(() => useMe());
    expect(result.current).toMatchObject({ data: null, loading: true, error: null });
    await waitFor(() => expect(result.current.data?.user.id).toBe('u1'));
    expect(fetchMock).toHaveBeenCalledWith('/api/me');
    act(() => result.current.reload());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['an HTTP failure', () => json({ error: 'Forbidden' }, 403)],
    ['a network failure', () => Promise.reject(new Error('offline'))],
    ['a malformed body', () => json({ hello: 'world' })],
  ])('never exposes data on %s, only a Danish error', async (_n, impl) => {
    fetchMock.mockImplementation(impl);
    const { result } = await settled();
    expect(result.current.data).toBeNull();
    expect(result.current.error).toBe('Kunne ikke hente dine rettigheder.');
  });

  it('does not update state after unmount', async () => {
    let resolve!: (r: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>((r) => (resolve = r)));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { unmount } = renderHook(() => useMe());
    unmount();
    resolve(new Response(JSON.stringify(ME), { status: 200 }));
    await new Promise((r) => setTimeout(r, 0));
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
