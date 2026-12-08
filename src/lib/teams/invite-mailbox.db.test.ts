import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/db', async () => (await import('@/test/pglite')).pgliteDbModule());
vi.mock('@/lib/auth', () => ({ auth: { api: {} } }));
vi.mock('@/lib/teams/graph-client', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/teams/graph-client')>()),
  graphAppJson: vi.fn(),
}));
vi.mock('@/lib/outlook/arm-from-outlook', () => ({ armFromOutlook: vi.fn() }));
vi.mock('@/lib/teams/register', () => ({ unregisterTeamsMeeting: vi.fn() }));
vi.mock('@/lib/teams/store', () => ({ getTeamsMeeting: vi.fn(), refreshTeamsMeetingSchedule: vi.fn() }));
vi.mock('@/lib/outlook/addin-auth', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/outlook/addin-auth')>()),
  assertAddinAllowed: vi.fn(),
}));
vi.mock('@/lib/authz/app-access', () => ({ appAccessForUser: vi.fn() }));
vi.mock('@/lib/audit/record', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/audit/record')>()),
  recordEvent: vi.fn(),
}));

import { usePgliteDb, pgliteSql } from '@/test/pglite';
import { GraphError, graphAppJson } from '@/lib/teams/graph-client';
import { armFromOutlook, type ArmFromOutlookResult } from '@/lib/outlook/arm-from-outlook';
import { unregisterTeamsMeeting } from '@/lib/teams/register';
import { getTeamsMeeting, refreshTeamsMeetingSchedule, type TeamsMeetingRow } from '@/lib/teams/store';
import { AddinAuthError, assertAddinAllowed } from '@/lib/outlook/addin-auth';
import { appAccessForUser } from '@/lib/authz/app-access';
import { recordEvent } from '@/lib/audit/record';
import { listInvites, saveInvite, type InviteRow } from './invite-store';
import { processInvites } from './invite-mailbox';

usePgliteDb();

const mockGraph = vi.mocked(graphAppJson);
const mockArm = vi.mocked(armFromOutlook);
const mockUnregister = vi.mocked(unregisterTeamsMeeting);
const mockGetMeeting = vi.mocked(getTeamsMeeting);
const mockRefresh = vi.mocked(refreshTeamsMeetingSchedule);
const mockAllowed = vi.mocked(assertAddinAllowed);
const mockAccess = vi.mocked(appAccessForUser);
const mockRecord = vi.mocked(recordEvent);

const MAILBOX = 'os2taletiltekst@syddjurs.dk';
const CONFIG = { mailbox: MAILBOX };
const ORGANIZER = 'anna@syddjurs.dk';
const SUBJECT = 'Budgetmøde om skolerne';
const JOIN = 'https://teams.microsoft.com/meet/399000000000001?p=FaKeFaKeFaKe0001';
const OTHER_JOIN = 'https://teams.microsoft.com/meet/399000000000002?p=FaKeFaKeFaKe0002';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Real time: a refused row's age is measured from the database's NOW().
const NOW = new Date(Math.floor(Date.now() / MINUTE) * MINUTE);
const START = new Date(NOW.getTime() + DAY);
const END = new Date(START.getTime() + HOUR);
const later = (ms: number) => new Date(NOW.getTime() + ms);

/** How Graph writes a time under `Prefer: outlook.timezone="UTC"`: no offset, seven decimals. */
const graphTime = (d: Date) => ({ dateTime: d.toISOString().replace(/\.(\d{3})Z$/, '.$10000'), timeZone: 'UTC' });

type GraphEvent = Record<string, unknown>;

function event(overrides: GraphEvent & { start?: Date; end?: Date } = {}): GraphEvent {
  const { start = START, end = END, ...rest } = overrides;
  return {
    id: 'AAMkAGI2event0001',
    iCalUId: 'ical-1',
    seriesMasterId: null,
    changeKey: 'ck-1',
    subject: SUBJECT,
    start: graphTime(start),
    end: graphTime(end),
    isCancelled: false,
    organizer: { emailAddress: { name: 'Anna', address: 'Anna@Syddjurs.dk' } },
    attendees: [
      { type: 'required', emailAddress: { address: 'bo@syddjurs.dk' } },
      { type: 'optional', emailAddress: { name: 'OS2taletiltekst', address: 'OS2taletiltekst@syddjurs.dk' } },
    ],
    onlineMeeting: { joinUrl: JOIN },
    ...rest,
  };
}

const FORWARDED_ATTENDEES = [{ type: 'required', emailAddress: { address: 'bo@syddjurs.dk' } }];

let calendar: GraphEvent[] = [];
let bodies: Record<string, string> = {};

function teamsRow(overrides: Partial<TeamsMeetingRow> = {}): TeamsMeetingRow {
  return { id: 'ol-1', origin: 'outlook', state: 'awaiting_teams', ...overrides } as TeamsMeetingRow;
}

function armed(id = 'ol-1'): ArmFromOutlookResult {
  return {
    id,
    subject: SUBJECT,
    scheduledStart: START.toISOString(),
    scheduledEnd: END.toISOString(),
    isOrganizer: true,
    armed: true,
    armResult: 'armed',
    alreadyRegistered: false,
    managedInDashboard: false,
  };
}

async function stored(): Promise<Array<Pick<InviteRow, 'eventId' | 'status' | 'reason'>>> {
  return (await listInvites()).map(({ eventId, status, reason }) => ({ eventId, status, reason }));
}

beforeEach(async () => {
  vi.clearAllMocks();
  await pgliteSql(`CREATE TABLE IF NOT EXISTS public.users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE)`);
  await pgliteSql(`TRUNCATE public.users`);
  await pgliteSql(`INSERT INTO public.users (id, email) VALUES ('user-1', $1)`, [ORGANIZER]);
  await pgliteSql(`DO $$ BEGIN
    IF to_regclass('public.teams_invites') IS NOT NULL THEN TRUNCATE public.teams_invites; END IF;
  END $$`);

  calendar = [event()];
  bodies = {};
  mockGraph.mockImplementation(async (path: string) => {
    if (path.includes('/calendarView')) return { value: calendar };
    const body = /\/events\/([^/?]+)\?\$select=body$/.exec(path);
    if (body) return { body: { contentType: 'html', content: bodies[decodeURIComponent(body[1])] ?? '' } };
    throw new Error(`unexpected Graph call: ${path}`);
  });
  mockArm.mockResolvedValue(armed());
  mockGetMeeting.mockResolvedValue(teamsRow());
  mockUnregister.mockResolvedValue({ disarmed: true, keptForOtherOccurrences: false });
  mockAllowed.mockResolvedValue(undefined);
  mockAccess.mockResolvedValue({ userId: 'user-1' } as never);
  mockRecord.mockResolvedValue({ status: 'stored' });

  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('processInvites — a new invitation', () => {
  it('arms the occurrence once, and a second tick with the same changeKey does nothing', async () => {
    await processInvites(CONFIG, NOW);
    const [{ updatedAt }] = await listInvites();
    // Past a refused row's retry age, so only the armed skip can hold it.
    await processInvites(CONFIG, later(2 * HOUR));

    expect(mockArm).toHaveBeenCalledTimes(1);
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockUnregister).not.toHaveBeenCalled();
    expect(mockGetMeeting).not.toHaveBeenCalled();
    expect((await listInvites())[0].updatedAt).toEqual(updatedAt);
    expect(mockArm).toHaveBeenCalledWith('user-1', { joinUrl: JOIN, occurrenceStart: START, occurrenceEnd: END }, {});
    expect(await listInvites()).toEqual([
      expect.objectContaining({
        eventId: 'AAMkAGI2event0001',
        verdictKey: 'ical-1',
        forwarded: false,
        userId: 'user-1',
        teamsMeetingId: 'ol-1',
        status: 'armed',
        reason: 'armed',
        occurrenceStart: START,
        occurrenceEnd: END,
      }),
    ]);
  });

  it('asks Graph for the calendar window in UTC, following every page', async () => {
    calendar = [];
    mockGraph.mockImplementation(async (path: string) =>
      path === 'https://graph.example/page-2'
        ? { value: [event()] }
        : { value: [], '@odata.nextLink': 'https://graph.example/page-2' },
    );

    await processInvites(CONFIG, NOW);

    const [first, init] = mockGraph.mock.calls[0];
    expect(first).toMatch(/^users\/os2taletiltekst%40syddjurs\.dk\/calendarView\?/);
    const query = new URLSearchParams(first.split('?')[1]);
    expect(query.get('startDateTime')).toBe(later(-HOUR).toISOString());
    expect(query.get('endDateTime')).toBe(later(60 * DAY).toISOString());
    expect(new Headers(init?.headers).get('Prefer')).toBe('outlook.timezone="UTC"');
    expect(new Headers(mockGraph.mock.calls[1][1]?.headers).get('Prefer')).toBe('outlook.timezone="UTC"');
    expect(mockArm).toHaveBeenCalledTimes(1);
  });

  it('takes the link from the body when the event carries no onlineMeeting', async () => {
    calendar = [event({ onlineMeeting: null })];
    bodies = { AAMkAGI2event0001: `<p>Velkommen</p><a href="${JOIN}">Deltag i mødet nu</a>` };

    await processInvites(CONFIG, NOW);

    expect(mockGraph).toHaveBeenCalledWith('users/os2taletiltekst%40syddjurs.dk/events/AAMkAGI2event0001?$select=body');
    expect(mockArm).toHaveBeenCalledWith('user-1', expect.objectContaining({ joinUrl: JOIN }), {});
    expect(await stored()).toEqual([{ eventId: 'AAMkAGI2event0001', status: 'armed', reason: 'armed' }]);
  });

  it('does not fetch the body when onlineMeeting has the link', async () => {
    await processInvites(CONFIG, NOW);
    expect(mockGraph).toHaveBeenCalledTimes(1);
  });
});

describe('processInvites — refusals', () => {
  it.each([
    { name: 'a forwarded copy (the mailbox is not among the attendees)', reason: 'forwarded',
      setup: () => { calendar = [event({ attendees: FORWARDED_ATTENDEES })]; }, arms: false },
    { name: 'no Teams link, in onlineMeeting or the body', reason: 'no_teams_link',
      setup: () => { calendar = [event({ onlineMeeting: null })]; bodies = { AAMkAGI2event0001: '<p>Frokost</p>' }; }, arms: false },
    { name: 'an organizer who is no user here', reason: 'unknown_organizer',
      setup: () => { calendar = [event({ organizer: { emailAddress: { address: 'ukendt@andet.dk' } } })]; }, arms: false },
    { name: 'an organizer off the add-in allow-list', reason: 'not_allowed',
      setup: () => { mockAllowed.mockRejectedValue(new AddinAuthError('not_allowed', 'not on the list')); }, arms: false },
    { name: 'an organizer who is disabled or has no role', reason: 'forbidden',
      setup: () => { mockAccess.mockResolvedValue('forbidden'); }, arms: false },
    { name: 'an organizer whose Microsoft sign-in has expired', reason: 'reauth_required',
      setup: () => { mockArm.mockRejectedValue(new GraphError('reauth_required', 'expired', { status: 401 })); }, arms: true },
    { name: 'a meeting Graph cannot find', reason: 'graph_error',
      setup: () => { mockArm.mockRejectedValue(new GraphError('not_found', 'gone', { status: 404 })); }, arms: true },
  ])('refuses $name as $reason', async ({ reason, setup, arms }) => {
    setup();

    await processInvites(CONFIG, NOW);

    expect(await stored()).toEqual([{ eventId: 'AAMkAGI2event0001', status: 'refused', reason }]);
    expect(mockArm).toHaveBeenCalledTimes(arms ? 1 : 0);
  });

  it('keeps refusing a forwarded meeting after an update that does list the mailbox', async () => {
    calendar = [event({ attendees: FORWARDED_ATTENDEES })];
    await processInvites(CONFIG, NOW);

    calendar = [event({ changeKey: 'ck-2' })];
    await processInvites(CONFIG, later(MINUTE));

    expect(mockArm).not.toHaveBeenCalled();
    expect(await stored()).toEqual([{ eventId: 'AAMkAGI2event0001', status: 'refused', reason: 'forwarded' }]);
  });

  it('gives each occurrence of a series the verdict of the series (seriesMasterId)', async () => {
    calendar = [event({ id: 'occ-1', iCalUId: 'ical-occ-1', seriesMasterId: 'series-1', attendees: FORWARDED_ATTENDEES })];
    await processInvites(CONFIG, NOW);

    calendar = [event({ id: 'occ-2', iCalUId: 'ical-occ-2', seriesMasterId: 'series-1' })];
    await processInvites(CONFIG, later(MINUTE));

    expect(mockArm).not.toHaveBeenCalled();
    expect(await stored()).toEqual([
      { eventId: 'occ-1', status: 'refused', reason: 'forwarded' },
      { eventId: 'occ-2', status: 'refused', reason: 'forwarded' },
    ]);
  });

  it('writes nothing on a retryable Graph error, so the next tick tries again', async () => {
    mockArm.mockRejectedValueOnce(new GraphError('unavailable', 'throttled', { status: 429 }));
    await processInvites(CONFIG, NOW);
    expect(await listInvites()).toEqual([]);

    await processInvites(CONFIG, later(MINUTE));
    expect(mockArm).toHaveBeenCalledTimes(2);
    expect(await stored()).toEqual([{ eventId: 'AAMkAGI2event0001', status: 'armed', reason: 'armed' }]);
  });

  it('writes nothing while the access check is unavailable, and arms on the next tick', async () => {
    mockAccess.mockResolvedValueOnce('unavailable');
    await processInvites(CONFIG, NOW);
    expect(await listInvites()).toEqual([]);
    expect(mockArm).not.toHaveBeenCalled();

    await processInvites(CONFIG, later(MINUTE));
    expect(await stored()).toEqual([{ eventId: 'AAMkAGI2event0001', status: 'armed', reason: 'armed' }]);
  });

  it('retries a refused event after an hour, not before', async () => {
    await pgliteSql(`TRUNCATE public.users`);
    await processInvites(CONFIG, NOW);
    expect(await stored()).toEqual([{ eventId: 'AAMkAGI2event0001', status: 'refused', reason: 'unknown_organizer' }]);

    // Measured from when the database stored the refusal, which a slow run puts
    // minutes after NOW.
    const [{ updatedAt }] = await listInvites();
    const sinceRefusal = (ms: number) => new Date(updatedAt.getTime() + ms);

    await pgliteSql(`INSERT INTO public.users (id, email) VALUES ('user-1', $1)`, [ORGANIZER]);
    await processInvites(CONFIG, sinceRefusal(59 * MINUTE));
    expect(mockArm).not.toHaveBeenCalled();

    await processInvites(CONFIG, sinceRefusal(61 * MINUTE));
    expect(mockArm).toHaveBeenCalledTimes(1);
    expect(await stored()).toEqual([{ eventId: 'AAMkAGI2event0001', status: 'armed', reason: 'armed' }]);
  });
});

const REAUTH = () => new GraphError('reauth_required', 'expired', { status: 401 });

describe('processInvites — audit', () => {
  /** The audit events written, as the catalogue receives them. */
  const events = () => mockRecord.mock.calls.map(([event]) => event);

  it('records the arm as the system acting for the organizer, marked invite', async () => {
    await processInvites(CONFIG, NOW);

    expect(events()).toEqual([{
      type: 'teams.meeting_register',
      source: 'system',
      actorUserId: 'user-1',
      outcome: 'success',
      details: { armed: true, isOrganizer: true, armResult: 'armed', trigger: 'invite' },
    }]);
  });

  it('records a refusal once the registration was under way', async () => {
    mockArm.mockImplementation(async (_userId, _input, progress) => {
      progress!.meetingId = 'ol-1';
      throw REAUTH();
    });

    await processInvites(CONFIG, NOW);

    expect(events()).toEqual([{
      type: 'teams.meeting_register',
      source: 'system',
      actorUserId: 'user-1',
      outcome: 'error',
      details: { code: 'reauth_required', trigger: 'invite' },
    }]);
  });

  it.each([
    { name: 'a retry, even once the registration was under way',
      setup: () => {
        mockArm.mockImplementation(async (_userId, _input, progress) => {
          progress!.meetingId = 'ol-1';
          throw new GraphError('unavailable', 'throttled', { status: 429 });
        });
      } },
    { name: 'a refusal before any registration', setup: () => { mockArm.mockRejectedValue(REAUTH()); } },
    { name: 'a meeting managed in the dashboard',
      setup: () => { mockArm.mockResolvedValue({ ...armed(), alreadyRegistered: true, managedInDashboard: true }); } },
  ])('records nothing for $name', async ({ setup }) => {
    setup();

    await processInvites(CONFIG, NOW);

    expect(events()).toEqual([]);
  });

  it.each([
    { result: { disarmed: true, keptForOtherOccurrences: false }, outcome: 'success', details: { disarmed: true, trigger: 'invite' } },
    { result: { disarmed: false, keptForOtherOccurrences: false, failureCode: 'unavailable' }, outcome: 'error',
      details: { disarmed: false, code: 'unavailable', trigger: 'invite' } },
  ])('records the switch-off when the organizer cancels ($outcome)', async ({ result, outcome, details }) => {
    await processInvites(CONFIG, NOW);
    mockRecord.mockClear();
    mockUnregister.mockResolvedValue(result);
    calendar = [event({ changeKey: 'ck-2', isCancelled: true })];

    await processInvites(CONFIG, later(MINUTE));

    expect(events()).toEqual([{ type: 'teams.meeting_unregister', source: 'system', actorUserId: 'user-1', outcome, details }]);
  });
});

describe('processInvites — changes to an armed meeting', () => {
  it('moves the schedule when the time changed and the link did not', async () => {
    await processInvites(CONFIG, NOW);
    const start = new Date(START.getTime() + 2 * HOUR);
    const end = new Date(END.getTime() + 2 * HOUR);
    calendar = [event({ changeKey: 'ck-2', start, end })];

    await processInvites(CONFIG, later(MINUTE));

    expect(mockRefresh).toHaveBeenCalledWith('user-1', 'ol-1', { scheduledStart: start, scheduledEnd: end, subject: SUBJECT });
    expect(mockArm).toHaveBeenCalledTimes(1);
    expect(mockUnregister).not.toHaveBeenCalled();
    expect(await listInvites()).toEqual([
      expect.objectContaining({ status: 'armed', changeKey: 'ck-2', occurrenceStart: start, occurrenceEnd: end }),
    ]);
  });

  it('switches the old meeting off and arms the new one when the link changed', async () => {
    await processInvites(CONFIG, NOW);
    calendar = [event({ changeKey: 'ck-2', onlineMeeting: { joinUrl: OTHER_JOIN } })];
    mockArm.mockResolvedValueOnce(armed('ol-2'));

    await processInvites(CONFIG, later(MINUTE));

    expect(mockUnregister).toHaveBeenCalledWith('user-1', teamsRow(), later(MINUTE));
    expect(mockArm).toHaveBeenLastCalledWith('user-1', expect.objectContaining({ joinUrl: OTHER_JOIN }), {});
    expect(mockUnregister.mock.invocationCallOrder[0]).toBeLessThan(mockArm.mock.invocationCallOrder[1]);
    expect(await listInvites()).toEqual([
      expect.objectContaining({ status: 'armed', teamsMeetingId: 'ol-2', joinUrl: OTHER_JOIN }),
    ]);
  });

  it.each([
    { name: 'an Outlook meeting still waiting for Teams', row: teamsRow(), switchedOff: true },
    { name: 'a meeting already being fetched', row: teamsRow({ state: 'fetching' }), switchedOff: false },
    { name: 'a meeting registered in the dashboard', row: teamsRow({ origin: null }), switchedOff: false },
    { name: 'a meeting the user already removed', row: null, switchedOff: false },
  ])('on a cancellation, switches off $name only if it may, and marks the event done', async ({ row, switchedOff }) => {
    await processInvites(CONFIG, NOW);
    mockGetMeeting.mockResolvedValue(row);
    calendar = [event({ changeKey: 'ck-2', isCancelled: true })];

    await processInvites(CONFIG, later(MINUTE));

    expect(mockUnregister).toHaveBeenCalledTimes(switchedOff ? 1 : 0);
    expect(await stored()).toEqual([{ eventId: 'AAMkAGI2event0001', status: 'done', reason: 'cancelled' }]);

    // Listed again unchanged, the done event is left alone.
    const [{ updatedAt }] = await listInvites();
    await processInvites(CONFIG, later(2 * MINUTE));
    expect(mockUnregister).toHaveBeenCalledTimes(switchedOff ? 1 : 0);
    expect(mockArm).toHaveBeenCalledTimes(1);
    expect((await listInvites())[0].updatedAt).toEqual(updatedAt);
  });

  it('stores nothing for a cancellation it never saw, so the cancelled copy sets no verdict', async () => {
    // A cancelled occurrence of a series, without the mailbox among its attendees,
    // seen before any other occurrence.
    calendar = [event({ isCancelled: true, seriesMasterId: 'series-1', attendees: FORWARDED_ATTENDEES })];

    await processInvites(CONFIG, NOW);

    expect(mockArm).not.toHaveBeenCalled();
    expect(mockUnregister).not.toHaveBeenCalled();
    expect(await stored()).toEqual([]);

    // The next occurrence, from the organizer, is armed.
    calendar.push(event({ id: 'AAMkAGI2event0002', seriesMasterId: 'series-1', start: later(8 * DAY), end: later(8 * DAY + HOUR) }));
    await processInvites(CONFIG, later(MINUTE));
    expect(mockArm).toHaveBeenCalledTimes(1);
  });

  it('keeps a meeting the user switched off here off, however often the organizer edits it', async () => {
    await processInvites(CONFIG, NOW);
    mockGetMeeting.mockResolvedValue(null);

    calendar = [event({ changeKey: 'ck-2' })];
    await processInvites(CONFIG, later(MINUTE));
    calendar = [event({ changeKey: 'ck-3' })];
    await processInvites(CONFIG, later(2 * MINUTE));

    expect(mockArm).toHaveBeenCalledTimes(1);
    expect(await stored()).toEqual([{ eventId: 'AAMkAGI2event0001', status: 'done', reason: 'removed' }]);
  });

  it('keeps a meeting switched off here off through an edit that leaves no Teams link', async () => {
    await processInvites(CONFIG, NOW);
    mockGetMeeting.mockResolvedValue(null);
    calendar = [event({ changeKey: 'ck-2' })];
    await processInvites(CONFIG, later(MINUTE));

    calendar = [event({ changeKey: 'ck-3', onlineMeeting: null })];
    await processInvites(CONFIG, later(2 * MINUTE));
    calendar = [event({ changeKey: 'ck-4' })];
    await processInvites(CONFIG, later(3 * MINUTE));

    expect(mockArm).toHaveBeenCalledTimes(1);
    expect(await stored()).toEqual([{ eventId: 'AAMkAGI2event0001', status: 'done', reason: 'removed' }]);
  });

  it('arms the new meeting when the organizer replaces the Teams link of one switched off here', async () => {
    await processInvites(CONFIG, NOW);
    mockGetMeeting.mockResolvedValue(null);
    calendar = [event({ changeKey: 'ck-2' })];
    await processInvites(CONFIG, later(MINUTE));

    calendar = [event({ changeKey: 'ck-3', onlineMeeting: { joinUrl: OTHER_JOIN } })];
    mockArm.mockResolvedValueOnce(armed('ol-2'));
    await processInvites(CONFIG, later(2 * MINUTE));

    expect(mockArm).toHaveBeenLastCalledWith('user-1', expect.objectContaining({ joinUrl: OTHER_JOIN }), {});
    expect(await listInvites()).toEqual([
      expect.objectContaining({ status: 'armed', teamsMeetingId: 'ol-2', joinUrl: OTHER_JOIN }),
    ]);
  });
});

describe('processInvites — events that leave the listing', () => {
  it('switches off an armed event that vanished from inside the window', async () => {
    await processInvites(CONFIG, NOW);
    calendar = [];

    await processInvites(CONFIG, later(MINUTE));

    expect(mockUnregister).toHaveBeenCalledWith('user-1', teamsRow(), later(MINUTE));
    expect(await stored()).toEqual([{ eventId: 'AAMkAGI2event0001', status: 'done', reason: 'vanished' }]);
  });

  it.each([
    { name: 'started already', start: later(-30 * MINUTE) },
    { name: 'on the far edge of the window', start: later(60 * DAY - HOUR) },
  ])('leaves an armed event that $name alone when it is missing', async ({ start }) => {
    calendar = [event({ start, end: new Date(start.getTime() + HOUR) })];
    await processInvites(CONFIG, NOW);
    calendar = [];

    await processInvites(CONFIG, later(MINUTE));

    expect(mockUnregister).not.toHaveBeenCalled();
    expect(await stored()).toEqual([{ eventId: 'AAMkAGI2event0001', status: 'armed', reason: 'armed' }]);
  });

  it('keeps the meeting on when a new event id armed the same Teams row', async () => {
    calendar = [event({ id: 'occ-old' })];
    await processInvites(CONFIG, NOW);
    calendar = [event({ id: 'occ-new' })];

    await processInvites(CONFIG, later(MINUTE));

    expect(mockArm).toHaveBeenCalledTimes(2);
    expect(mockUnregister).not.toHaveBeenCalled();
    expect(await stored()).toEqual([
      { eventId: 'occ-new', status: 'armed', reason: 'armed' },
      { eventId: 'occ-old', status: 'done', reason: 'vanished' },
    ]);
  });

  it('changes nothing when the listing fails on a later page', async () => {
    await processInvites(CONFIG, NOW);
    mockGraph.mockImplementation(async (path: string) => {
      if (path === 'https://graph.example/page-2') throw new GraphError('unavailable', 'down', { status: 503 });
      return { value: [event({ id: 'occ-new' })], '@odata.nextLink': 'https://graph.example/page-2' };
    });

    await processInvites(CONFIG, later(MINUTE));

    expect(mockArm).toHaveBeenCalledTimes(1);
    expect(mockUnregister).not.toHaveBeenCalled();
    expect(await stored()).toEqual([{ eventId: 'AAMkAGI2event0001', status: 'armed', reason: 'armed' }]);
  });

  it('deletes rows of events that ended more than a day before the window', async () => {
    const old = { verdictKey: 'k', forwarded: false, userId: null, teamsMeetingId: null, changeKey: 'c', joinUrl: null,
      status: 'refused' as const, reason: 'no_teams_link' };
    await saveInvite({ ...old, eventId: 'ended-long-ago', occurrenceStart: later(-3 * DAY), occurrenceEnd: later(-2 * DAY) });
    await saveInvite({ ...old, eventId: 'ended-yesterday', occurrenceStart: later(-DAY), occurrenceEnd: later(-20 * HOUR) });
    calendar = [];

    await processInvites(CONFIG, NOW);

    expect((await stored()).map((r) => r.eventId)).toEqual(['ended-yesterday']);
  });
});

describe('processInvites — logging', () => {
  it('logs what it did without the subject, the link or any address', async () => {
    calendar = [
      event(),
      event({ id: 'AAMkAGI2event0002', iCalUId: 'ical-2', attendees: FORWARDED_ATTENDEES }),
    ];

    await processInvites(CONFIG, NOW);

    const lines = [console.info, console.warn, console.error]
      .flatMap((fn) => vi.mocked(fn).mock.calls)
      .map((args) => args.map(String).join(' '));
    expect(lines).toEqual(expect.arrayContaining([
      '[invite] user-1 armed AAMkAGI2even (armed)',
      '[invite] - refused AAMkAGI2even (forwarded)',
    ]));
    for (const line of lines) {
      expect(line).not.toMatch(/Budget|teams\.microsoft|@/i);
    }
  });
});
