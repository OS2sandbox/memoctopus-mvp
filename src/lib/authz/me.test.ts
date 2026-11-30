import { describe, it, expect } from 'vitest';
import { isMeResponse, visibleSectionsForMe, type MeResponse } from './me';

const base: MeResponse = {
  user: { id: 'u1', name: 'Anne', email: 'a@example.dk' },
  roles: ['bruger'],
  capabilities: ['template.use'],
  source: 'local',
  readOnly: false,
  requireRoleToLogin: false,
};

describe('isMeResponse', () => {
  it.each(['local', 'rollekatalog', 'claims'] as const)('accepts a well-formed body with source %s', (source) => {
    expect(isMeResponse({ ...base, source })).toBe(true);
  });

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['no user', { ...base, user: undefined }],
    ['roles not an array', { ...base, roles: 'bruger' }],
    ['capabilities missing', { ...base, capabilities: undefined }],
    ['unknown source', { ...base, source: 'baseline' }],
    ['readOnly not boolean', { ...base, readOnly: 'false' }],
  ])('rejects %s', (_label, value) => {
    expect(isMeResponse(value)).toBe(false);
  });
});

it('visibleSectionsForMe derives the sections from the capabilities', () => {
  expect(visibleSectionsForMe(base)).toEqual([]);
  const me: MeResponse = { ...base, capabilities: ['template.use', 'access.manage'] };
  expect(visibleSectionsForMe(me).map((s) => s.key)).toEqual(['users']);
});
