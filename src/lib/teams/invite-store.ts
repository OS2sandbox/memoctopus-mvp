import { pool } from '@/lib/db';

/**
 * What was done with each event in the invite mailbox's calendar (one row per
 * Graph event id), so the invite poller acts on an event once and notices when
 * it changes or disappears. No subject, body or attendees are stored.
 *
 * `armed` holds an armed Teams meeting, `refused` was turned down (see `reason`)
 * and may be retried, `done` needs nothing more.
 */
type InviteStatus = 'armed' | 'refused' | 'done';

export interface InviteRow {
  eventId: string;
  /** `seriesMasterId ?? iCalUId`: the occurrences of one series share a forwarding verdict. */
  verdictKey: string;
  /** The verdict of the first row stored under `verdictKey` holds for the whole key. */
  forwarded: boolean;
  /** The organizer's user id, once known. */
  userId: string | null;
  /** The organizer's `teams_meetings` row, while armed. */
  teamsMeetingId: string | null;
  changeKey: string;
  joinUrl: string | null;
  occurrenceStart: Date;
  occurrenceEnd: Date;
  status: InviteStatus;
  reason: string | null;
  updatedAt: Date;
}

// Created on first use, like public.shared_skabeloner (src/lib/skabeloner/shared-table.ts):
// memoised per process, and forgotten on failure so the next call tries again.
let ensured: Promise<void> | null = null;

function ensureTable(): Promise<void> {
  ensured ??= pool
    .query(`
      CREATE TABLE IF NOT EXISTS public.teams_invites (
        event_id         TEXT PRIMARY KEY,
        verdict_key      TEXT NOT NULL,
        forwarded        BOOLEAN NOT NULL,
        user_id          TEXT NULL,
        teams_meeting_id TEXT NULL,
        change_key       TEXT NOT NULL,
        join_url         TEXT NULL,
        occurrence_start TIMESTAMPTZ NOT NULL,
        occurrence_end   TIMESTAMPTZ NOT NULL,
        status           TEXT NOT NULL CHECK (status IN ('armed', 'refused', 'done')),
        reason           TEXT NULL,
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS teams_invites_verdict_key_idx ON public.teams_invites (verdict_key);
    `)
    .then(() => undefined)
    .catch((err) => {
      ensured = null;
      throw err;
    });
  return ensured;
}

interface DbRow {
  event_id: string;
  verdict_key: string;
  forwarded: boolean;
  user_id: string | null;
  teams_meeting_id: string | null;
  change_key: string;
  join_url: string | null;
  occurrence_start: Date;
  occurrence_end: Date;
  status: InviteStatus;
  reason: string | null;
  updated_at: Date;
}

function fromDb(row: DbRow): InviteRow {
  return {
    eventId: row.event_id,
    verdictKey: row.verdict_key,
    forwarded: row.forwarded,
    userId: row.user_id,
    teamsMeetingId: row.teams_meeting_id,
    changeKey: row.change_key,
    joinUrl: row.join_url,
    occurrenceStart: row.occurrence_start,
    occurrenceEnd: row.occurrence_end,
    status: row.status,
    reason: row.reason,
    updatedAt: row.updated_at,
  };
}

export async function listInvites(): Promise<InviteRow[]> {
  await ensureTable();
  const { rows } = await pool.query(`SELECT * FROM public.teams_invites ORDER BY event_id`);
  return (rows as DbRow[]).map(fromDb);
}

/** Inserts the event's row, or replaces it in place; `updatedAt` is always now. */
export async function saveInvite(row: Omit<InviteRow, 'updatedAt'>): Promise<void> {
  await ensureTable();
  await pool.query(
    `INSERT INTO public.teams_invites (
       event_id, verdict_key, forwarded, user_id, teams_meeting_id, change_key,
       join_url, occurrence_start, occurrence_end, status, reason, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
     ON CONFLICT (event_id) DO UPDATE SET
       verdict_key      = EXCLUDED.verdict_key,
       forwarded        = EXCLUDED.forwarded,
       user_id          = EXCLUDED.user_id,
       teams_meeting_id = EXCLUDED.teams_meeting_id,
       change_key       = EXCLUDED.change_key,
       join_url         = EXCLUDED.join_url,
       occurrence_start = EXCLUDED.occurrence_start,
       occurrence_end   = EXCLUDED.occurrence_end,
       status           = EXCLUDED.status,
       reason           = EXCLUDED.reason,
       updated_at       = NOW()`,
    [
      row.eventId,
      row.verdictKey,
      row.forwarded,
      row.userId,
      row.teamsMeetingId,
      row.changeKey,
      row.joinUrl,
      row.occurrenceStart,
      row.occurrenceEnd,
      row.status,
      row.reason,
    ],
  );
}

/**
 * Deletes the rows of events that ended before `cutoff`; returns how many. A
 * forwarded row stays: it is the verdict for its meeting's later occurrences,
 * which may lie further ahead than the listing reaches.
 */
export async function deleteInvitesEndedBefore(cutoff: Date): Promise<number> {
  await ensureTable();
  const { rowCount } = await pool.query(
    `DELETE FROM public.teams_invites WHERE occurrence_end < $1 AND NOT forwarded`,
    [cutoff],
  );
  return rowCount ?? 0;
}

/**
 * The user whose sign-in e-mail is `email`, ignoring case and surrounding space.
 * `users.email` is unique only case-sensitively, so two users can match; then
 * nobody does, rather than arming a meeting for whichever came first.
 */
export async function userIdForEmail(email: string): Promise<string | null> {
  const { rows } = await pool.query(
    `SELECT id FROM public.users WHERE lower(trim(email)) = lower(trim($1)) LIMIT 2`,
    [email],
  );
  return rows.length === 1 ? (rows[0] as { id: string }).id : null;
}
