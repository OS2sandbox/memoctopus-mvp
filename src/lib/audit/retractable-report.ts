/**
 * "Report first, retract if it did not happen" for the client-reported deletes (see reportAuditEvent).
 * `early` (an automatic delete, maybe from a tab-close purge that never reaches a later step): report
 * BEFORE anything is awaited; `work` calls `retractIfMissing` once it knows nothing existed. Not early
 * (the person asked): report once, after the work resolved to true. A delete that THROWS retracts the
 * early report and reports `reportFailure` instead, unless the work had already found nothing.
 */
export async function withRetractableReport(
  early: boolean,
  report: () => (() => void) | undefined,
  work: (retractIfMissing: () => void) => Promise<boolean>,
  reportFailure?: () => void,
): Promise<void> {
  let retract: (() => void) | undefined;
  let missing = false;
  try {
    if (early) retract = report();
  } catch {
    // Reporting never fails a delete.
  }
  try {
    const existed = await work(() => {
      missing = true;
      retract?.();
    });
    if (existed && !early) report();
  } catch (err) {
    retract?.();
    if (!missing) {
      try {
        reportFailure?.();
      } catch {
        // Reporting never changes how the delete failed.
      }
    }
    throw err;
  }
}
