// The flag, the batched DELETE and the cutoff run against real SQL in events.pg.test.ts;
// this file covers the input checks and the audit.prune event.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const recordEvent = vi.hoisted(() => vi.fn(async () => ({ status: 'stored' })));
vi.mock('./record', async (orig) => ({ ...(await orig<typeof import('./record')>()), recordEvent }));
vi.mock('@/lib/db', () => ({ db: {}, pool: { query: vi.fn(), connect: vi.fn() } }));

import { pruneAuditEvents } from './prune';

/** A runner whose DELETE batches report the given row counts in turn; an Error entry throws. */
function runnerDeleting(...batches: Array<number | Error>) {
  const deletes: unknown[][] = [];
  const runner = {
    query: vi.fn(),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        query: async (sql: string, params: unknown[]) => {
          if (!sql.includes('DELETE')) return { rows: [], rowCount: 1 };
          deletes.push(params);
          const n = batches.shift() ?? 0;
          if (n instanceof Error) throw n;
          return { rows: [], rowCount: n };
        },
      }),
  };
  return { runner: runner as never, deletes };
}

const pruneEvent = (deletedCount: number, olderThanDays = 7) => ({ type: 'audit.prune', source: 'system', details: { deletedCount, olderThanDays } });

beforeEach(() => recordEvent.mockClear());

describe('pruneAuditEvents', () => {
  it('deletes in batches until a short one, from a cutoff of `now` minus the retention, and records one audit.prune', async () => {
    const { runner, deletes } = runnerDeleting(3, 3, 1);
    const total = await pruneAuditEvents({ olderThanDays: 90, now: new Date('2026-10-05T12:00:00Z'), batchSize: 3, runner });
    expect(total).toBe(7);
    expect(deletes).toHaveLength(3);
    expect(deletes[0]).toEqual([new Date('2026-07-07T12:00:00Z'), 3]);
    expect(recordEvent).toHaveBeenCalledExactlyOnceWith(pruneEvent(7, 90));
  });

  it('records nothing when nothing was deleted, or when the event is switched off (pg test lane)', async () => {
    await pruneAuditEvents({ olderThanDays: 7, runner: runnerDeleting(0).runner });
    await pruneAuditEvents({ olderThanDays: 7, runner: runnerDeleting(2).runner, emitEvent: false });
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it('still records the batches already deleted when a later batch throws, and propagates the error', async () => {
    const { runner } = runnerDeleting(3, new Error('boom'));
    await expect(pruneAuditEvents({ olderThanDays: 7, batchSize: 3, runner })).rejects.toThrow('boom');
    expect(recordEvent).toHaveBeenCalledExactlyOnceWith(pruneEvent(3));
  });

  it('refuses a retention that would wipe the log or is not a whole number, and a bad batch size or table', async () => {
    const { runner, deletes } = runnerDeleting();
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity]) {
      await expect(pruneAuditEvents({ olderThanDays: bad, runner })).rejects.toThrow(RangeError);
    }
    await expect(pruneAuditEvents({ olderThanDays: 5, batchSize: 0, runner })).rejects.toThrow(RangeError);
    await expect(pruneAuditEvents({ olderThanDays: 5, runner, table: 'x; DROP TABLE y' })).rejects.toThrow(RangeError);
    expect(deletes).toHaveLength(0);
  });
});
