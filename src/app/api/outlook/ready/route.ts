import { NextRequest, NextResponse } from 'next/server';
import { authenticateAddinRequest } from '@/lib/outlook/addin-auth';
import { addinErrorResponse } from '@/lib/outlook/http';
import { getGraphAccessToken } from '@/lib/teams/graph-client';

/**
 * The add-in's check before it adds the invite address to a meeting: could the
 * server switch this user's meeting on right now? The mailbox poller arms the
 * meeting later with the organizer's stored Microsoft grant, and nobody is told
 * when that fails, so the user hears it here instead: no OS2taletiltekst account,
 * not on the allow-list, or a grant that gives no Graph token (expired, revoked,
 * missing scopes).
 */
export async function GET(req: NextRequest) {
  try {
    const userId = await authenticateAddinRequest(req.headers);
    await getGraphAccessToken(userId);
    return NextResponse.json({ ready: true });
  } catch (err) {
    return addinErrorResponse(err);
  }
}
