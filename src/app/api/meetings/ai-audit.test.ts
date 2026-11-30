import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockRecord = vi.hoisted(() => vi.fn());
vi.mock('@/lib/audit/record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audit/record')>()),
  recordServerEvent: mockRecord,
}));

import { __resetLiveAudio, elapsedMs, emitAudit, emitLiveAudioUpload, outcomeCodeOf } from './ai-audit';

const UUID = '11111111-2222-4333-8444-555555555555';

beforeEach(() => {
  mockRecord.mockReset().mockResolvedValue({ status: 'stored' });
  __resetLiveAudio();
});

class TimeoutError extends Error {
  name = 'TimeoutError';
}
class AbortError extends Error {
  name = 'AbortError';
}
class SecretLeakError extends Error {
  name = 'SecretLeakError';
}
const err = (extra: Record<string, unknown>) => Object.assign(new Error('the secret transcript text'), extra);

describe('outcomeCodeOf (a closed set, never a string the upstream chose)', () => {
  it.each([
    [err({ status: 429 }), 'http_429'],
    [{ response: { status: 503 } }, 'http_503'],
    [err({ status: 502, code: 'ECONNRESET' }), 'http_502'],
    [err({ code: 'ETIMEDOUT' }), 'timeout'],
    [err({ code: 'UND_ERR_HEADERS_TIMEOUT' }), 'timeout'],
    [new TimeoutError('the secret transcript text'), 'timeout'],
    [new AbortError('x'), 'timeout'],
    [err({ code: 'ECONNREFUSED' }), 'network'],
    [err({ code: 'EAI_AGAIN' }), 'network'],
    [err({ code: 'rate_limit_exceeded' }), 'unknown'],
    [err({ code: 'attacker-chosen:1234' }), 'unknown'],
    [err({ code: 'has spaces in it' }), 'unknown'],
    [new SecretLeakError('the secret transcript text'), 'unknown'],
    ['plain string with content', 'unknown'],
    [null, 'unknown'],
    [err({ status: 99999 }), 'unknown'],
    [err({ status: 'oops' }), 'unknown'],
  ])('%o -> %s', (input, code) => {
    expect(outcomeCodeOf(input)).toBe(code);
  });

  it('elapsedMs is never negative', () => {
    expect(elapsedMs(Date.now() + 10_000)).toBe(0);
  });
});

describe('emitAudit / emitLiveAudioUpload', () => {
  const req = { headers: new Headers() };
  const ev = (over = {}) => ({ actorUserId: 'u1', entityId: UUID, outcome: 'success' as const, bytes: 50_000, durationMs: 300, ...over });

  it('forwards the request and the event to recordServerEvent', async () => {
    await emitAudit(req, { type: 'export.download', actorUserId: 'u', details: { format: 'pdf' } });
    expect(mockRecord).toHaveBeenCalledExactlyOnceWith(req, expect.objectContaining({ type: 'export.download' }));
  });

  it('emits live audio.upload at most once per person, meeting and outcome per 5 minutes, with that utterance size', () => {
    vi.useFakeTimers();
    try {
      const t = 1_000_000;
      const WINDOW = 5 * 60_000;
      vi.setSystemTime(t);
      emitLiveAudioUpload(req, ev());
      expect(mockRecord.mock.calls[0][1]).toMatchObject({ type: 'audio.upload', actorUserId: 'u1', entityId: UUID, details: { channel: 'live', bytes: 50_000, durationMs: 300 } });
      vi.setSystemTime(t + WINDOW - 1);
      emitLiveAudioUpload(req, ev({ bytes: 2 }));
      expect(mockRecord).toHaveBeenCalledTimes(1);
      vi.setSystemTime(t + WINDOW);
      emitLiveAudioUpload(req, ev({ bytes: 3 }));
      expect(mockRecord.mock.calls[1][1].details.bytes).toBe(3);
      // Another meeting, another person and a failure are separate keys.
      emitLiveAudioUpload(req, ev({ entityId: '22222222-2222-4333-8444-555555555555' }));
      emitLiveAudioUpload(req, ev({ actorUserId: 'u2' }));
      emitLiveAudioUpload(req, ev({ outcome: 'error', outcomeCode: 'http_502' }));
      expect(mockRecord).toHaveBeenCalledTimes(5);
      expect(mockRecord.mock.calls[4][1]).toMatchObject({ outcome: 'error', details: { outcomeCode: 'http_502' } });
    } finally {
      vi.useRealTimers();
    }
  });
});
