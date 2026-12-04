import { recordTeamsRegister } from '@/lib/teams/audit';
import { teamsFailureCode } from '@/lib/teams/failure-code';
import { isArmed } from '@/lib/teams/meeting-arm';
import type { ArmFromOutlookResult, ArmProgress } from './arm-from-outlook';

type Req = Parameters<typeof recordTeamsRegister>[0];

/**
 * The `teams.meeting_register` event of an add-in registration (both add-in routes). A meeting already
 * managed in the dashboard was not registered here, so it records nothing; a failure is recorded only once
 * a registration was under way (an id was minted). Best-effort, never throws (recordTeamsRegister).
 */
export async function auditOutlookArm(
  req: Req,
  userId: string,
  result: ArmFromOutlookResult,
): Promise<void> {
  if (result.managedInDashboard) return;
  await recordTeamsRegister(req, {
    userId,
    meetingId: result.id,
    outcome: 'success',
    armed: result.armed,
    isOrganizer: result.isOrganizer,
    ...(result.armResult ? { armResult: result.armResult as Parameters<typeof recordTeamsRegister>[1]['armResult'] } : {}),
  });
}

export async function auditOutlookArmFailure(req: Req, userId: string, progress: ArmProgress, err: unknown): Promise<void> {
  if (!progress.meetingId) return;
  await recordTeamsRegister(req, {
    userId,
    meetingId: progress.meetingId,
    outcome: 'error',
    code: teamsFailureCode(err),
    // The meeting may be armed in Teams although saving the row failed afterwards.
    ...(progress.armResult !== undefined ? { armed: isArmed(progress.armResult), armResult: progress.armResult } : {}),
    ...(progress.isOrganizer !== undefined ? { isOrganizer: progress.isOrganizer } : {}),
  });
}
