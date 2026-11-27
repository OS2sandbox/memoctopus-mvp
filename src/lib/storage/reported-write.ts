/**
 * Runs a storage write, then its audit reporting: `report({ outcome: 'error' })` when the write threw
 * (the error then goes on to the caller), `report()` when it succeeded. Reporting is best effort and
 * never changes the write's result.
 */
export async function reportedWrite<T>(write: () => Promise<T>, report: (options?: { outcome: 'error' }) => void): Promise<T> {
  let result: T;
  try {
    result = await write();
  } catch (err) {
    try {
      report({ outcome: 'error' });
    } catch {}
    throw err;
  }
  try {
    report();
  } catch {}
  return result;
}
