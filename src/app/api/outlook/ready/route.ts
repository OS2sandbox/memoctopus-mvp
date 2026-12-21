import { NextRequest, NextResponse } from 'next/server';
import { requireAddinUser } from '@/lib/outlook/addin-gate';
import { addinErrorResponse } from '@/lib/outlook/http';
import { getGraphAccessToken } from '@/lib/teams/graph-client';
import { userIdForEmail } from '@/lib/teams/invite-store';

const MAX_EMAIL_LENGTH = 320;

/**
 * The add-in's check before it adds the invite address to a meeting: could the
 * server switch this user's meeting on right now? The mailbox poller arms the
 * meeting later with the organizer's stored Microsoft grant, and nobody is told
 * when that fails, so the user hears it here instead: no OS2taletiltekst account,
 * not on the allow-list, disabled or without a role (requireAddinUser), a grant
 * that gives no Graph token (expired, revoked, missing scopes), or an Outlook address (`?email=`) that does not lead to this
 * user, which is how the poller finds the organizer (userIdForEmail).
 */
export async function GET(req: NextRequest) {
  const email = new URL(req.url).searchParams.get('email')?.trim() ?? '';
  if (!email || email.length > MAX_EMAIL_LENGTH) {
    return NextResponse.json(
      { error: 'missing_email', message: 'Tilføjelsesprogrammet sendte ikke din e-mailadresse med.' },
      { status: 400 },
    );
  }
  try {
    const userId = await requireAddinUser(req.headers);
    await getGraphAccessToken(userId);
    if ((await userIdForEmail(email)) !== userId) {
      return NextResponse.json(
        {
          error: 'email_mismatch',
          message:
            'OS2taletiltekst kender dig under en anden e-mailadresse end den, du bruger i Outlook, '
            + 'så mødet kan ikke slås til på denne måde. Kontakt jeres IT-administrator.',
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ ready: true });
  } catch (err) {
    return addinErrorResponse(err);
  }
}
