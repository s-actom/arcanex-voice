// dono: Gonçalo Ferro
// motivo: Rule 10 in AGENTS.md requires tests to bind to port 0. A new `listen(3000)` could
//   slip through and cause tests or CI runs on the same host to compete for a port.
// revisar em: 2027-05-10
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, isTest, listFiles, read } from "./_lib";

// Match `listen(3000)` and `listen({ port: 3000 })`, including a line break between the call and
// port number.
const PINNED_PORT = /\.listen\(\s*(?:\{\s*port:\s*)?(\d+)\b/g;

const ROOTS = ["packages", "apps", "scripts"];

function check(root: string): string[] {
  const violations: string[] = [];
  for (const dir of ROOTS) {
    for (const file of listFiles(root, dir, isTest)) {
      const content = read(root, file);
      for (const match of content.matchAll(PINNED_PORT)) {
        const port = Number(match[1]);
        if (port === 0) continue;
        const line = content.slice(0, match.index).split("\n").length;
        violations.push(`${file}:${line}: hardcodes port ${port}`);
      }
    }
  }
  return violations;
}

describe("tests-do-not-pin-the-port", () => {
  it("prevents tests from listening on hardcoded ports", () => {
    expectClean(
      check(REPO_ROOT),
      'Bind to port 0 (`listen(0, "127.0.0.1", ...)`) and read the assigned port from `server.address().port`. Fixed ports can collide in parallel tests or CI runs on the same host.',
    );
  });

  it("rejects literal ports in listen calls and accepts zero or a variable", () => {
    expect(check(fixture("tests-do-not-pin-the-port"))).toEqual([
      "packages/core/src/serve.test.ts:9: hardcodes port 3000",
      "packages/core/src/serve.test.ts:13: hardcodes port 8080",
    ]);
  });
});
