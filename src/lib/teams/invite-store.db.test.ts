import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', async () => (await import('@/test/pglite')).pgliteDbModule());

import { usePgliteDb, pgliteSql } from '@/test/pglite';
import {
  deleteInvitesEndedBefore,
  listInvites,
  saveInvite,
  userIdForEmail,
  type InviteRow,
} from './invite-store';

usePgliteDb();

// usePgliteDb empties only the per-user schemas; the public tables are ours to
// empty. better-auth's users table is not created under PGlite, so it is made here
// with the columns userIdForEmail reads.
beforeEach(async () => {
  await pgliteSql(`CREATE TABLE IF NOT EXISTS public.users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE)`);
  await pgliteSql(`TRUNCATE public.users`);
  await pgliteSql(`DO $$ BEGIN
    IF to_regclass('public.teams_invites') IS NOT NULL THEN TRUNCATE public.teams_invites; END IF;
  END $$`);
});

type NewInvite = Omit<InviteRow, 'updatedAt'>;

function invite(overrides: Partial<NewInvite> = {}): NewInvite {
  return {
    eventId: 'event-1',
    verdictKey: 'ical-1',
    forwarded: false,
    userId: 'user-1',
    teamsMeetingId: 'meeting-1',
    changeKey: 'ck-1',
    joinUrl: 'https://teams.microsoft.com/l/meetup-join/x',
    occurrenceStart: new Date('2026-12-01T09:00:00Z'),
    occurrenceEnd: new Date('2026-12-01T10:00:00Z'),
    status: 'armed',
    reason: 'armed_late',
    ...overrides,
  };
}

describe('saveInvite / listInvites', () => {
  it('round-trips every field, with Dates as Dates', async () => {
    await saveInvite(invite());

    const [row] = await listInvites();
    expect(row).toEqual({ ...invite(), updatedAt: expect.any(Date) });
  });

  it('round-trips the nullable fields as null', async () => {
    const refused = invite({ userId: null, teamsMeetingId: null, joinUrl: null, reason: null, status: 'refused' });
    await saveInvite(refused);

    expect(await listInvites()).toEqual([{ ...refused, updatedAt: expect.any(Date) }]);
  });

  it('updates the row in place when the same event is saved again, bumping updatedAt', async () => {
    await saveInvite(invite());
    await pgliteSql(`UPDATE public.teams_invites SET updated_at = '2020-01-01T00:00:00Z'`);

    await saveInvite(invite({ changeKey: 'ck-2', status: 'done', reason: null }));

    const rows = await listInvites();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ eventId: 'event-1', changeKey: 'ck-2', status: 'done', reason: null });
    expect(rows[0].updatedAt.getTime()).toBeGreaterThan(new Date('2020-01-01T00:00:00Z').getTime());
  });

  it('refuses a status outside armed/refused/done', async () => {
    await expect(saveInvite(invite({ status: 'pending' as InviteRow['status'] }))).rejects.toThrow();
    expect(await listInvites()).toEqual([]);
  });
});

describe('deleteInvitesEndedBefore', () => {
  it('deletes only the rows that ended before the cutoff and returns how many', async () => {
    const cutoff = new Date('2026-12-01T00:00:00Z');
    await saveInvite(invite({ eventId: 'old', occurrenceEnd: new Date('2026-11-30T10:00:00Z') }));
    await saveInvite(invite({ eventId: 'at-cutoff', occurrenceEnd: cutoff }));
    await saveInvite(invite({ eventId: 'new', occurrenceEnd: new Date('2026-12-01T10:00:00Z') }));

    expect(await deleteInvitesEndedBefore(cutoff)).toBe(1);
    expect((await listInvites()).map((r) => r.eventId).sort()).toEqual(['at-cutoff', 'new']);
  });

  it('keeps a forwarded row, which holds its meeting\'s verdict for good', async () => {
    const cutoff = new Date('2026-12-01T00:00:00Z');
    await saveInvite(invite({ eventId: 'old-forwarded', forwarded: true, occurrenceEnd: new Date('2026-11-30T10:00:00Z') }));

    expect(await deleteInvitesEndedBefore(cutoff)).toBe(0);
    expect((await listInvites()).map((r) => r.eventId)).toEqual(['old-forwarded']);
  });
});

describe('userIdForEmail', () => {
  async function addUser(id: string, email: string): Promise<void> {
    await pgliteSql(`INSERT INTO public.users (id, email) VALUES ($1, $2)`, [id, email]);
  }

  it('matches case-insensitively on the trimmed address', async () => {
    await addUser('user-1', 'Anna@Syddjurs.dk');
    await addUser('user-2', 'bo@syddjurs.dk');

    expect(await userIdForEmail('  anna@SYDDJURS.dk ')).toBe('user-1');
  });

  it.each([
    ['no user has the address', [] as Array<[string, string]>],
    [
      'two users share it up to case',
      [
        ['user-1', 'anna@syddjurs.dk'],
        ['user-2', 'Anna@syddjurs.dk'],
      ] as Array<[string, string]>,
    ],
  ])('returns null when %s', async (_case, users) => {
    for (const [id, email] of users) await addUser(id, email);

    expect(await userIdForEmail('anna@syddjurs.dk')).toBeNull();
  });
});
