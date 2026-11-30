import { describe, expect, it } from 'vitest';
import { FAKE_PRINCIPAL_ADMIN, makePrincipal } from '@/test/helpers';
import { canAccessSection, visibleSections } from './admin-sections';
import { ROLE_DEFINITIONS } from './capabilities';
import type { Capability, RoleKey } from './types';

const keys = (capabilities: Capability[], disabled = false) =>
  visibleSections(makePrincipal({ capabilities, disabled })).map((s) => [s.key, s.href, s.label]);

describe('admin sections', () => {
  it.each<[RoleKey, string[][]]>([
    ['bruger', []],
    ['bygger', [['templates', '/admin/skabeloner', 'Centrale skabeloner']]],
    ['admin', [['users', '/admin/brugere', 'Brugere og roller'], ['templates', '/admin/skabeloner', 'Centrale skabeloner'], ['log', '/admin/log', 'Log']]],
  ])('%s sees %j', (role, expected) => {
    expect(keys(ROLE_DEFINITIONS[role].capabilities)).toEqual(expected);
  });

  it('is any-of per section: audit.read opens the log, audit.export alone opens nothing', () => {
    expect(keys(['template.use', 'audit.read']).map(([k]) => k)).toEqual(['log']);
    expect(keys(['template.use', 'audit.export'])).toEqual([]);
  });

  it('shows nothing to a disabled administrator', () => {
    expect(keys(FAKE_PRINCIPAL_ADMIN.capabilities, true)).toEqual([]);
    expect(canAccessSection({ ...FAKE_PRINCIPAL_ADMIN, disabled: true }, 'users')).toBe(false);
    expect(canAccessSection(FAKE_PRINCIPAL_ADMIN, 'nope' as never)).toBe(false);
  });
});
