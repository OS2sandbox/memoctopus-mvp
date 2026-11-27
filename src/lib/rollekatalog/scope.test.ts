import { describe, expect, it } from 'vitest';
import { deriveScope } from './scope';
import type { ScopeConstraint, ScopeInput } from './types';

const OU = (...v: string[]): ScopeConstraint => ({ constraintType: 'http://digital-identity.dk/constraints/orgunit/1', constraintValues: v });
const KOMBIT: ScopeConstraint = { constraintType: 'http://sts.kombit.dk/constraints/orgenhed/1', constraintValues: ['a'] };
const KLE: ScopeConstraint = { constraintType: 'http://sts.kombit.dk/constraints/KLE/1', constraintValues: ['27.45.00'] };
const BLANK_KLE: ScopeConstraint = { ...KLE, constraintValues: ['', '  '] };
const FUTURE: ScopeConstraint = { constraintType: 'http://example.test/constraints/future/1', constraintValues: ['x'] };

const grants = (over: Partial<ScopeInput> & Pick<ScopeInput, 'roleKey'>) => deriveScope({ constraints: [], globalRoles: ['admin'], ...over });

describe('deriveScope', () => {
  it.each([[[]], [[OU('a')]], [[OU('b', 'a'), KOMBIT]], [[OU()]], [[KLE]], [[FUTURE]]])(
    'bruger and bygger always get a row, whatever the constraints and GLOBAL_ROLES (%j)',
    (constraints) => {
      for (const roleKey of ['bruger', 'bygger'] as const) {
        expect(grants({ roleKey, constraints, globalRoles: [] })).toBe(true);
        expect(grants({ roleKey, constraints, hasUnrecognisedConstraints: true })).toBe(true);
      }
    },
  );

  it.each([
    ['no constraint', {}, true],
    ['org-unit constraints (ignored)', { constraints: [OU('a', 'b')] }, true],
    ['an org-unit value next to KLE', { constraints: [KLE, OU('a')] }, true],
    ['a blank-valued KLE constraint (no constraint)', { constraints: [BLANK_KLE] }, true],
    ['not in GLOBAL_ROLES', { globalRoles: [] }, false],
    ['not in GLOBAL_ROLES, with a constraint', { constraints: [OU('a')], globalRoles: ['bygger'] }, false],
    ['only a KLE constraint (unreadable: fail closed)', { constraints: [KLE] }, false],
    ['only an unknown type', { constraints: [FUTURE] }, false],
    ['the unrecognised-constraint flag from the schemas', { hasUnrecognisedConstraints: true }, false],
  ] as const)('admin with %s: %s', (_label, over, expected) => {
    expect(grants({ roleKey: 'admin', ...(over as Partial<ScopeInput>) })).toBe(expected);
  });
});
