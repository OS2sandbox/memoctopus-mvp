import { z } from 'zod';
import { appAccessForUser } from '@/lib/authz/app-access';
import { armFromOutlook, type ArmProgress } from '@/lib/outlook/arm-from-outlook';
import { auditOutlookArm, auditOutlookArmFailure } from '@/lib/outlook/arm-audit';
import { AddinAuthError, assertAddinAllowed } from '@/lib/outlook/addin-auth';
import { extractJoinLinkFromBody } from '@/lib/outlook/join-link-from-body';
import { classifyGraphError, GraphError, graphAppJson } from './graph-client';
import {
  deleteInvitesEndedBefore,
  listInvites,
  saveInvite,
  userIdForEmail,
  type InviteRow,
} from './invite-store';
import { recordTeamsUnregister } from './audit';
import { ResolveError } from './meeting-resolver';
import { unregisterTeamsMeeting } from './register';
import { getTeamsMeeting, refreshTeamsMeetingSchedule } from './store';

/**
 * The invite mailbox: inviting `TEAMS_INVITE_MAILBOX` to a Teams meeting switches
 * it on. Exchange puts each invitation into that mailbox's calendar; every tick
 * (invite-poller.ts) lists the calendar app-only and, per event, arms the meeting
 * with its organizer's own delegated grant through armFromOutlook(), moves it,
 * or switches it off again. What was done with each event is kept in
 * public.teams_invites (invite-store.ts), so an event is acted on once and a
 * change or a disappearance is noticed.
 *
 * A copy forwarded by an attendee does not list the mailbox among its attendees,
 * so it is refused: a colleague must not be able to switch on somebody else's
 * meeting. That verdict is taken the first time a meeting (or any occurrence of
 * its series) is seen and kept for good, because Exchange quietly adds a
 * forwardee to the organizer's attendee list, and the organizer's next update
 * would otherwise pass.
 */

/** An event of the invite mailbox's calendar, as everything past the parse sees it. */
interface InviteEvent {
  id: string;
  /** `seriesMasterId ?? iCalUId`: the key the forwarding verdict is kept under. */
  verdictKey: string;
  changeKey: string;
  subject: string | null;
  start: Date;
  end: Date;
  isCancelled: boolean;
  organizerEmail: string | null;
  /** Lower-cased. */
  attendeeEmails: string[];
  /** `onlineMeeting.joinUrl`; null when Graph gave none (the body may still hold one). */
  joinUrl: string | null;
}

const WINDOW_BEFORE_MS = 60 * 60_000;
const WINDOW_AFTER_MS = 60 * 24 * 60 * 60_000;
/** A refused event is looked at again after this long, in case what refused it changed. */
const REFUSED_RETRY_MS = 60 * 60_000;
/**
 * An armed event missing from the listing is taken as cancelled only this far
 * inside the window, so one that merely started or lies on the window's edge is
 * not switched off.
 */
const VANISHED_AFTER_START_MS = 60 * 60_000;
const VANISHED_BEFORE_END_MS = 24 * 60 * 60_000;
/** Rows of events that ended this long before the window are deleted. */
const PRUNE_AFTER_MS = 24 * 60 * 60_000;
/** A `@odata.nextLink` chain longer than this is treated as a failed listing. */
const MAX_PAGES = 100;

const UTC_PREFER = { Prefer: 'outlook.timezone="UTC"' };
const SELECT = 'id,iCalUId,seriesMasterId,changeKey,subject,start,end,isCancelled,organizer,attendees,onlineMeeting';

/** Graph's `dateTime` under `Prefer: outlook.timezone="UTC"`: no offset, up to seven decimals. */
const GRAPH_UTC_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?Z?$/;

const utcDateTime = z.object({ dateTime: z.string() }).transform((value, ctx) => {
  const m = GRAPH_UTC_RE.exec(value.dateTime);
  const date = m ? new Date(`${m[1]}.${(m[2] ?? '').padEnd(3, '0').slice(0, 3)}Z`) : null;
  if (!date || Number.isNaN(date.getTime())) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'not a UTC date-time' });
    return z.NEVER;
  }
  return date;
});

const emailAddress = z
  .object({ emailAddress: z.object({ address: z.string().nullish() }).nullish() })
  .transform((v) => v.emailAddress?.address?.trim().toLowerCase() || null);

const graphEvent = z
  .object({
    id: z.string().min(1),
    iCalUId: z.string().min(1),
    seriesMasterId: z.string().min(1).nullish(),
    changeKey: z.string().min(1),
    subject: z.string().nullish(),
    start: utcDateTime,
    end: utcDateTime,
    isCancelled: z.boolean().nullish(),
    organizer: emailAddress.nullish(),
    attendees: z.array(emailAddress).nullish(),
    onlineMeeting: z.object({ joinUrl: z.string().min(1).nullish() }).nullish(),
  })
  .transform(
    (e): InviteEvent => ({
      id: e.id,
      verdictKey: e.seriesMasterId ?? e.iCalUId,
      changeKey: e.changeKey,
      subject: e.subject ?? null,
      start: e.start,
      end: e.end,
      isCancelled: e.isCancelled === true,
      organizerEmail: e.organizer ?? null,
      attendeeEmails: (e.attendees ?? []).filter((a): a is string => a !== null),
      joinUrl: e.onlineMeeting?.joinUrl ?? null,
    }),
  );

const calendarPage = z.object({
  value: z.array(z.unknown()),
  '@odata.nextLink': z.string().optional(),
});

const eventBody = z.object({ body: z.object({ content: z.string().nullish() }).nullish() });

interface Listing {
  events: InviteEvent[];
  /** Every listed event id, including events that could not be read. */
  seen: Set<string>;
}

async function listCalendar(mailbox: string, windowStart: Date, windowEnd: Date): Promise<Listing> {
  const listing: Listing = { events: [], seen: new Set() };
  let next: string | undefined =
    `users/${encodeURIComponent(mailbox)}/calendarView` +
    `?startDateTime=${windowStart.toISOString()}&endDateTime=${windowEnd.toISOString()}` +
    `&$select=${SELECT}&$top=100`;
  for (let page = 0; next; page += 1) {
    if (page === MAX_PAGES) throw new Error(`calendarView ran past ${MAX_PAGES} pages`);
    const body = calendarPage.parse(await graphAppJson(next, { headers: UTC_PREFER }));
    for (const raw of body.value) {
      const parsed = graphEvent.safeParse(raw);
      if (parsed.success) {
        listing.events.push(parsed.data);
        listing.seen.add(parsed.data.id);
        continue;
      }
      // Still listed, so it must not count as vanished; there is just nothing to act on.
      const id = z.object({ id: z.string() }).safeParse(raw);
      if (id.success) listing.seen.add(id.data.id);
      console.warn(`[invite] - skipped ${shortId(id.success ? id.data.id : '?')} (unreadable event)`);
    }
    next = body['@odata.nextLink'];
  }
  return listing;
}

/** The join link in the event's body, for an invitation whose onlineMeeting Graph left out. */
async function linkFromBody(mailbox: string, eventId: string): Promise<string | null> {
  const res = eventBody.parse(
    await graphAppJson(`users/${encodeURIComponent(mailbox)}/events/${encodeURIComponent(eventId)}?$select=body`),
  );
  const found = extractJoinLinkFromBody(res.body?.content ?? '');
  return found.ok ? found.url : null;
}

/** Enough of a Graph event id to find it in a log, and no more. */
function shortId(eventId: string): string {
  return eventId.slice(0, 12);
}

function log(level: 'info' | 'warn', userId: string | null, action: string, eventId: string, detail: string): void {
  console[level](`[invite] ${userId ?? '-'} ${action} ${shortId(eventId)} (${detail})`);
}

interface Tick {
  mailbox: string;
  now: Date;
  /** The forwarding verdict per verdictKey, as stored, plus what this tick decided. */
  verdicts: Map<string, boolean>;
}

type Outcome =
  | { status: 'armed'; userId: string; teamsMeetingId: string; joinUrl: string; reason: string }
  | { status: 'refused'; userId: string | null; joinUrl: string | null; reason: string }
  /** Nothing is stored, so the next tick tries again. */
  | { status: 'retry' };

type Decided = Pick<InviteRow, 'userId' | 'teamsMeetingId' | 'joinUrl' | 'status' | 'reason'>;

/** Stores what was decided for the event as it is listed now. */
async function save(tick: Tick, event: InviteEvent, decided: Decided): Promise<void> {
  const forwarded = isForwarded(tick, event);
  tick.verdicts.set(event.verdictKey, forwarded);
  await saveInvite({
    eventId: event.id,
    verdictKey: event.verdictKey,
    forwarded,
    changeKey: event.changeKey,
    occurrenceStart: event.start,
    occurrenceEnd: event.end,
    userId: decided.userId,
    teamsMeetingId: decided.teamsMeetingId,
    joinUrl: decided.joinUrl,
    status: decided.status,
    reason: decided.reason,
  });
}

/** The key's verdict once one is stored; until then, whether the mailbox was left off the attendees. */
function isForwarded(tick: Tick, event: InviteEvent): boolean {
  return tick.verdicts.get(event.verdictKey) ?? !event.attendeeEmails.includes(tick.mailbox);
}

/**
 * Switches off the Teams meeting an invite row armed, if it is still ours to
 * switch off: an Outlook row nobody has started fetching. A meeting registered
 * in the dashboard, or one already being collected, is left as it is.
 */
async function switchOff(row: InviteRow, now: Date, why: string): Promise<void> {
  if (!row.userId || !row.teamsMeetingId) return;
  const meeting = await getTeamsMeeting(row.userId, row.teamsMeetingId);
  if (!meeting || meeting.origin !== 'outlook' || meeting.state !== 'awaiting_teams') return;
  const { disarmed, failureCode } = await unregisterTeamsMeeting(row.userId, meeting, now);
  log('info', row.userId, 'switched off', row.eventId, why);
  await recordTeamsUnregister('invite', {
    userId: row.userId,
    meetingId: meeting.id,
    disarmed,
    ...(failureCode ? { code: failureCode } : {}),
  });
}

async function arm(tick: Tick, event: InviteEvent): Promise<Outcome> {
  if (isForwarded(tick, event)) {
    return { status: 'refused', userId: null, joinUrl: null, reason: 'forwarded' };
  }
  let userId: string | null = null;
  let joinUrl: string | null = null;
  const progress: ArmProgress = {};
  try {
    joinUrl = event.joinUrl ?? (await linkFromBody(tick.mailbox, event.id));
    if (!joinUrl) return { status: 'refused', userId, joinUrl, reason: 'no_teams_link' };
    userId = event.organizerEmail ? await userIdForEmail(event.organizerEmail) : null;
    if (!userId) return { status: 'refused', userId, joinUrl, reason: 'unknown_organizer' };
    try {
      await assertAddinAllowed(userId);
    } catch (err) {
      if (err instanceof AddinAuthError) return { status: 'refused', userId, joinUrl, reason: 'not_allowed' };
      throw err;
    }
    // The add-in's access check (requireAddinUser): a disabled person, or one without a role while
    // REQUIRE_ROLE_TO_LOGIN is on, cannot switch a meeting on by inviting the mailbox either.
    const access = await appAccessForUser(userId);
    if (access === 'unavailable') {
      log('warn', userId, 'will retry', event.id, 'access check unavailable');
      return { status: 'retry' };
    }
    if (access === 'forbidden') return { status: 'refused', userId, joinUrl, reason: 'forbidden' };
    const result = await armFromOutlook(userId, { joinUrl, occurrenceStart: event.start, occurrenceEnd: event.end }, progress);
    await auditOutlookArm('invite', userId, result);
    return { status: 'armed', userId, teamsMeetingId: result.id, joinUrl, reason: result.armResult ?? 'armed' };
  } catch (err) {
    const kind = classifyGraphError(err);
    if (kind === 'retryable') {
      log('warn', userId, 'will retry', event.id, err instanceof GraphError ? `${err.code} ${err.status}` : 'graph');
      return { status: 'retry' };
    }
    if (kind === 'reauth_required' || err instanceof GraphError || err instanceof ResolveError) {
      // Audited only here, where the refusal is stored: a retry would write a row every tick.
      if (userId) await auditOutlookArmFailure('invite', userId, progress, err);
      return { status: 'refused', userId, joinUrl, reason: kind === 'reauth_required' ? 'reauth_required' : 'graph_error' };
    }
    throw err;
  }
}

async function armAndSave(tick: Tick, event: InviteEvent): Promise<void> {
  const outcome = await arm(tick, event);
  if (outcome.status === 'retry') return;
  if (outcome.status === 'armed') {
    const { userId, teamsMeetingId, joinUrl, reason } = outcome;
    await save(tick, event, { userId, teamsMeetingId, joinUrl, status: 'armed', reason });
    log('info', outcome.userId, 'armed', event.id, outcome.reason);
    return;
  }
  const { userId, joinUrl, reason } = outcome;
  await save(tick, event, { userId, teamsMeetingId: null, joinUrl, status: 'refused', reason });
  log('warn', outcome.userId, 'refused', event.id, outcome.reason);
}

/** What to do with one listed event, given what was done with it before. */
async function decideInvite(tick: Tick, event: InviteEvent, row: InviteRow | undefined): Promise<void> {
  if (event.isCancelled) {
    // Never seen before: nothing to switch off, and a cancelled copy must not set
    // the meeting's forwarding verdict.
    if (!row) return;
    if (row.status === 'done' && row.changeKey === event.changeKey) return;
    if (row.status === 'armed') await switchOff(row, tick.now, 'cancelled');
    await save(tick, event, {
      userId: row.userId,
      teamsMeetingId: null,
      joinUrl: row.joinUrl ?? event.joinUrl,
      status: 'done',
      reason: 'cancelled',
    });
    return;
  }

  // The user switched it off here; later edits by the organizer do not undo that.
  // A new Teams link is a new meeting, which is armed like any other; no link at
  // all is not, so the old one could come back still switched off.
  if (row?.status === 'done' && row.reason === 'removed') {
    if (row.changeKey === event.changeKey) return;
    const joinUrl = event.joinUrl ?? (await linkFromBody(tick.mailbox, event.id));
    if (joinUrl === null || joinUrl === row.joinUrl) {
      await save(tick, event, { userId: row.userId, teamsMeetingId: null, joinUrl: row.joinUrl, status: 'done', reason: 'removed' });
      return;
    }
  }

  if (row && row.changeKey === event.changeKey) {
    if (row.status !== 'refused') return;
    if (tick.now.getTime() - row.updatedAt.getTime() < REFUSED_RETRY_MS) return;
  }

  if (row?.status === 'armed' && row.userId && row.teamsMeetingId) {
    const joinUrl = event.joinUrl ?? (await linkFromBody(tick.mailbox, event.id));
    if (joinUrl === row.joinUrl) {
      // The user may have switched it off here since; that stands.
      if (!(await getTeamsMeeting(row.userId, row.teamsMeetingId))) {
        await save(tick, event, { userId: row.userId, teamsMeetingId: null, joinUrl, status: 'done', reason: 'removed' });
        return;
      }
      await refreshTeamsMeetingSchedule(row.userId, row.teamsMeetingId, {
        scheduledStart: event.start,
        scheduledEnd: event.end,
        subject: event.subject,
      });
      await save(tick, event, { userId: row.userId, teamsMeetingId: row.teamsMeetingId, joinUrl, status: 'armed', reason: row.reason });
      log('info', row.userId, 'updated', event.id, row.reason ?? 'moved');
      return;
    }
    await switchOff(row, tick.now, 'link changed');
  }

  await armAndSave(tick, event);
}

/**
 * One tick: lists the invite mailbox's calendar from an hour ago to 60 days
 * ahead, acts on every event, switches off armed events that vanished, and
 * deletes rows long past. Only a complete listing is acted on: if any page
 * fails, nothing changes this tick.
 */
export async function processInvites(config: { mailbox: string }, now: Date): Promise<void> {
  const windowStart = new Date(now.getTime() - WINDOW_BEFORE_MS);
  const windowEnd = new Date(now.getTime() + WINDOW_AFTER_MS);

  let listing: Listing;
  try {
    listing = await listCalendar(config.mailbox, windowStart, windowEnd);
  } catch (err) {
    const detail = err instanceof GraphError ? `${err.code} ${err.status}` : err instanceof Error ? err.name : 'error';
    console.warn(`[invite] listing the invite mailbox failed, nothing changed this tick (${detail})`);
    return;
  }

  const stored = await listInvites();
  const byId = new Map(stored.map((row) => [row.eventId, row]));
  const tick: Tick = {
    mailbox: config.mailbox,
    now,
    verdicts: new Map(stored.map((row) => [row.verdictKey, row.forwarded])),
  };

  for (const event of listing.events) {
    try {
      await decideInvite(tick, event, byId.get(event.id));
    } catch (err) {
      console.error(`[invite] - skipped ${shortId(event.id)} this tick:`, err instanceof Error ? `${err.name}: ${err.message}` : 'error');
    }
  }

  // Switch-offs after the arms: a series whose occurrence ids changed has just
  // re-armed the same Teams rows under new event ids, and those stay on.
  const keep = new Set(
    (await listInvites())
      .filter((row) => row.status === 'armed' && listing.seen.has(row.eventId))
      .map((row) => `${row.userId}/${row.teamsMeetingId}`),
  );
  const vanishedFrom = windowStart.getTime() + VANISHED_AFTER_START_MS;
  const vanishedTo = windowEnd.getTime() - VANISHED_BEFORE_END_MS;
  for (const row of stored) {
    if (row.status !== 'armed' || listing.seen.has(row.eventId)) continue;
    const start = row.occurrenceStart.getTime();
    if (start < vanishedFrom || start > vanishedTo) continue;
    try {
      if (!keep.has(`${row.userId}/${row.teamsMeetingId}`)) await switchOff(row, now, 'vanished');
      await saveInvite({ ...row, teamsMeetingId: null, status: 'done', reason: 'vanished' });
    } catch (err) {
      console.error(`[invite] - skipped ${shortId(row.eventId)} this tick:`, err instanceof Error ? `${err.name}: ${err.message}` : 'error');
    }
  }

  await deleteInvitesEndedBefore(new Date(windowStart.getTime() - PRUNE_AFTER_MS));
}
