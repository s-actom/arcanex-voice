// Test run polling (slice 7c) stops on `passed`, `failed`, and `error`, including `process_restarted`. It
// also stops after the limit so the panel does not spin indefinitely.
import { describe, expect, it } from "vitest";
import { POLL_GIVE_UP_MS, pollRun, type RunStatus } from "./poll";

const sequence = (...statuses: Array<RunStatus | { status: RunStatus; errorCode: string }>) => {
  let index = 0;
  const reads: number[] = [];
  const fetchRun = async (): Promise<{ status: RunStatus; errorCode: string | null }> => {
    reads.push(index);
    const next = statuses[Math.min(index, statuses.length - 1)] ?? "running";
    index += 1;
    return typeof next === "string" ? { status: next, errorCode: null } : next;
  };
  return { fetchRun, reads };
};

describe("a consulta da rodada", () => {
  for (const final of ["passed", "failed", "error"] as const) {
    it(`Stops at ${final}`, async () => {
      const { fetchRun, reads } = sequence("running", "running", final);
      const slept: number[] = [];
      const outcome = await pollRun(fetchRun, { sleep: async (ms) => void slept.push(ms) });
      expect(outcome).toEqual({ finished: true, run: { status: final, errorCode: null } });
      expect([reads.length, slept]).toEqual([3, [1000, 1000]]);
    });
  }

  it("Stops at the run the voice process closed on restart", async () => {
    const { fetchRun } = sequence("running", { status: "error", errorCode: "process_restarted" });
    expect(await pollRun(fetchRun, { sleep: async () => undefined })).toEqual({ finished: true, run: { status: "error", errorCode: "process_restarted" } });
  });

  it("Times out after the deadline, beyond the 7-minute orphan threshold, and reports that the run did not finish", async () => {
    const { fetchRun, reads } = sequence("running");
    let waited = 0;
    const outcome = await pollRun(fetchRun, {
      sleep: async (ms) => {
        waited += ms;
      },
    });
    expect(outcome).toEqual({ finished: false, run: { status: "running", errorCode: null }, reason: "gave_up" });
    expect(POLL_GIVE_UP_MS).toBeGreaterThan(7 * 60_000);
    expect(waited).toBe(POLL_GIVE_UP_MS);
    expect(reads).toHaveLength(POLL_GIVE_UP_MS / 1000);
  });

  it("Stops when the page unmounts and passes through read errors", async () => {
    let gone = false;
    const { fetchRun } = sequence("running");
    const outcome = await pollRun(fetchRun, {
      sleep: async () => {
        gone = true;
      },
      cancelled: () => gone,
    });
    expect(outcome).toMatchObject({ finished: false, reason: "cancelled" });
    await expect(pollRun(async () => Promise.reject(new Error("not_found")), { sleep: async () => undefined })).rejects.toThrow("not_found");
  });
});
