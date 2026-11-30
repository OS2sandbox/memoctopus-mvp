/**
 * Fixed-window counter per key, bounded in keys and per process, for the audit writers that must
 * not be floodable. Nothing is dropped silently: the excess of a window is reported once through
 * `onSummary(key, dropped)` when it ends (or the key is evicted), and early at each `summaryAt`
 * count, so the reports of one window add up to its total.
 */
export function createThrottle(opts: {
  limit: number;
  windowMs: number;
  maxKeys: number;
  now?: () => number;
  summaryAt?: readonly number[];
  onSummary?: (key: string, dropped: number) => void;
}) {
  const now = opts.now ?? Date.now;
  interface Win {
    start: number;
    count: number;
    dropped: number;
    reported: number;
    timer?: ReturnType<typeof setTimeout>;
  }
  const windows = new Map<string, Win>();

  const report = (key: string, w: Win) => {
    const unreported = w.dropped - w.reported;
    if (unreported <= 0) return;
    w.reported = w.dropped;
    try {
      opts.onSummary?.(key, unreported);
    } catch {
      // A summary that cannot be written must not break the login that triggered it.
    }
  };

  const close = (key: string, w: Win) => {
    if (w.timer) clearTimeout(w.timer);
    windows.delete(key);
    report(key, w);
  };

  return {
    /** True when this event may be recorded; false once the key is over its limit for the window (it is then counted). */
    allow(key: string): boolean {
      const t = now();
      const w = windows.get(key);
      if (w && t - w.start < opts.windowMs) {
        w.count += 1;
        if (w.count <= opts.limit) return true;
        w.dropped += 1;
        if (opts.summaryAt?.includes(w.dropped)) report(key, w);
        if (opts.onSummary && !w.timer) {
          // Report the burst when its window ends even if no further failure arrives.
          w.timer = setTimeout(() => {
            if (windows.get(key) === w) close(key, w);
          }, Math.max(0, w.start + opts.windowMs - t));
          w.timer.unref?.();
        }
        return false;
      }
      if (w) close(key, w);
      if (windows.size >= opts.maxKeys) {
        for (const [k, v] of windows) if (t - v.start >= opts.windowMs) close(k, v);
        // Still full of live windows: evict the oldest (Map keeps insertion order).
        while (windows.size >= opts.maxKeys) {
          const oldest = windows.entries().next();
          if (oldest.done) break;
          close(oldest.value[0], oldest.value[1]);
        }
      }
      windows.set(key, { start: t, count: 1, dropped: 0, reported: 0 });
      return true;
    },
    size: () => windows.size,
    /** Test only: forget every window (and its pending summary). */
    reset(): void {
      for (const w of windows.values()) if (w.timer) clearTimeout(w.timer);
      windows.clear();
    },
  };
}
