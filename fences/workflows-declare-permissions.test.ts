// dono: Gonçalo Ferro
// motivo: Without explicit `permissions`, a workflow inherits repository defaults, which
//   may grant broad write access. A compromised step or malicious PR could acquire the ability
//   to publish images and push code.
// revisar em: 2027-05-10
import { describe, it, expect } from "vitest";
import { REPO_ROOT, asRecord, expectClean, fixture, loadWorkflows } from "./_lib";

function check(root: string): string[] {
  const violations: string[] = [];
  for (const { file, doc } of loadWorkflows(root)) {
    if (!("permissions" in doc)) {
      violations.push(`${file}: missing top-level \`permissions\``);
      continue;
    }
    if (typeof doc.permissions === "string") {
      violations.push(`${file}: \`permissions: ${doc.permissions}\` at the top level. Declare each scope separately.`);
      continue;
    }
    for (const [scope, level] of Object.entries(asRecord(doc.permissions))) {
      if (scope !== "contents" || level !== "read") {
        violations.push(`${file}: \`${scope}: ${String(level)}\` at the top level. Use \`contents: read\` or \`{}\` there.`);
      }
    }
  }
  return violations;
}

describe("workflows-declare-permissions", () => {
  it("declares minimal top-level permissions in every workflow", () => {
    expectClean(
      check(REPO_ROOT),
      "Set `permissions:\\n  contents: read` or `permissions: {}` at the workflow level. Grant write permissions only in the job that needs them (`jobs.<job>.permissions`).",
    );
  });

  it("rejects workflows with missing permissions, top-level write access, or write-all", () => {
    expect(check(fixture("workflows-declare-permissions"))).toEqual([
      ".github/workflows/missing.yml: missing top-level `permissions`",
      ".github/workflows/write-all.yml: `permissions: write-all` at the top level. Declare each scope separately.",
      ".github/workflows/write-on-top.yml: `packages: write` at the top level. Use `contents: read` or `{}` there.",
    ]);
  });
});
