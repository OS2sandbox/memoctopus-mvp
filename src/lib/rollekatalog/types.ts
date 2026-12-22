// Shared Rollekatalog types and pure helpers: no I/O, no server imports.
import type { RoleKey } from '@/lib/authz/types';
import type { SyncKind } from './config';

/** Counters of one sync run, stored in sync_runs.counts (operators and the UI read these keys). Counts only, never data. */
export const SYNC_COUNT_KEYS = [
  'usersUpserted',
  // Mirrored users missing from the fetch, plus users disabled in Rollekatalog.
  'usersDisabled',
  // better-auth sessions deleted because their linked directory user is disabled.
  'sessionsRevoked',
  'orgUnitsUpserted',
  // Units stored with parent_uuid NULL because the parent was not in the fetch.
  'orgUnitsOrphaned',
  'orgUnitCyclesBroken',
  'assignmentsUpserted',
  'assignmentsRemoved',
  // roleIdentifier is not one of our three roles.
  'assignmentsIgnoredRole',
  'assignmentsSkippedUnknownUser',
  // Role assignments that may not become a row (fail closed).
  'assignmentsWithoutScope',
  // Rows dropped for failing validation; a dropped user is simply absent from the fetch.
  'usersSkippedInvalid',
  'orgUnitsSkippedInvalid',
  'assignmentRowsSkippedInvalid',
  // Position entries of a user dropped for a wrong shape (the user itself is kept).
  'membershipsSkippedInvalid',
] as const;

export type SyncCounts = Record<(typeof SYNC_COUNT_KEYS)[number], number>;

export function emptySyncCounts(): SyncCounts {
  return Object.fromEntries(SYNC_COUNT_KEYS.map((k) => [k, 0])) as SyncCounts;
}

/**
 * aborted = a safety guard stopped it before any write; error = fetch/apply failed and the mirror is
 * unchanged; already_running = another run holds the advisory lock (no sync_runs row). sync_runs.status
 * stores both aborted and error as 'failed'.
 */
export interface SyncResult {
  status: 'success' | 'aborted' | 'error' | 'already_running';
  /** The sync_runs row id; null for already_running. */
  runId: string | null;
  counts: SyncCounts;
  /** A short code ('timeout', 'empty_response', 'removal_threshold', ...); null on success. */
  errorCode: string | null;
}

export interface SyncRunSummary {
  id: string;
  startedAt: Date;
  finishedAt: Date | null;
  status: 'running' | 'success' | 'failed';
  counts: SyncCounts | null;
  errorCode: string | null;
}

export interface RunSyncOptions {
  trigger: 'cron' | 'manual';
  /** Bypass the removal threshold (admin button only). The empty-response guard still applies. */
  force?: boolean;
  /**
   * From syncKindFor(). 'org_only' (claims mode) mirrors units and memberships only, with the ORG key: role
   * assignments are neither fetched nor written, and nobody is disabled or logged out (the login decides who gets in).
   */
  kind: SyncKind;
  /** Ignored by runSync: the audit actor is recorded by recordIntegrationRun (run-audit.ts). */
  actorUserId?: string | null;
}

/** Constraint type entityIds that carry org-unit uuids (from the OS2rollekatalog 2026r4 source, not seen live). */
const ORG_UNIT_CONSTRAINT_TYPES = ['http://digital-identity.dk/constraints/orgunit/1', 'http://sts.kombit.dk/constraints/orgenhed/1'];

export function isOrgUnitConstraintType(entityId: string): boolean {
  return ORG_UNIT_CONSTRAINT_TYPES.includes(entityId.trim());
}

export interface ScopeConstraint {
  constraintType: string;
  constraintValues: readonly string[];
}

export interface ScopeInput {
  roleKey: RoleKey;
  /** All constraints of the (user, role) assignments, duplicate entries concatenated. */
  constraints: readonly ScopeConstraint[];
  /** An assignment carried a non-empty constraint of a type we do not recognise (the schemas keep only this flag). */
  hasUnrecognisedConstraints?: boolean;
  /** ROLLEKATALOG_GLOBAL_ROLES. */
  globalRoles: readonly RoleKey[];
}
