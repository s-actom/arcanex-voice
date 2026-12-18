// dono: Gonçalo Ferro
// motivo: ARCANEX CRM registered every new component in an index, so parallel PRs regularly
//   conflicted there. Tools, engines and routines here are discovered by directory.
// revisar em: 2027-05-10
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, isSource, isTest, listFiles, read } from "./_lib";

const PIECE_DIRS = ["packages/tools/src/tools", "packages/voice-engine/src/engines", "packages/voice-engine/src/transcribers", "packages/voice-engine/src/synthesizers", "apps/routines/src/routines"];
// Static import of a component by name, such as `./tools/end_call`, `../engines/simulated`,
// `./transcribers/simulated`, or `…/src/routines/x`.
const PIECE_IMPORT = /(?:from|import)\s+["'](?:[^"']*\/)?(?:\.{1,2}|src)\/(tools|engines|transcribers|synthesizers|routines)\/([\w-]+)(?:\.[jt]s)?["']/g;

function check(root: string): string[] {
  const violations: string[] = [];
  for (const dir of PIECE_DIRS) {
    for (const file of listFiles(root, dir, (f) => /\/index\.[jt]sx?$/.test(f))) {
      violations.push(`${file}: index inside a component directory`);
    }
  }
  const inPieceDir = (file: string): boolean => PIECE_DIRS.some((dir) => file.startsWith(`${dir}/`));
  const files = [...listFiles(root, "packages", isSource), ...listFiles(root, "apps", isSource)];
  for (const file of files.filter((f) => !isTest(f) && !inPieceDir(f))) {
    const pieces = new Set([...read(root, file).matchAll(PIECE_IMPORT)].map((match) => `${match[1]}/${match[2]}`));
    // One direct component import can be a valid special case. Two or more form a list.
    if (pieces.size >= 2) violations.push(`${file}: imports ${pieces.size} components by name (${[...pieces].sort().join(", ")})`);
  }
  return violations;
}

describe("one-file-per-piece", () => {
  it("keeps tools, engines, transcribers, pipeline voices, and routines discoverable without a registry", () => {
    expectClean(
      check(REPO_ROOT),
      "Add one file in the component directory. Remove the registry and use the loaders `loadTools()`, `loadEngines()`, `loadTranscribers()`, and `loadSynthesizers()`, or the routines runner, which discover files by directory.",
    );
  });

  it("rejects central indexes and files that import each component by name", () => {
    expect(check(fixture("one-file-per-piece"))).toEqual([
      "packages/tools/src/tools/index.ts: index inside a component directory",
      "packages/voice-engine/src/synthesizers/index.ts: index inside a component directory",
      "packages/tools/src/registry.ts: imports 2 components by name (tools/end_call, tools/notify_human)",
      "packages/voice-engine/src/voices.ts: imports 2 components by name (synthesizers/elevenlabs, synthesizers/simulated)",
    ]);
  });
});
