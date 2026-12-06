const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;

/**
 * Attempt limit per key. Sign-in uses email and IP pair, IP, and email. Store limits in memory while the
 * panel is a single process. Restarting resets them. Multiple processes would need a database counter.
 *
 * Each attempt is RESERVADA before password verification in one step (`take`). Checking the limit, running
 * the slow password check, and only then counting failures could let all concurrent requests through.
 * Successful sign-in releases the reservation.
 */
/**
 * How many reservations trigger a map sweep. Without cleanup, each email and address pair would remain until
 * restart. A caller could grow the map indefinitely by changing the email on each request because the key is
 * stored before rejection. Sweep keys whose last entry predates the largest active window.
 */
const SWEEP_EVERY = 256;

export function createRateLimiter(defaultMax = MAX_ATTEMPTS, defaultWindowMs = WINDOW_MS) {
  const attempts = new Map<string, number[]>();
  let longestWindowMs = defaultWindowMs;
  let sinceSweep = 0;
  const sweep = (now: number): void => {
    for (const [key, list] of attempts) {
      const last = list[list.length - 1];
      if (last === undefined || now - last >= longestWindowMs) attempts.delete(key);
    }
  };
  return {
    /**
     * Reserve an attempt. Return `false` when the key has used up its window limit. Each key uses one stable
     * limit, with sign-in supplying a different limit for each key type.
     */
    take(key: string, now: Date, { max = defaultMax, windowMs = defaultWindowMs } = {}): boolean {
      longestWindowMs = Math.max(longestWindowMs, windowMs);
      sinceSweep += 1;
      if (sinceSweep >= SWEEP_EVERY) {
        sinceSweep = 0;
        sweep(now.getTime());
      }
      const recent = (attempts.get(key) ?? []).filter((at) => now.getTime() - at < windowMs);
      if (recent.length >= max) {
        attempts.set(key, recent);
        return false;
      }
      attempts.set(key, [...recent, now.getTime()]);
      return true;
    },
    /** Release a `now` reservation, such as the current request's after a successful sign-in. */
    release(key: string, now: Date): void {
      const list = attempts.get(key) ?? [];
      const index = list.lastIndexOf(now.getTime());
      if (index >= 0) attempts.set(key, list.toSpliced(index, 1));
    },
    /** Current number of stored keys, for tests. */
    size(): number {
      return attempts.size;
    },
    clear(key?: string): void {
      if (key === undefined) attempts.clear();
      else attempts.delete(key);
    },
  };
}

// Keep one process-wide map on `globalThis` for the same reason as the dependencies in `context.ts`. Next
// can load this module more than once, and sign-in and invitation acceptance for an existing account need to
// count failures together.
const store = globalThis as { __deskvoiceLoginLimiter?: ReturnType<typeof createRateLimiter> };
export const loginLimiter = (store.__deskvoiceLoginLimiter ??= createRateLimiter());
