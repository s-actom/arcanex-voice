// dono: Gonçalo Ferro
// motivo: ARCANEX CRM kept old runs in the queue after new pushes, filling the account's
//   concurrent jobs quota. A new run should cancel the previous run for the same PR.
// revisar em: 2027-05-10
import { describe, it, expect } from "vitest";
import { REPO_ROOT, asRecord, expectClean, fixture, jobs, loadWorkflows, triggers } from "./_lib";

function cancelsPerPullRequest(concurrency: unknown): boolean {
  const { group, "cancel-in-progress": cancel } = asRecord(concurrency);
  const perPr = typeof group === "string" && group.includes("github.event.pull_request.number");
  // Accept `true` or an expression canceling pull-request runs while keeping main runs.
  const cancels = cancel === true || (typeof cancel === "string" && cancel.includes("pull_request"));
  return perPr && cancels;
}

function check(root: string): string[] {
  const violations: string[] = [];
  for (const { file, doc } of loadWorkflows(root)) {
    if (!triggers(doc).includes("pull_request")) continue;
    const allJobs = jobs(doc);
    const everyJob = allJobs.length > 0 && allJobs.every(([, job]) => cancelsPerPullRequest(job.concurrency));
    if (!cancelsPerPullRequest(doc.concurrency) && !everyJob) {
      violations.push(`${file}: runs on pull_request without PR-number concurrency and cancel-in-progress`);
    }
  }
  return violations;
}

describe("workflows-cancel-superseded-runs", () => {
  it("requires pull_request workflows to cancel superseded runs for the same PR", () => {
    expectClean(
      check(REPO_ROOT),
      "Acrescente ao topo do workflow:\nconcurrency:\n  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}\n  cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
    );
  });

  it("rejects PR workflows without concurrency, without cancellation, or grouped solely by ref", () => {
    expect(check(fixture("workflows-cancel-superseded-runs"))).toEqual([
      ".github/workflows/group-by-ref.yml: runs on pull_request without PR-number concurrency and cancel-in-progress",
      ".github/workflows/no-cancel.yml: runs on pull_request without PR-number concurrency and cancel-in-progress",
      ".github/workflows/no-concurrency.yml: runs on pull_request without PR-number concurrency and cancel-in-progress",
    ]);
  });
});
