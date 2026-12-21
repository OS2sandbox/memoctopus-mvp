/**
 * Next.js instrumentation hook (stable in Next 15, no config flag needed).
 * Runs once per server process — the place to start background work and the one-off
 * start-up bookkeeping (config fingerprint audit, role catalogue from the auth config file).
 */
export async function register(): Promise<void> {
  // Only the Node.js server runtime; the edge runtime has no pg pool.
  // The imports MUST sit inside the positive branch: `process.env.NEXT_RUNTIME`
  // is inlined at build time, so webpack drops the whole block (and with it the
  // `pg` dependency chain) when compiling this file for the edge runtime.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Logged unconditionally: this hook failing to run is invisible otherwise, and
    // the only symptom is that Teams meetings are never collected unless someone
    // has the waiting screen open. Diagnosing that from the outside took far
    // longer than this line costs.
    console.log('[instrumentation] register() running on the nodejs runtime');
    const { startPoller } = await import('@/lib/teams/poller');
    startPoller();
    // Invitations to TEAMS_INVITE_MAILBOX switch meetings on; see invite-mailbox.ts.
    const { startInvitePoller } = await import('@/lib/teams/invite-poller');
    startInvitePoller();
    // Bounds how long an uncollected transcript stays on disk; see pending-sweeper.ts.
    const { startPendingSweeper } = await import('@/lib/pending-sweeper');
    startPendingSweeper();

    // Fire-and-forget (both skip `next build`): neither may stop start-up, nor one failing skip the other.
    await import('@/lib/system/config-fingerprint').then((m) => void m.checkConfigOnce()).catch(() => {});
    await import('@/lib/authz/external-roles').then((m) => void m.syncConfigCatalogueOnce()).catch(() => {});
  }
}
