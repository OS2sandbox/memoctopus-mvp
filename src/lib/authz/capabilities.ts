import {
  CAPABILITIES,
  ROLE_KEYS,
  type Capability,
  type Principal,
  type RoleAssignmentRow,
  type RoleKey,
} from './types';

interface RoleDefinition {
  capabilities: Capability[];
}

// The one place the role matrix lives. Exhaustive Record: adding a RoleKey
// without an entry here is a compile error.
export const ROLE_DEFINITIONS: Record<RoleKey, RoleDefinition> = {
  'bruger': {
    capabilities: ['template.use'],
  },
  // Creates central templates, shares them with any unit (or role/group) and manages the
  // ones they created themselves (src/lib/skabeloner/central.ts). Not tied to org units.
  'bygger': {
    capabilities: ['template.use', 'template.manage'],
  },
  'admin': {
    capabilities: [...CAPABILITIES],
  },
};

export function isRoleKey(value: string): value is RoleKey {
  return (ROLE_KEYS as readonly string[]).includes(value);
}

interface BuildPrincipalInput {
  userId: string;
  directoryUserUuid: string | null;
  disabled: boolean;
  assignments: RoleAssignmentRow[];
  now: Date;
  requireRoleToLogin: boolean;
  /** Where the assignments came from; defaults to 'baseline' when there are none. */
  source?: 'local' | 'rollekatalog' | 'claims';
}

function isActive(a: RoleAssignmentRow, now: Date): boolean {
  // [startDate, stopDate): a grant that stops "now" is already over.
  if (a.startDate && a.startDate.getTime() > now.getTime()) return false;
  if (a.stopDate && a.stopDate.getTime() <= now.getTime()) return false;
  return true;
}

/**
 * Pure resolver: assignment rows in, Principal out. No DB, no clock, no env,
 * so the whole authorisation matrix is unit-testable.
 */
export function buildPrincipalFromAssignments(input: BuildPrincipalInput): Principal {
  const { userId, directoryUserUuid, disabled, assignments, now, requireRoleToLogin } = input;

  if (disabled) {
    return {
      userId,
      directoryUserUuid,
      roles: [],
      capabilities: [],
      disabled: true,
      source: input.source ?? 'baseline',
    };
  }

  const active = assignments.filter(
    (a): a is RoleAssignmentRow & { roleKey: RoleKey } => isRoleKey(a.roleKey) && isActive(a, now),
  );

  const roles = new Set<RoleKey>(active.map((a) => a.roleKey));
  if (!requireRoleToLogin) roles.add('bruger');

  const capabilities = new Set<Capability>([...roles].flatMap((role) => ROLE_DEFINITIONS[role].capabilities));

  return {
    userId,
    directoryUserUuid,
    roles: ROLE_KEYS.filter((r) => roles.has(r)),
    capabilities: CAPABILITIES.filter((c) => capabilities.has(c)),
    disabled: false,
    source: active.length > 0 ? (input.source ?? 'local') : 'baseline',
  };
}
