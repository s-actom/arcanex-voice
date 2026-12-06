import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TASK_KIND_ON_SUSPENSION } from "@deskvoice/core";
import { afterEach, describe, expect, it } from "vitest";
import { loadRoutines } from "./load";

/** Routines that have no suspension classification in `TASK_KIND_ON_SUSPENSION`. */
async function unclassified(dir?: string): Promise<string[]> {
  return [...(await loadRoutines(dir)).keys()].filter((kind) => !Object.hasOwn(TASK_KIND_ON_SUSPENSION, kind));
}

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

// R8 design section 3.3 (slice 4b). Every routine in `src/routines` chooses how to handle
// suspension. Housekeeping, erasure, and expiry continue without spending or contacting anyone
// outside. Other routines are stopped and cancelled. Load the directory as the runner does. The
// cold import of the package tree can exceed the default 5-second timeout on a busy machine, as in
// `load.test.ts` .
describe("routine classification on suspension", { timeout: 30_000 }, () => {
  it("every routine in src/routines is in TASK_KIND_ON_SUSPENSION", async () => {
    expect(await unclassified()).toEqual([]);
  });

  it("fails a new routine that is not classified", async () => {
    dir = await mkdtemp(join(tmpdir(), "deskvoice-routines-"));
    await writeFile(join(dir, "send_survey.ts"), `export default { kind: "send_survey", async run() {} };`);
    await writeFile(join(dir, "purge_transcripts.ts"), `export default { kind: "purge_transcripts", async run() {} };`);
    expect(await unclassified(dir)).toEqual(["send_survey"]);
  });

  it("classifies only routines that exist, so a renamed one leaves no stale side behind", async () => {
    const kinds = new Set((await loadRoutines()).keys());
    expect(Object.keys(TASK_KIND_ON_SUSPENSION).filter((kind) => !kinds.has(kind))).toEqual([]);
  });

  it("keeps exactly the guard, erasure and approval-expiry routines running", () => {
    const running = Object.entries(TASK_KIND_ON_SUSPENSION)
      .filter(([, side]) => side === "keeps_running")
      .map(([kind]) => kind)
      .sort();
    expect(running).toEqual(["end_support_access", "erase_recordings", "expire_approval", "purge_caller_notes", "purge_transcripts"]);
  });
});
