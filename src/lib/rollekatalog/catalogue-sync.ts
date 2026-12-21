// Refreshes the role/group CATALOGUE (public.external_roles, source 'rollekatalog') from
// Rollekatalog's read API with the READ key: names and identifiers only, never a person.
// Fail-closed like the user/organisation sync: a non-blocking advisory lock ('already_running');
// everything fetched before anything is written; no roles and no groups aborts ('empty_response'),
// and so does an empty list of ONE kind while active entries of that kind exist (a broken endpoint,
// not "everything was withdrawn"), both even when forced; a kind whose path is 'none' is not read
// and never touched; unless forced, deactivating unusually many entries aborts ('removal_threshold').
// Rows are never DELETED, only deactivated, so the people's role rows and the templates' targets
// (RESTRICT FKs) keep their reference; a deactivated entry matches nobody. A key that exists as a
// 'config' row is left alone (config wins). No sync_runs row: `external_roles.synced_at` tells when.
import { createRunner, errorLabel } from '@/lib/authz/pg-runner';
import { principalKey } from '@/lib/skabeloner/central-types';
import { createRollekatalogClient, type RollekatalogClient } from './client';
import { catalogueConfigIssue, syncMaxRemovalPercent } from './config';
import { errorCodeOf } from './errors';
import { tryAdvisoryLock, exceedsRemovalThreshold, type Lock } from './sync';
import { defaultSyncEnv, queryOnce, tbl, type SyncEnv } from './sync-run';

/** fetched = entries in the answer (after dropping bad rows and duplicates, which are `skipped`); updated = already known (name refreshed, reactivated). */
interface CatalogueRefreshCounts {
  fetched: number;
  added: number;
  updated: number;
  deactivated: number;
  skipped: number;
}

export const emptyCatalogueCounts = (): CatalogueRefreshCounts => ({ fetched: 0, added: 0, updated: 0, deactivated: 0, skipped: 0 });

export interface CatalogueRefreshResult {
  status: 'success' | 'aborted' | 'error' | 'already_running';
  counts: CatalogueRefreshCounts;
  /** A short code ('empty_response', 'removal_threshold', 'db_error', a client code, ...); null on success. */
  errorCode: string | null;
}

class CatalogueAbort extends Error {
  constructor(readonly code: 'empty_response' | 'removal_threshold') {
    super(code);
  }
}

// One lock per schema, so the throwaway schemas of the Postgres test lane never block each other.
const lockKey = (env: SyncEnv): string => `os2taletiltekst.rollekatalog.catalogue:${env.schema}`;

/** Removing up to this many entries never trips the threshold: a catalogue of 8 roles may lose 3. */
const REMOVAL_ALLOWANCE = 3;

interface Entry {
  kind: 'role' | 'group';
  identifier: string;
  name: string;
}

async function apply(
  env: SyncEnv,
  fetched: Entry[],
  force: boolean,
  readKinds: Array<'role' | 'group'>,
): Promise<CatalogueRefreshCounts> {
  const runner = createRunner({ query: (text, params) => queryOnce(env, text, params) }, () => env.connect());
  const t = (table: string) => tbl(env, table);

  return runner.transaction(async (tx) => {
    // A list that was read and came back empty, while entries of that kind are active, is a
    // broken endpoint: never "all of them were withdrawn". Judged before anything is written.
    const activeByKind = await tx.query<{ kind: string; cnt: number }>(
      `SELECT kind, count(*)::int AS cnt FROM ${t('external_roles')} WHERE source = 'rollekatalog' AND active GROUP BY kind`,
    );
    for (const row of activeByKind.rows) {
      if (row.cnt > 0 && (readKinds as string[]).includes(row.kind) && !fetched.some((e) => e.kind === row.kind)) {
        console.warn(`[rollekatalog] catalogue refresh aborted code=empty_response kind=${row.kind}`);
        throw new CatalogueAbort('empty_response');
      }
    }

    // Config wins: a key that exists as a config row is not ours to write or to deactivate.
    const configRows = await tx.query<{ kind: string; identifier: string }>(
      `SELECT kind, identifier FROM ${t('external_roles')} WHERE source = 'config'`,
    );
    const configKeys = new Set(configRows.rows.map(principalKey));
    const entries = fetched.filter((e) => !configKeys.has(principalKey(e)));
    const kinds = entries.map((e) => e.kind);
    const identifiers = entries.map((e) => e.identifier);
    const names = entries.map((e) => e.name);

    // What would leave, judged before anything is written.
    const base = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${t('external_roles')} WHERE source = 'rollekatalog' AND active AND kind = ANY($1::text[])`,
      [readKinds],
    );
    const gone = await tx.query<{ kind: string; identifier: string }>(
      `SELECT e.kind, e.identifier FROM ${t('external_roles')} e
        WHERE e.source = 'rollekatalog' AND e.active AND e.kind = ANY($3::text[])
          AND NOT EXISTS (
            SELECT 1 FROM unnest($1::text[], $2::text[]) AS c(kind, identifier)
             WHERE c.kind = e.kind AND c.identifier = e.identifier)`,
      [kinds, identifiers, readKinds],
    );
    const activeBefore = base.rows[0]?.n ?? 0;
    if (
      !force &&
      gone.rows.length > REMOVAL_ALLOWANCE &&
      exceedsRemovalThreshold(gone.rows.length, activeBefore, syncMaxRemovalPercent())
    ) {
      console.warn(`[rollekatalog] catalogue refresh aborted code=removal_threshold removed=${gone.rows.length}/${activeBefore}`);
      throw new CatalogueAbort('removal_threshold');
    }

    // The entries that stay: written (new) or refreshed (known). Only this source's rows;
    // xmax = 0 is true only for a freshly inserted row.
    const upserted = await tx.query<{ inserted: boolean }>(
      `INSERT INTO ${t('external_roles')} AS e (kind, identifier, name, source, active, synced_at)
       SELECT c.kind, c.identifier, c.name, 'rollekatalog', true, now()
         FROM unnest($1::text[], $2::text[], $3::text[]) AS c(kind, identifier, name)
       ON CONFLICT (kind, identifier) DO UPDATE
         SET name = EXCLUDED.name, active = true, synced_at = now()
         WHERE e.source = 'rollekatalog'
       RETURNING (xmax = 0) AS inserted`,
      [kinds, identifiers, names],
    );
    await tx.query(
      `UPDATE ${t('external_roles')} e SET active = false, synced_at = now()
        WHERE e.source = 'rollekatalog' AND e.active AND e.kind = ANY($3::text[])
          AND NOT EXISTS (
            SELECT 1 FROM unnest($1::text[], $2::text[]) AS c(kind, identifier)
             WHERE c.kind = e.kind AND c.identifier = e.identifier)`,
      [kinds, identifiers, readKinds],
    );

    const added = upserted.rows.filter((r) => r.inserted).length;
    return { fetched: fetched.length, added, updated: upserted.rows.length - added, deactivated: gone.rows.length, skipped: 0 };
  });
}

/**
 * Runs one catalogue refresh. Never throws: every outcome is a result. A run that aborted or
 * failed changed nothing, so its counts stay zero.
 */
export async function runCatalogueRefresh(
  opts: { trigger: 'cron' | 'manual'; force?: boolean },
  deps: { env?: SyncEnv; client?: Pick<RollekatalogClient, 'getRoleCatalogue'> } = {},
): Promise<CatalogueRefreshResult> {
  const env = deps.env ?? defaultSyncEnv();
  let lock: Lock | null = null;
  try {
    const issue = catalogueConfigIssue();
    if (issue) return { status: 'error', counts: emptyCatalogueCounts(), errorCode: issue };

    lock = await tryAdvisoryLock(env, lockKey(env));
    if (!lock) return { status: 'already_running', counts: emptyCatalogueCounts(), errorCode: 'already_running' };

    const client = deps.client ?? createRollekatalogClient();
    const { roles, groups, read } = await client.getRoleCatalogue();
    const entries: Entry[] = [...roles.entries, ...groups.entries];
    const readKinds: Array<'role' | 'group'> = [];
    if (read?.roles !== false) readKinds.push('role');
    if (read?.groups !== false) readKinds.push('group');
    // Checked before any write: an empty answer must never become "every role was withdrawn".
    if (entries.length === 0) throw new CatalogueAbort('empty_response');

    const counts = await apply(env, entries, opts.force === true, readKinds).catch((err: unknown) => {
      if (err instanceof CatalogueAbort) throw err;
      console.warn(`[rollekatalog] catalogue refresh apply failed (${errorLabel(err)})`);
      throw new DbFailure();
    });
    counts.skipped = roles.skipped + groups.skipped;
    return { status: 'success', counts, errorCode: null };
  } catch (err) {
    const aborted = err instanceof CatalogueAbort;
    const code = aborted ? err.code : err instanceof DbFailure ? 'db_error' : errorCodeOf(err);
    console.warn(`[rollekatalog] catalogue refresh ${aborted ? 'aborted' : 'error'} code=${code}`);
    return { status: aborted ? 'aborted' : 'error', counts: emptyCatalogueCounts(), errorCode: code };
  } finally {
    if (lock) await lock.release().catch(() => {});
  }
}

class DbFailure extends Error {}
