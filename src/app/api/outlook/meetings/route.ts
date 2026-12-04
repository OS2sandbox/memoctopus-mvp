import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAddinUser } from '@/lib/outlook/addin-gate';
import { armFromOutlook, type ArmProgress } from '@/lib/outlook/arm-from-outlook';
import { auditOutlookArm, auditOutlookArmFailure } from '@/lib/outlook/arm-audit';
import { addinErrorResponse } from '@/lib/outlook/http';
import { validateTeamsUrl } from '@/lib/teams/url';

/** An ISO instant from the pane, or null. Anything unparseable is ignored. */
const instant = z.string().max(40).pipe(z.coerce.date()).nullable().catch(null);

/**
 * The pane's request. The appointment's start and end count only as a pair that
 * is a window; otherwise neither does. They are the occurrence's own times: a
 * recurring series has one onlineMeeting whose window is the series', and without
 * the occurrence, occurrence 2+ falls outside the window the pipeline accepts
 * artifacts in.
 */
const armRequest = z
  .object({ joinUrl: z.string().trim(), start: instant, end: instant })
  .catch({ joinUrl: '', start: null, end: null })
  .transform(({ joinUrl, start, end }) =>
    start && end && end > start ? { joinUrl, start, end } : { joinUrl, start: null, end: null },
  );

/**
 * Arms a Teams meeting from the Outlook add-in, by the join link the pane read
 * from the invitation. Authenticated by the add-in's Entra token instead of a
 * session cookie (see addin-auth.ts); the registration itself is
 * armFromOutlook() (src/lib/outlook/arm-from-outlook.ts).
 */
export async function POST(req: NextRequest) {
  let userId: string;
  try {
    userId = await requireAddinUser(req.headers);
  } catch (err) {
    return addinErrorResponse(err);
  }

  const { joinUrl, start, end } = armRequest.parse(await req.json().catch(() => null));
  const check = validateTeamsUrl(joinUrl);
  if (!check.ok) {
    return NextResponse.json(
      { error: check.reason, message: 'Mødets Teams-link kunne ikke læses.' },
      { status: 400 },
    );
  }
  // For the audit event of a failure once a registration is under way.
  const progress: ArmProgress = {};

  try {
    const result = await armFromOutlook(userId, { joinUrl, occurrenceStart: start, occurrenceEnd: end }, progress);
    await auditOutlookArm(req, userId, result);
    return NextResponse.json(result);
  } catch (err) {
    await auditOutlookArmFailure(req, userId, progress, err);
    return addinErrorResponse(err);
  }
}
