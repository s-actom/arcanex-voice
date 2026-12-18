// dono: Gonçalo Ferro
// motivo: Rule 10 in AGENTS.md calls for an injected `Clock`. Four test lines already read
//   the host clock, including a comparison of `run_at` to `Date.now()` whose assumptions degrade
//   as CI runs on later dates.
// revisar em: 2027-05-10
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, isTest, listFiles, read } from "./_lib";

// Detect direct clock access in tests through `new Date()` with no argument or `Date.now()`. Build
// patterns from text so this check does not match its own description.
const REAL_CLOCK = new RegExp(String.raw`\bnew\s+Date\(\s*\)|\bDate\.now\(\s*\)`, "g");

// Exclude repository checks because their messages and comments mention the patterns. Scan the test
// code that exercises the feature.
const ROOTS = ["packages", "apps", "scripts"];

function check(root: string): string[] {
  const violations: string[] = [];
  for (const dir of ROOTS) {
    for (const file of listFiles(root, dir, isTest)) {
      read(root, file)
        .split("\n")
        .forEach((line, index) => {
          REAL_CLOCK.lastIndex = 0;
          const found = REAL_CLOCK.exec(line);
          if (found) violations.push(`${file}:${index + 1}: reads the system clock (${found[0].replace(/\s+/g, "")})`);
        });
    }
  }
  return violations;
}

describe("tests-do-not-read-the-real-clock", () => {
  it("keeps tests independent of the system clock", () => {
    expectClean(
      check(REPO_ROOT),
      "Accept a `Clock` or date argument instead of calling `Date.now()` or `new Date()` without arguments. Reading the host clock can change test outcomes. Fixed dates such as `new Date(\"2030-05-10T12:00:00Z\")` are allowed.",
    );
  });

  it("rejects argument-free new Date and Date.now and accepts fixed dates", () => {
    expect(check(fixture("tests-do-not-read-the-real-clock"))).toEqual([
      "packages/core/src/expiry.test.ts:5: reads the system clock (newDate())",
      "packages/core/src/expiry.test.ts:6: reads the system clock (Date.now())",
    ]);
  });
});
