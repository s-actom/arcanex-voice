import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadRoutines } from "./load";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

const fixtureRoutine = (kind: string): string => `export default { kind: ${JSON.stringify(kind)}, async run() {} };`;

// These tests cold-load the whole package tree. On a busy machine, this can exceed the default
// 5-second timeout.
describe("loadRoutines", { timeout: 30_000 }, () => {
  it("discovers the built-in routines", async () => {
    const routines = await loadRoutines();
    expect([...routines.keys()].sort()).toEqual(["call_back", "classify_call_outcome", "deliver_crm_note", "deliver_notification", "deliver_webhook", "end_support_access", "erase_recordings", "expire_approval", "follow_up", "purge_caller_notes", "purge_transcripts", "review_call", "summarize_call", "transcribe_call"]);
  });

  it("discovers new routines from the directory and ignores test files", async () => {
    dir = await mkdtemp(join(tmpdir(), "deskvoice-routines-"));
    await writeFile(join(dir, "fixture.ts"), fixtureRoutine("fixture"));
    await writeFile(join(dir, "fixture.db.test.ts"), "throw new Error('arquivo de teste não pode ser importado');");
    expect([...(await loadRoutines(dir)).keys()]).toEqual(["fixture"]);
  });

  it("rejects files without a default routine export and duplicate types", async () => {
    dir = await mkdtemp(join(tmpdir(), "deskvoice-routines-"));
    await writeFile(join(dir, "broken.ts"), "export default { kind: 'broken' };");
    await expect(loadRoutines(dir)).rejects.toThrow(/broken\.ts: the default export is not a Routine/);
    await rm(join(dir, "broken.ts"));
    await writeFile(join(dir, "first.ts"), fixtureRoutine("same"));
    await writeFile(join(dir, "second.ts"), fixtureRoutine("same"));
    await expect(loadRoutines(dir)).rejects.toThrow(/second\.ts: duplicate routine kind: same/);
  });
});
