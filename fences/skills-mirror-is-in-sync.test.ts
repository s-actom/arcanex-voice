// dono: Gonçalo Ferro
// motivo: Skill authors edit `.agents/skills` and Claude Code reads `.claude/skills`. A stale
//   mirror gives assistants old instructions. A skill also needs an index entry so it can be found.
// revisar em: 2027-05-10
import { describe, it, expect } from "vitest";
import { listSkills, mirrorDifferences } from "../scripts/sync-skills";
import { REPO_ROOT, exists, expectClean, fixture, read } from "./_lib";

/** List the files that must reference each skill for assistant discovery. */
const INDEXES = ["AGENTS.md", ".cursor/rules/deskvoice-guias.mdc", ".agents/rules/deskvoice-guias.md"];

function check(root: string): string[] {
  const violations = mirrorDifferences(root);
  for (const index of INDEXES.filter((file) => exists(root, file))) {
    const text = read(root, index);
    for (const skill of listSkills(root)) {
      if (!text.includes(skill)) violations.push(`${index}: does not list skill ${skill}`);
    }
  }
  return violations;
}

describe("skills-mirror-is-in-sync", () => {
  it("matches the Claude skills mirror to its source and indexes every skill", () => {
    expectClean(
      check(REPO_ROOT),
      "Edit the source in `.agents/skills/` and run `pnpm skills:sync`. Add each new skill to the task-to-skill tables in AGENTS.md, `.cursor/rules/deskvoice-guias.mdc`, and `.agents/rules/deskvoice-guias.md`.",
    );
  });

  it("rejects mismatched, missing, or extra mirror files and unlisted skills", () => {
    expect(check(fixture("skills-mirror-is-in-sync")).sort()).toEqual([
      ".claude/skills/deskvoice-demo/SKILL.md: differs from the source",
      ".claude/skills/deskvoice-demo/references/extra.md: missing from the mirror",
      ".claude/skills/deskvoice-demo/stale.md: mirror contains a file absent from the source",
      ".claude/skills/deskvoice-gone: mirror contains a skill with no source in .agents/skills",
      "AGENTS.md: does not list skill deskvoice-demo",
    ]);
  });
});
