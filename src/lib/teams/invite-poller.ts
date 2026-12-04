import type { PoolClient } from 'pg';
import { pool } from '@/lib/db';
import { teamsInviteConfig } from '@/lib/auth/providers';
import { safeLogError } from '@/lib/audit/safe-log';
import { processInvites } from './invite-mailbox';
import { pollerDisabled } from './poller-switch';

/**
 * Reads the invite mailbox once a minute (invite-mailbox.ts), so a meeting is
 * switched on about a minute after its invitation is sent. Built like the Teams
 * poller (poller.ts), with its own advisory lock, so several app instances read
 * the mailbox once between them and neither job waits for the other.
 */

const INTERVAL_MS = 60_000;

/** pg_try_advisory_lock key; poller.ts's POLL_LOCK_KEY is 728_411_903. */
const LOCK_KEY = 728_411_917;

async function tick(config: { mailbox: string }): Promise<void> {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (err) {
    safeLogError('invite: could not acquire a connection', err);
    return;
  }
  // As in poller.ts: a checked-out client has no pool listener, so a dropped connection would be an
  // uncaught 'error'. The session lock goes with the connection, so only log, and discard the client.
  let connectionLost = false;
  const onError = (err: Error) => {
    connectionLost = true;
    safeLogError('invite: lock connection error', err);
  };
  client.on('error', onError);
  try {
    const locked = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_KEY]);
    if (!locked.rows[0]?.locked) return;
    try {
      await processInvites(config, new Date());
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
    }
  } catch (err) {
    safeLogError('invite: tick failed', err);
  } finally {
    client.removeListener('error', onError);
    client.release(connectionLost ? true : undefined);
  }
}

let stopCurrent: (() => void) | null = null;

/**
 * Starts the interval and returns its stop function. Like startPoller, a second
 * call while it runs returns the running stop function instead of adding a
 * timer. Wired from src/instrumentation.ts.
 */
export function startInvitePoller(): () => void {
  const config = teamsInviteConfig();
  if (!config) {
    // teamsInviteConfig has already said why, when TEAMS_INVITE_MAILBOX is set.
    console.info('[invite] no invite mailbox, not starting');
    return () => {};
  }
  if (pollerDisabled()) {
    console.info('[invite] poller disabled, not starting');
    return () => {};
  }
  if (stopCurrent) return stopCurrent;
  console.info(`[invite] started, reading the invite mailbox every ${INTERVAL_MS} ms`);

  let running = false;
  const timer = setInterval(async () => {
    if (running) return; // a slow tick must not overlap with the next
    running = true;
    try {
      await tick(config);
    } finally {
      running = false;
    }
  }, INTERVAL_MS);
  // Do not hold the process open for the sake of the timer.
  (timer as unknown as { unref?: () => void }).unref?.();
  const stop = () => {
    clearInterval(timer);
    if (stopCurrent === stop) stopCurrent = null;
  };
  stopCurrent = stop;
  return stop;
}
