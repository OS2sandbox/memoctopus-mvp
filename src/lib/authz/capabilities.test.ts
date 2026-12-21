import { describe, expect, it } from 'vitest';
import { FAKE_PRINCIPAL_ADMIN } from '@/test/helpers';
import { ROLE_DEFINITIONS, buildPrincipalFromAssignments } from './capabilities';
import { hasAnyCapability, hasCapability } from './permissions';
import { CAPABILITIES, ROLE_KEYS, type RoleAssignmentRow } from './types';

const NOW = new Date('2026-06-15T12:00:00Z');
const build = (assignments: RoleAssignmentRow[], opts: { requireRoleToLogin?: boolean; disabled?: boolean } = {}) =>
  buildPrincipalFromAssignments({
    userId: 'u1',
    directoryUserUuid: 'd1',
    disabled: opts.disabled ?? false,
    assignments,
    now: NOW,
    requireRoleToLogin: opts.requireRoleToLogin ?? false,
  });

describe('role matrix tripwire', () => {
  // Pinned as literals on purpose: changing the matrix must be a conscious edit here too.
  it('pins roles, capabilities and the full role -> capabilities matrix', () => {
    expect([...ROLE_KEYS]).toEqual(['bruger', 'bygger', 'admin']);
    const all = ['template.use', 'template.manage', 'template.manage_all', 'audit.read', 'audit.export', 'access.manage', 'sync.run'];
    expect([...CAPABILITIES]).toEqual(all);
    expect(ROLE_DEFINITIONS).toEqual({
      bruger: { capabilities: ['template.use'] },
      bygger: { capabilities: ['template.use', 'template.manage'] },
      admin: { capabilities: all },
    });
  });
});

describe('buildPrincipalFromAssignments', () => {
  it('gives an assignment-less user the bruger baseline, or nothing when a role is required', () => {
    expect(build([])).toMatchObject({ userId: 'u1', directoryUserUuid: 'd1', roles: ['bruger'], capabilities: ['template.use'], source: 'baseline' });
    expect(build([], { requireRoleToLogin: true })).toMatchObject({ roles: [], capabilities: [] });
    expect(build([{ roleKey: 'bygger' }], { requireRoleToLogin: true }).capabilities).toEqual(['template.use', 'template.manage']);
  });

  it('merges grants without duplicates', () => {
    const p = build([{ roleKey: 'bygger' }, { roleKey: 'bygger' }, { roleKey: 'admin' }]);
    expect(p.roles).toEqual(['bruger', 'bygger', 'admin']);
    expect(p.capabilities).toEqual([...CAPABILITIES]);
  });

  it('uses a half-open interval: active from startDate, over at stopDate', () => {
    expect(build([{ roleKey: 'admin', startDate: NOW }]).roles).toContain('admin');
    expect(build([{ roleKey: 'admin', stopDate: NOW }]).roles).not.toContain('admin');
    expect(build([{ roleKey: 'admin', startDate: new Date('2026-07-01T00:00:00Z') }]).roles).not.toContain('admin');
  });

  it('fails closed: a disabled user gets nothing, unknown and removed (tt-*) role keys grant nothing', () => {
    expect(build([{ roleKey: 'admin' }], { disabled: true })).toMatchObject({ disabled: true, roles: [], capabilities: [] });
    const unknown = ['tt-superman', '', 'ADMIN', 'tt-bruger', 'tt-skabelonansvarlig', 'tt-logleser', 'tt-administrator'];
    expect(build(unknown.map((roleKey) => ({ roleKey })), { requireRoleToLogin: true })).toMatchObject({ roles: [], capabilities: [] });
  });

  it('hasCapability denies a disabled principal whatever its list says; hasAnyCapability is any-of', () => {
    const disabled = { ...FAKE_PRINCIPAL_ADMIN, disabled: true };
    for (const cap of CAPABILITIES) expect(hasCapability(disabled, cap)).toBe(false);
    const bruger = build([]);
    expect(hasAnyCapability(bruger, ['access.manage', 'template.use'])).toBe(true);
    expect(hasAnyCapability(bruger, ['access.manage', 'sync.run'])).toBe(false);
    expect(hasAnyCapability(bruger, [])).toBe(false);
  });
});
