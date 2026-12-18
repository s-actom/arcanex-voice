// dono: Gonçalo Ferro
// motivo: Originating calls can incur charges and disturb people who did not request a call.
//   `checkOutboundAllowed` enforces limits, calling hours and the do-not-call list. A new path
//   that goes directly to `.originate(` may bypass policy without attracting attention in review.
//   Limit: the check requires a reference to `checkOutboundAllowed` in the file that originates
//   calls. Reviewers verify check order and coverage of all paths in that file.
// revisar em: 2027-05-12
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, isSource, isTest, listFiles, read } from "./_lib";

const ORIGINATES = /\.originate\s*\(/;
const CHECKS_POLICY = /\bcheckOutboundAllowed\b/;

/**
 * Remove comments because documentation can mention `checkOutboundAllowed` and `.originate(`
 * without enforcing the rule. The `[^:"']` guard preserves `https://` and `"//"`.
 */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");
}

function check(root: string): string[] {
  const violations: string[] = [];
  const files = [...listFiles(root, "apps", isSource), ...listFiles(root, "packages", isSource)].filter((file) => !isTest(file));
  for (const file of files) {
    const source = code(read(root, file));
    if (ORIGINATES.test(source) && !CHECKS_POLICY.test(source)) {
      violations.push(`${file}: starts an outbound call without \`checkOutboundAllowed\``);
    }
  }
  return violations;
}

describe("outbound-requires-policy", () => {
  it("requires outbound calls to go through checkOutboundAllowed", () => {
    expectClean(
      check(REPO_ROOT),
      "Use `startOutboundCall` in apps/voice/src/outbound.ts. It checks `checkOutboundAllowed` before contacting Asterisk. Record refusals as a `refused` call with a `call_refused` event.",
    );
  });

  it("rejects outbound paths without the policy check and accepts protected paths", () => {
    expect(check(fixture("outbound-requires-policy"))).toEqual([
      "apps/voice/src/leak.ts: starts an outbound call without `checkOutboundAllowed`",
    ]);
  });
});
