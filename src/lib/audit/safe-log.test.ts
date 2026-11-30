import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeError, safeLogError } from './safe-log';

afterEach(() => vi.restoreAllMocks());

const LEAK = 'Vi skal tale om sagen om Jensens barn.';

describe('describeError / safeLogError (never the message, body, cause or stack)', () => {
  it.each([
    [Object.assign(new Error(LEAK), { name: 'APIError', status: 429, code: 'rate_limit_exceeded' }), { name: 'APIError', status: 429, code: 'rate_limit_exceeded' }],
    [Object.assign(new Error('x'), { statusCode: 502 }), { name: 'Error', status: 502, code: undefined }],
    [Object.assign(new Error('x'), { response: { status: 503 } }), { name: 'Error', status: 503, code: undefined }],
    [Object.assign(new Error('x'), { name: 'Bad name with spaces', status: '429', code: LEAK }), { name: 'Error', status: undefined, code: undefined }],
    [Object.assign(new Error('x'), { status: 99 }), { name: 'Error', status: undefined, code: undefined }],
    [LEAK, { name: 'string', status: undefined, code: undefined }],
    [null, { name: 'object', status: undefined, code: undefined }],
  ])('describes %o by name, numeric status and short code only', (err, info) => {
    expect(describeError(err)).toEqual(info);
  });

  it('logs one content-free line and omits absent parts', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = Object.assign(new Error(LEAK), { name: 'BadRequestError', status: 400, code: 'context_length_exceeded', body: LEAK, cause: new Error(LEAK) });
    safeLogError('minutes', err, 'req-1');
    safeLogError('x', new TypeError(LEAK));
    expect(spy.mock.calls).toEqual([['[minutes] name=BadRequestError status=400 code=context_length_exceeded requestId=req-1'], ['[x] name=TypeError']]);
  });
});
