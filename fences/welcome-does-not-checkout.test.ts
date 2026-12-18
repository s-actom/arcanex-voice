// dono: Gonçalo Ferro
// motivo: `pull_request_target` runs with the destination repository's token. Checking out
//   fork code or invoking a third-party action there exposes that token to unreviewed code
//   (the "pwn request" class).
// revisar em: 2027-05-10
import { describe, it, expect } from "vitest";
import { REPO_ROOT, asRecord, expectClean, fixture, jobs, loadWorkflows, triggers } from "./_lib";

/**
 * Allow only GitHub-maintained actions that do not require a checkout. Local actions also need a
 * checkout.
 */
function allowed(uses: string): boolean {
  return /^(actions|github)\//.test(uses) && !uses.startsWith("actions/checkout");
}

function check(root: string): string[] {
  const violations: string[] = [];
  for (const { file, doc } of loadWorkflows(root)) {
    if (!triggers(doc).includes("pull_request_target")) continue;
    for (const [name, job] of jobs(doc)) {
      const steps = Array.isArray(job.steps) ? job.steps.map(asRecord) : [];
      for (const uses of [job.uses, ...steps.map((step) => step.uses)]) {
        if (typeof uses === "string" && !allowed(uses)) violations.push(`${file}: job \`${name}\` uses \`${uses}\``);
      }
    }
  }
  return violations;
}

describe("welcome-does-not-checkout", () => {
  it("keeps code checkout and third-party actions out of pull_request_target workflows", () => {
    expectClean(
      check(REPO_ROOT),
      "Use `gh api` in a `run` step to comment or label from `pull_request_target`. Use the `pull_request` workflow in ci.yml when the job needs PR code. It runs without secrets or write permissions.",
    );
  });

  it("rejects checkout, third-party actions, and local actions", () => {
    expect(check(fixture("welcome-does-not-checkout"))).toEqual([
      ".github/workflows/welcome.yml: job `greet` uses `actions/checkout@v4`",
      ".github/workflows/welcome.yml: job `greet` uses `someone/comment-action@v1`",
      ".github/workflows/welcome.yml: job `greet` uses `./.github/actions/setup`",
    ]);
  });
});
