// dono: Gonçalo Ferro
// motivo: Validate operator-facing release notes before the release is cut, while contributors
//   still have the context to fix malformed fragments.
// revisar em: 2027-05-10
import { describe, it, expect } from "vitest";
import { parseFragment } from "../scripts/release/fragment";
import { REPO_ROOT, expectClean, fixture, listFiles, read } from "./_lib";

function check(root: string): string[] {
  const violations: string[] = [];
  for (const file of listFiles(root, ".changes", (f) => f !== ".changes/README.md")) {
    try {
      if (!file.endsWith(".md")) throw new Error(".changes/ accepts Markdown fragments");
      parseFragment(file, read(root, file));
    } catch (error) {
      violations.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return violations;
}

describe("release-fragments-are-valid", () => {
  it("validates every fragment in .changes/", () => {
    expectClean(check(REPO_ROOT), "See `.changes/README.md` for the format. Run `pnpm release:check` to validate fragments and preview the next version.");
  });

  it("rejects unknown impacts and operator actions without instructions", () => {
    expect(check(fixture("release-fragments-are-valid"))).toEqual([
      ".changes/action-without-block.md: `impact: operator_action` requires an `## Action required` section with instructions for the operator",
      ".changes/unknown-impact.md: `impact` is `minor`. Use nothing_changes, new_capability or operator_action.",
    ]);
  });
});
