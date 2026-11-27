// Whether a Rollekatalog (user, role) assignment becomes a role row. No role is tied to org
// units, so a row is always unscoped; what remains is the rule for the administrator role.
// Pure: the caller (mapper.ts) passes the configuration in.
import { isOrgUnitConstraintType, type ScopeConstraint, type ScopeInput } from './types';

const hasValue = (c: ScopeConstraint) => c.constraintValues.some((v) => v.trim() !== '');

/**
 * bruger and bygger always yield a row, whatever their constraints. admin ignores org-unit
 * constraints and needs `globalRoles`; an admin assignment with a non-empty constraint of an
 * UNRECOGNISED type (KLE, a future type) and no org-unit value is restricted in a way we cannot
 * read, so it gets no row (fail closed).
 */
export function deriveScope(input: ScopeInput): boolean {
  if (input.roleKey !== 'admin') return true;
  const orgUnit = input.constraints.some((c) => isOrgUnitConstraintType(c.constraintType) && hasValue(c));
  const unreadable =
    input.hasUnrecognisedConstraints === true ||
    input.constraints.some((c) => !isOrgUnitConstraintType(c.constraintType) && hasValue(c));
  if (unreadable && !orgUnit) return false;
  return input.globalRoles.includes(input.roleKey);
}
