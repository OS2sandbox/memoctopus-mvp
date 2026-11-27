// The person's ONE default template, as every response reports it: the stored rows can carry a personal
// flag (the fallback) and a central choice; an AVAILABLE central default wins, an unavailable one is ignored.
import { safeLogError } from '@/lib/audit/safe-log';
import type { Skabelon } from '@/types';
import type { CentralSkabelonSummary } from './central-types';
import { listCentralForUser } from './resolve';
import { getCentralDefaultId } from './server';

/** `central` = the templates available to the person; the pointer read is fail-soft (logged). */
export async function effectiveDefaults(
  userId: string,
  personal: Skabelon[],
  central: CentralSkabelonSummary[],
): Promise<{ skabeloner: Skabelon[]; centralSkabeloner: CentralSkabelonSummary[] }> {
  let centralDefaultId: string | null = null;
  try {
    centralDefaultId = await getCentralDefaultId(userId);
  } catch (err) {
    safeLogError('skabeloner central default', err);
  }
  const centralDefault = centralDefaultId ? central.find((c) => c.id === centralDefaultId) : undefined;
  return {
    skabeloner: centralDefault ? personal.map((s) => ({ ...s, isDefault: false })) : personal,
    centralSkabeloner: central.map((c) => ({ ...c, isDefault: c.id === centralDefault?.id })),
  };
}

/** One just-saved personal template as the list reports it (an unflagged one costs no query). */
export async function effectiveSkabelon(userId: string, skabelon: Skabelon): Promise<Skabelon> {
  if (!skabelon.isDefault) return skabelon;
  let central: CentralSkabelonSummary[] = [];
  try {
    central = await listCentralForUser(userId);
  } catch (err) {
    safeLogError('skabeloner central list', err);
  }
  return (await effectiveDefaults(userId, [skabelon], central)).skabeloner[0];
}
