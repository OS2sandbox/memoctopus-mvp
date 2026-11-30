import {
  CAPABILITIES,
  ROLE_KEYS,
  type Capability,
  type Principal,
  type RoleAssignmentRow,
  type RoleKey,
} from './types';

// The one place the role matrix lives (exhaustive: a RoleKey without an entry is a compile error).
// A bygger manages the central templates they created themselves (src/lib/skabeloner/central.ts).
export const ROLE_DEFINITIONS: Record<RoleKey, { capabilities: Capability[] }> = {
  bruger: { capabilities: ['template.use'] },
  bygger: { capabilities: ['template.use', 'template.manage'] },
  admin: { capabilities: [...CAPABILITIES] },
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
  source?: 'local' | 'rollekatalog' | 'claims';
}

function isActive(a: RoleAssignmentRow, now: Date): boolean {
  // [startDate, stopDate): a grant that stops "now" is already over.
  if (a.startDate && a.startDate.getTime() > now.getTime()) return false;
  if (a.stopDate && a.stopDate.getTime() <= now.getTime()) return false;
  return true;
}

/** Pure resolver: assignment rows in, Principal out (no DB, clock or env). */
export function buildPrincipalFromAssignments(input: BuildPrincipalInput): Principal {
  const { userId, directoryUserUuid, disabled, assignments, now, requireRoleToLogin } = input;

  if (disabled) {
    return { userId, directoryUserUuid, roles: [], capabilities: [], disabled: true, source: input.source ?? 'baseline' };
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
