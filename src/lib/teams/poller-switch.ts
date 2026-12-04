/**
 * Whether this instance's background jobs may call Graph: never under test, and
 * not with TEAMS_POLLER_DISABLED=true. Shared by the Teams poller (poller.ts)
 * and the invite mailbox poller (invite-poller.ts), so one switch stops both.
 */
export function pollerDisabled(): boolean {
  if (process.env.TEAMS_POLLER_DISABLED?.trim() === 'true') return true;
  if (process.env.NODE_ENV === 'test') return true;
  return Boolean(process.env.VITEST);
}
