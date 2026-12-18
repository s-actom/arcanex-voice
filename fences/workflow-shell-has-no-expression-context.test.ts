// dono: Gonçalo Ferro
// motivo: During the 0.12.0 release, publish-image used `${matrix.arch}` in a `run:` block.
//   Bash rejected the incomplete GitHub expression with "bad substitution". Both architecture
//   jobs stopped after building and left a tag without images. ShellCheck marks it as an
//   unassigned variable (SC2154), which actionlint suppresses.
// revisar em: 2027-05-15
import { describe, it, expect } from "vitest";
import { REPO_ROOT, asRecord, expectClean, fixture, jobs, loadWorkflows } from "./_lib";

const CONTEXT = /\$\{(matrix|steps|needs|inputs|github|env|runner|secrets|vars|job|strategy)\.[^}]*\}/g;

function check(root: string): string[] {
  const violations: string[] = [];
  for (const { file, doc } of loadWorkflows(root)) {
    for (const [jobId, job] of jobs(doc)) {
      const steps = Array.isArray(job.steps) ? job.steps : [];
      steps.forEach((raw, index) => {
        const step = asRecord(raw);
        if (typeof step.run !== "string") return;
        for (const found of step.run.match(CONTEXT) ?? []) {
          violations.push(`${file}: jobs.${jobId}, step ${index + 1} (${String(step.name ?? "unnamed")}): \`${found}\` in shell`);
        }
      });
    }
  }
  return violations;
}

describe("workflow-shell-has-no-expression-context", () => {
  it("rejects direct workflow context references in run steps", () => {
    expectClean(
      check(REPO_ROOT),
      "Pass the value through the step’s `env:` (for example `ARCH: ${{ matrix.arch }}`) and use `${ARCH}` in the script. Inside `run:`, Bash reads `${matrix.arch}` as a shell expansion and reports \"bad substitution\".",
    );
  });

  it("rejects direct shell references to matrix values and step outputs, and accepts shell variables and double-brace expressions", () => {
    expect(check(fixture("workflow-shell-has-no-expression-context"))).toEqual([
      ".github/workflows/bad.yml: jobs.build, step 1 (matriz no shell): `${matrix.arch}` in shell",
      ".github/workflows/bad.yml: jobs.build, step 2 (saída de passo no shell): `${steps.image.outputs.repo}` in shell",
    ]);
  });
});
