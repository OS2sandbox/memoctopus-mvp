// The role/group CATALOGUE (public.external_roles) from the `catalogue` section of AUTH_CONFIG_FILE (source
// 'config'). A config entry takes over a Rollekatalog row with the same key; one that leaves the file is
// DEACTIVATED, never deleted, so a prompt that targets it keeps the reference.
import { authConfigCatalogue, authConfigCatalogueState, type CatalogueEntry, type CatalogueState } from '@/lib/auth/providers';
import { defaultRunner, errorLabel, type SqlRunner } from './pg-runner';

interface CatalogueSyncResult {
  upserted: number;
  deactivated: number;
  skipped?: 'invalid' | 'empty';
}

/**
 * Loads the config catalogue into public.external_roles. An invalid/unreadable section writes nothing, and an
 * EMPTY list deactivates only when the file has no catalogue section at all ('absent').
 */
export async function syncConfigCatalogue(
  entries: readonly CatalogueEntry[] = authConfigCatalogue(),
  runner: SqlRunner = defaultRunner(),
  state: CatalogueState = authConfigCatalogueState(),
): Promise<CatalogueSyncResult> {
  if (state === 'invalid') {
    console.warn('[authz] config catalogue is invalid or unreadable; the stored catalogue is left as it is');
    return { upserted: 0, deactivated: 0, skipped: 'invalid' };
  }
  if (entries.length === 0 && state !== 'absent') {
    console.warn('[authz] config catalogue is empty; the stored catalogue is left as it is (remove the section to deactivate it)');
    return { upserted: 0, deactivated: 0, skipped: 'empty' };
  }
  const kinds = entries.map((e) => e.kind);
  const identifiers = entries.map((e) => e.identifier);
  const names = entries.map((e) => e.name);

  return runner.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['referat:external-roles-config']);

    const upserted = await tx.query(
      `INSERT INTO public.external_roles AS e (kind, identifier, name, source, active, synced_at)
       SELECT c.kind, c.identifier, c.name, 'config', true, now()
         FROM unnest($1::text[], $2::text[], $3::text[]) AS c(kind, identifier, name)
       ON CONFLICT (kind, identifier) DO UPDATE
         SET name = EXCLUDED.name, source = 'config', active = true, synced_at = now()
       RETURNING 1`,
      [kinds, identifiers, names],
    );
    const deactivated = await tx.query(
      `UPDATE public.external_roles e SET active = false, synced_at = now()
        WHERE e.source = 'config' AND e.active
          AND NOT EXISTS (
            SELECT 1 FROM unnest($1::text[], $2::text[]) AS c(kind, identifier)
             WHERE c.kind = e.kind AND c.identifier = e.identifier)
       RETURNING 1`,
      [kinds, identifiers],
    );
    return { upserted: upserted.rows.length, deactivated: deactivated.rows.length };
  });
}

let synced = false;
let attempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const RETRY_MAX_ATTEMPTS = 8;

function scheduleRetry(): void {
  if (retryTimer || attempt >= RETRY_MAX_ATTEMPTS) return;
  const delay = Math.min(RETRY_BASE_MS * 3 ** attempt, RETRY_MAX_MS);
  attempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    void syncConfigCatalogueOnce();
  }, delay);
  retryTimer.unref?.();
}

/** Once per process, never throws: a failure is a content-free warning, RETRIED with a growing delay. */
export async function syncConfigCatalogueOnce(): Promise<CatalogueSyncResult | 'failed' | 'skipped'> {
  // `next build` runs register() without the runtime's AUTH_CONFIG_FILE: 'absent' would deactivate everything.
  if (process.env.NEXT_PHASE === 'phase-production-build') return 'skipped';
  if (synced) return 'skipped';
  synced = true;
  try {
    const result = await syncConfigCatalogue();
    attempt = 0;
    return result;
  } catch (err) {
    synced = false;
    console.warn(`[authz] config catalogue sync failed (${errorLabel(err)})`);
    scheduleRetry();
    return 'failed';
  }
}

/** Test only. */
export function __resetCatalogueSync(): void {
  synced = false;
  attempt = 0;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = undefined;
}
