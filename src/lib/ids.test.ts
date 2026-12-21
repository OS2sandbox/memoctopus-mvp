import { describe, it, expect } from 'vitest';
import { asEntityUuid, isUuid } from './ids';

const UUID = '11111111-2222-4333-8444-555555555555';

describe('asEntityUuid / isUuid', () => {
  it('accepts a well-formed UUID in either case', () => {
    expect(asEntityUuid(UUID)).toBe(UUID);
    expect(isUuid(UUID.toUpperCase())).toBe(true);
  });

  it.each(['meet-1', '', ` ${UUID}`, `${UUID}\n`, '../../etc/passwd', undefined, null, 42, { toString: () => UUID }])(
    'rejects %j so arbitrary client values never become an entity id',
    (v) => expect(asEntityUuid(v)).toBeUndefined(),
  );
});
