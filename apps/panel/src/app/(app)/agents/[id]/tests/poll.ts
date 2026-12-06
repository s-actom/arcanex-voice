// Poll the test run (slice 7c) until it completes, as the browser call does. Terminal states are `passed`,
// `failed`, and `error`, including `process_restarted` for a run closed during a voice process restart. Stop
// after the voice process run limit of 7 minutes plus a grace period and report that the run did not finish.

export type RunStatus = "running" | "passed" | "failed" | "error";

/** The amount of time between requests. */
export const POLL_INTERVAL_MS = 1000;
/** The polling deadline is the voice process run limit (`AGENT_TEST_STALE_MS`, 7 minutes) plus 1 minutes. */
export const POLL_GIVE_UP_MS = 8 * 60_000;

export const runFinished = (status: RunStatus): boolean => status !== "running";

export type PollOutcome<T> = { finished: true; run: T } | { finished: false; run: T | undefined; reason: "gave_up" | "cancelled" };

/**
 * Poll until the test run ends. If `fetchRun` throws because the run was deleted or the network failed, stop
 * polling and pass the error through for the panel to display.
 */
export async function pollRun<T extends { status: RunStatus }>(
  fetchRun: () => Promise<T>,
  options: { sleep: (ms: number) => Promise<void>; cancelled?: () => boolean; intervalMs?: number; giveUpMs?: number },
): Promise<PollOutcome<T>> {
  const interval = options.intervalMs ?? POLL_INTERVAL_MS;
  const attempts = Math.max(1, Math.ceil((options.giveUpMs ?? POLL_GIVE_UP_MS) / interval));
  let last: T | undefined;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (options.cancelled?.()) return { finished: false, run: last, reason: "cancelled" };
    last = await fetchRun();
    if (runFinished(last.status)) return { finished: true, run: last };
    await options.sleep(interval);
  }
  return { finished: false, run: last, reason: "gave_up" };
}
