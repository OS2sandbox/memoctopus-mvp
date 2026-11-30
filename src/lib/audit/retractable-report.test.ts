import { describe, expect, it, vi } from 'vitest';
import { withRetractableReport } from './retractable-report';

const boom = async (): Promise<boolean> => {
  throw new Error('boom');
};

describe('withRetractableReport', () => {
  it('early: reports before the work, keeps the event when something was deleted, retracts when nothing was', async () => {
    const retract = vi.fn();
    const order: string[] = [];
    await withRetractableReport(true, () => (order.push('report'), retract), async () => (order.push('work'), true));
    expect(order).toEqual(['report', 'work']);
    expect(retract).not.toHaveBeenCalled();
    await withRetractableReport(true, () => retract, async (missing) => (missing(), false));
    expect(retract).toHaveBeenCalledTimes(1);
  });

  it('not early: reports once after the work, only when something existed', async () => {
    const report = vi.fn(() => undefined);
    await withRetractableReport(false, report, async () => false);
    expect(report).not.toHaveBeenCalled();
    await withRetractableReport(false, report, async () => true);
    expect(report).toHaveBeenCalledOnce();
  });

  it.each([true, false])('a delete that THROWS (early=%s) retracts, reports a failure and rethrows', async (early) => {
    const retract = vi.fn();
    const fail = vi.fn();
    await expect(withRetractableReport(early, () => retract, boom, fail)).rejects.toThrow('boom');
    expect(retract).toHaveBeenCalledTimes(early ? 1 : 0);
    expect(fail).toHaveBeenCalledOnce();
  });

  it('reports no failure when nothing existed; failing reporters never hide the error or fail the delete', async () => {
    const fail = vi.fn();
    await expect(withRetractableReport(true, () => undefined, async (missing) => (missing(), boom()), fail)).rejects.toThrow('boom');
    expect(fail).not.toHaveBeenCalled();
    const throws = () => {
      throw new Error('reporter');
    };
    await expect(withRetractableReport(false, () => undefined, boom, throws)).rejects.toThrow('boom');
    await expect(withRetractableReport(true, throws, async () => true)).resolves.toBeUndefined();
  });
});
